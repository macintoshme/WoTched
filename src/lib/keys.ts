import { bech32 } from '@scure/base';

/**
 * Identity keys (03): Ed25519 via WebCrypto. Key ids are bech32:
 * "wot1<5-bit words of the 32-byte public key>" — byte-identical rule to
 * the WoTcher implementation, cross-checked by the vendored conformance
 * vectors (test/vectors) and the fixed seed vector in test/keys.test.ts.
 *
 * Custody model (03/06): the day-to-day private key is NON-EXTRACTABLE.
 * At creation it exists extractable only long enough to be wrapped by a
 * local, non-extractable AES-GCM key (kept in IndexedDB). It is unwrapped
 * on demand as a NON-extractable key for signing. Backups re-wrap the
 * PKCS#8 into an Argon2id+AES-GCM blob (core/backup.ts) on explicit
 * user action. Plaintext key material never reaches disk.
 */

const HRP = 'wot';

/** WebCrypto typings reject possibly-SharedArrayBuffer-backed views; every
 * buffer in this module is a plain ArrayBuffer view (generated or decoded
 * from bytes). One cast, at the boundary, instead of sprinkled `any`s. */
const bsrc = (u: Uint8Array): BufferSource => u as Uint8Array<ArrayBuffer>;

function convertBits(data: Uint8Array, from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >> from !== 0) throw new Error('convertBits: bad byte');
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
    throw new Error('convertBits: non-zero padding');
  }
  return out;
}

export function keyIdFromPublicKey(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error('public key must be 32 bytes');
  return bech32.encode(HRP, convertBits(publicKey, 8, 5, true), 250);
}

export function publicKeyFromKeyId(keyId: string): Uint8Array | null {
  // Strictly lowercase: bech32's uppercase form would create two
  // spellings of one key — an identity-splitting vector for entry keys.
  if (keyId !== keyId.toLowerCase()) return null;
  try {
    const decoded = bech32.decodeUnsafe(keyId, 250);
    if (!decoded || decoded.prefix !== HRP) return null;
    const bytes = Uint8Array.from(bech32.fromWords(decoded.words));
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

export function isKeyId(s: string): boolean {
  return publicKeyFromKeyId(s) !== null;
}

// ---------------------------------------------------------------------------
// custody: wrap/unwrap ceremony (03 "Key ceremony", 06 responsibility 1)
// ---------------------------------------------------------------------------

export interface WrappedIdentityKey {
  /** AES-GCM wrap of the PKCS#8 identity private key under a local AES key */
  wrapped: Uint8Array;
  iv: Uint8Array; // 12 bytes, one per wrap
  publicKey: Uint8Array; // raw 32 bytes (the key id is derived from this)
  keyId: string;
}

/** The local wrapping key: AES-GCM 256, non-extractable, persists in IDB.
 * It also encrypts the address-book envelope (core/store.ts) — one local
 * key, all usages; extractability stays false for every purpose. */
export async function generateLocalAesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'wrapKey',
    'unwrapKey',
    'encrypt',
    'decrypt',
  ]);
}

/** Creation ceremony: generate → export exactly once → wrap → discard. */
export async function generateIdentity(wrapKey: CryptoKey): Promise<WrappedIdentityKey> {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = new Uint8Array(
    await crypto.subtle.wrapKey('pkcs8', pair.privateKey, wrapKey, { name: 'AES-GCM', iv: bsrc(iv) })
  );
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { wrapped, iv, publicKey, keyId: keyIdFromPublicKey(publicKey) };
}

/** Day-to-day use: non-extractable private key, short-lived in memory. */
export async function unwrapIdentityPrivateKey(rec: WrappedIdentityKey, wrapKey: CryptoKey): Promise<CryptoKey> {
  return crypto.subtle.unwrapKey(
    'pkcs8',
    bsrc(rec.wrapped),
    wrapKey,
    { name: 'AES-GCM', iv: bsrc(rec.iv) },
    { name: 'Ed25519' },
    false,
    ['sign']
  );
}

/** Import a restored PKCS#8 private key: re-wrap it for local storage and
 * derive the raw public key so the key id can be recomputed. */
export async function importIdentityPkcs8(
  pkcs8: Uint8Array,
  wrapKey: CryptoKey
): Promise<WrappedIdentityKey> {
  const priv = await crypto.subtle.importKey('pkcs8', bsrc(pkcs8), { name: 'Ed25519' }, true, ['sign']);
  const jwk = (await crypto.subtle.exportKey('jwk', priv)) as JsonWebKey & { x?: string; crv?: string; kty?: string };
  if (!jwk.x) throw new Error('pkcs8 key has no public component (not an Ed25519 key?)');
  const pub = await crypto.subtle.importKey(
    'jwk',
    { kty: 'OKP', crv: 'Ed25519', x: jwk.x, ext: true },
    { name: 'Ed25519' },
    true,
    ['verify']
  );
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pub));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = new Uint8Array(
    await crypto.subtle.wrapKey('pkcs8', priv, wrapKey, { name: 'AES-GCM', iv: bsrc(iv) })
  );
  return { wrapped, iv, publicKey, keyId: keyIdFromPublicKey(publicKey) };
}

// ---------------------------------------------------------------------------
// raw sign/verify primitives (async — WebCrypto is promise-native)
// ---------------------------------------------------------------------------

export async function signBytes(message: Uint8Array, privateKey: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, bsrc(message)));
}

/** Ed25519 public keys import from raw 32 bytes; verification is stateless. */
export async function verifySignature(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array
): Promise<boolean> {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  try {
    const key = await crypto.subtle.importKey('raw', bsrc(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, bsrc(signature), bsrc(message));
  } catch {
    return false;
  }
}

/** SHA-256 (WebCrypto), hex form — used by the Merkle/checkpoint audit. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bsrc(data));
  const bytes = new Uint8Array(digest);
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}
