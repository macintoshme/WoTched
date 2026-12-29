import { describe, expect, it } from 'vitest';
import {
  generateIdentity,
  generateLocalAesKey,
  importIdentityPkcs8,
  keyIdFromPublicKey,
  publicKeyFromKeyId,
  isKeyId,
  unwrapIdentityPrivateKey,
  signBytes,
  verifySignature,
} from '../src/lib/keys.js';

/**
 * Key custody (03/06): the identity key is generated locally, lives
 * wrapped at rest, and is only ever unwrapped NON-extractable. These tests
 * pin both halves: the key-id interop with the WoTcher implementation and
 * the invariants of the wrap/unwrap ceremony.
 */

describe('key ids (bech32 wot1..., identical to the WoTcher side)', () => {
  it('cross-implementation vector: seed → key id', async () => {
    // generated with the WoTcher protocol implementation (TEST ONLY seed)
    const seed = new Uint8Array(32).fill(0x0b);
    const pair = await importKeyPairFromSeed(seed);
    expect(keyIdFromPublicKey(pair.publicKey)).toBe(
      'wot1v6l8uvev0fznxv4an5987lds2h6utmc6q6k6vmvckw0mdqgvguaq2ee2a4'
    );
    expect(publicKeyFromKeyId('wot1v6l8uvev0fznxv4an5987lds2h6utmc6q6k6vmvckw0mdqgvguaq2ee2a4')).toEqual(
      pair.publicKey
    );
  });

  it('rejects uppercase bech32 (one key must have one spelling)', () => {
    const kid = 'wot1v6l8uvev0fznxv4an5987lds2h6utmc6q6k6vmvckw0mdqgvguaq2ee2a4';
    expect(isKeyId(kid)).toBe(true);
    expect(isKeyId(kid.toUpperCase())).toBe(false);
    expect(isKeyId('wot1bogus')).toBe(false);
    expect(isKeyId('not-a-key')).toBe(false);
  });
});

describe('custody ceremony (06 responsibility 1)', () => {
  it('generated identity unwraps non-extractable and round-trips signatures', async () => {
    const aes = await generateLocalAesKey();
    const rec = await generateIdentity(aes);
    expect(rec.keyId).toMatch(/^wot1[02-9ac-hj-np-z]{58}$/); // 52 data + 6 checksum words
    expect(rec.publicKey).toHaveLength(32);

    const priv = await unwrapIdentityPrivateKey(rec, aes);
    expect(priv.extractable).toBe(false); // AGENTS.md: never weaken this

    const msg = new TextEncoder().encode('web of trust');
    const sig = await signBytes(msg, priv);
    expect(await verifySignature(sig, msg, rec.publicKey)).toBe(true);
    const other = await generateIdentity(aes);
    expect(await verifySignature(sig, msg, other.publicKey)).toBe(false);
  });

  it('the wrapped blob is not key material (ciphertext at rest)', async () => {
    const aes = await generateLocalAesKey();
    const rec = await generateIdentity(aes);
    // a raw Ed25519 seed/pkcs8 has recognizable structure; AES-GCM output
    // (iv 12 || ct || tag 16) must not contain the public key or a pkcs8 prefix
    const blob = Buffer.from(rec.wrapped).toString('hex');
    expect(blob).not.toContain(Buffer.from(rec.publicKey).toString('hex'));
    expect(rec.wrapped.length).toBeGreaterThan(48);
    expect(rec.wrapped.length).toBeLessThan(96); // ~48-byte pkcs8 + tag, no more
  });

  it('wrong wrap key fails loudly, never silently', async () => {
    const aes = await generateLocalAesKey();
    const rec = await generateIdentity(aes);
    await expect(unwrapIdentityPrivateKey(rec, await generateLocalAesKey())).rejects.toThrow();
  });

  it('restore path: pkcs8 imports, rewraps, and keeps the same key id', async () => {
    const aesA = await generateLocalAesKey();
    const original = await generateIdentity(aesA);
    // an export for backup goes through an extractable unwrap (backup.ts
    // does this under a password-derived key only); emulate:
    const extractable = await crypto.subtle.unwrapKey(
      'pkcs8',
      original.wrapped as Uint8Array<ArrayBuffer>,
      aesA,
      { name: 'AES-GCM', iv: original.iv as Uint8Array<ArrayBuffer> },
      { name: 'Ed25519' },
      true,
      ['sign']
    );
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', extractable));

    const aesB = await generateLocalAesKey(); // second machine
    const restored = await importIdentityPkcs8(pkcs8, aesB);
    expect(restored.keyId).toBe(original.keyId); // identical seal (03)

    const priv = await unwrapIdentityPrivateKey(restored, aesB);
    expect(priv.extractable).toBe(false);
    const msg = new TextEncoder().encode('machine B speaks');
    expect(await verifySignature(await signBytes(msg, priv), msg, original.publicKey)).toBe(true);
  });
});

// -- helpers ---------------------------------------------------------------

async function importKeyPairFromSeed(seed: Uint8Array): Promise<{ publicKey: Uint8Array }> {
  // pkcs8 prefix for Ed25519 private keys (RFC 8410): 16 fixed bytes + seed
  const prefix = Uint8Array.from([
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
  ]);
  const pkcs8 = new Uint8Array([...prefix, ...seed]);
  const priv = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
  const jwk = (await crypto.subtle.exportKey('jwk', priv)) as JsonWebKey & { x?: string };
  const pub = await crypto.subtle.importKey(
    'jwk',
    { kty: 'OKP', crv: 'Ed25519', x: jwk.x, ext: true },
    { name: 'Ed25519' },
    true,
    ['verify']
  );
  return { publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pub)) };
}
