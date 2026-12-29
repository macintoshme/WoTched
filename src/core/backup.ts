import { argon2idAsync } from '@noble/hashes/argon2';
import { b64uDecode, b64uEncode, fromUtf8, utf8 } from '../lib/bytes.js';
import type { Vault } from './vault.js';
import type { Book } from './book.js';

/**
 * Backup / restore (03): the encrypted blob is the ONLY portable form of
 * the identity — losing browser and backup together means starting over as
 * a vouching party (04). KDF is Argon2id, encryption AES-256-GCM, and the
 * private key is exported exactly once, inside this function, under a
 * password-derived key. Import on a second machine re-wraps it locally and
 * yields the identical key id (test: keys.test.ts "restore path").
 *
 * This runs only on an explicit user action (Settings → Backup now /
 * Restore), never in the background.
 */

export const BACKUP_V = 1 as const;

export interface KdfParams {
  name: 'argon2id';
  salt: string; // b64u, 16 random bytes
  memoryCost: number; // KiB
  timeCost: number;
  parallelism: number;
}

export interface BackupBlob {
  v: typeof BACKUP_V;
  kdf: KdfParams;
  alg: 'A256GCM';
  iv: string; // b64u, 12 bytes
  ct: string; // AES-GCM over the payload JSON
  taken_at: number;
}

/** Defaults are conservative for a browser service worker (~64 MiB, quick
 * single-thread pass). A passphrase we NAG for is worth less than a
 * hardware token; the honest threat model is "stolen laptop, weak blob is
 * raceable", hence not post-quantum-heroic but never cheap either. */
export const DEFAULT_KDF: Omit<KdfParams, 'name' | 'salt'> = {
  memoryCost: 64 * 1024,
  timeCost: 2,
  parallelism: 1,
};

interface BackupPayload {
  key_id: string;
  identity_pkcs8: string; // b64u — exists only in ciphertext here
  book: Book;
}

export interface BackupOptions {
  kdf?: Partial<Omit<KdfParams, 'name' | 'salt'>>;
  now?: () => number;
}

async function deriveKey(password: string, kdf: KdfParams): Promise<CryptoKey> {
  // noble's names: t = time cost, m = memory (KiB), p = parallelism
  const bits = await argon2idAsync(password, b64uDecode(kdf.salt), {
    t: kdf.timeCost,
    m: kdf.memoryCost,
    p: kdf.parallelism,
    dkLen: 32,
  });
  return crypto.subtle.importKey('raw', bits as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['decrypt', 'encrypt']);
}

/** Export the whole vault (identity + book) as one encrypted blob. */
export async function exportBackup(vault: Vault, password: string, book: Book, opts: BackupOptions = {}): Promise<BackupBlob> {
  if (password.length < 8) throw new Error('passphrase too short (min 8)');
  const kdf: KdfParams = {
    name: 'argon2id',
    salt: b64uEncode(crypto.getRandomValues(new Uint8Array(16))),
    ...{ ...DEFAULT_KDF, ...opts.kdf },
  };
  const key = await deriveKey(password, kdf);

  // The once-in-a-lifetime export: extractable ONLY here, ONLY in memory.
  const { aes, identity } = await vault.parts();
  const extractable = await crypto.subtle.unwrapKey(
    'pkcs8',
    b64uDecode(identity.wrapped) as Uint8Array<ArrayBuffer>,
    aes,
    { name: 'AES-GCM', iv: b64uDecode(identity.iv) as Uint8Array<ArrayBuffer> },
    { name: 'Ed25519' },
    true,
    ['sign']
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', extractable));

  const payload: BackupPayload = { key_id: identity.keyId, identity_pkcs8: b64uEncode(pkcs8), book };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, utf8(JSON.stringify(payload)) as Uint8Array<ArrayBuffer>);

  const blob: BackupBlob = {
    v: BACKUP_V,
    kdf,
    alg: 'A256GCM',
    iv: b64uEncode(iv),
    ct: b64uEncode(new Uint8Array(ct)),
    taken_at: (opts.now ?? (() => Math.floor(Date.now() / 1000)))(),
  };
  pkcs8.fill(0); // best-effort: drop the plaintext where we can
  return blob;
}

export interface Restored {
  keyId: string;
  book: Book;
  blobKeyIdMatches: boolean;
}

/** Decrypt a backup. Returns the key (pkcs8) + book; the caller decides to
 * apply them (UI shows key id + book size FIRST, then confirms). */
export async function openBackup(blob: BackupBlob, password: string): Promise<{ pkcs8: Uint8Array; payload: BackupPayload }> {
  if (blob.v !== BACKUP_V) throw new Error(`unsupported backup version ${blob.v}`);
  if (blob.kdf?.name !== 'argon2id' || blob.alg !== 'A256GCM') throw new Error('unsupported backup format');
  const key = await deriveKey(password, blob.kdf);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64uDecode(blob.iv) as Uint8Array<ArrayBuffer> },
      key,
      b64uDecode(blob.ct) as Uint8Array<ArrayBuffer>
    );
  } catch {
    throw new Error('wrong passphrase (or corrupted blob)'); // GCM tag is the oracle, 03
  }
  const payload = JSON.parse(fromUtf8(new Uint8Array(plain))) as BackupPayload;
  if (!payload.key_id || !payload.identity_pkcs8 || !payload.book) throw new Error('backup payload malformed');
  return { pkcs8: b64uDecode(payload.identity_pkcs8), payload };
}

/** Apply a restore to this vault: re-wrap the identity locally + adopt the
 * book. Returns whether the restored key matches what this device had. */
export async function applyRestore(vault: Vault, pkcs8: Uint8Array, payload: BackupPayload): Promise<Restored> {
  const keyId = await vault.restoreIdentity(pkcs8);
  await vault.saveBook(payload.book);
  return { keyId, book: payload.book, blobKeyIdMatches: keyId === payload.key_id };
}

/** Serialize/parse for the download/upload file surface. */
export function backupText(blob: BackupBlob): string {
  return `-----BEGIN WOTCHED BACKUP-----\n${JSON.stringify(blob, null, 2)}\n-----END WOTCHED BACKUP-----\n`;
}

export function parseBackupText(text: string): BackupBlob {
  const body = text
    .replace(/-----BEGIN WOTCHED BACKUP-----/g, '')
    .replace(/-----END WOTCHED BACKUP-----/g, '')
    .trim();
  const blob = JSON.parse(body) as BackupBlob;
  if (blob.v !== BACKUP_V || !blob.kdf || !blob.ct) throw new Error('not a WoTched backup file');
  return blob;
}

