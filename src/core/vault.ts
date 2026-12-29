import {
  generateIdentity,
  generateLocalAesKey,
  importIdentityPkcs8,
  unwrapIdentityPrivateKey,
  type WrappedIdentityKey,
} from '../lib/keys.js';
import { b64uDecode, b64uEncode } from '../lib/bytes.js';
import type { Book } from './book.js';
import { emptyBook } from './book.js';
import { openJson, sealJson, type Envelope, type Kv } from './store.js';

/**
 * The vault: identity-key custody + the encrypted address book (06 #1,
 * 03 custody). Layout:
 *
 *   keyStore ('aes')      → the local non-extractable AES-GCM key
 *   keyStore ('identity') → WrappedIdentityKey (base64 fields)
 *   local ('book:v1')     → AES-GCM envelope of the Book JSON
 *
 * MV3 service workers die constantly, so `withSigningKey` unwraps a fresh
 * NON-extractable key per signing operation and drops it after — there is
 * no unlocked-key cache to leak. Every call path through it exists behind
 * an explicit user action (AGENTS.md: no silent signing).
 */

const AES_KEY = 'aes';
const IDENTITY = 'identity';
const BOOK_KEY = 'book:v1';

/** wire-safe form (chrome.storage needs JSON; IDB is fine with it too) */
interface StoredIdentity {
  wrapped: string;
  iv: string;
  publicKey: string;
  keyId: string;
}

const toStored = (r: WrappedIdentityKey): StoredIdentity => ({
  wrapped: b64uEncode(r.wrapped),
  iv: b64uEncode(r.iv),
  publicKey: b64uEncode(r.publicKey),
  keyId: r.keyId,
});
const fromStored = (s: StoredIdentity): WrappedIdentityKey => ({
  wrapped: b64uDecode(s.wrapped),
  iv: b64uDecode(s.iv),
  publicKey: b64uDecode(s.publicKey),
  keyId: s.keyId,
});

export interface VaultStatus {
  initialized: boolean;
  keyId?: string;
  publicKey?: Uint8Array;
  bookSavedAt?: number;
}

export class Vault {
  private constructor(
    private readonly keyStore: Kv,
    private readonly local: Kv
  ) {}

  static open(keyStore: Kv, local: Kv): Vault {
    return new Vault(keyStore, local);
  }

  /** Key ceremony (03): generate once; re-invocation returns the existing
   * key. UI shows fingerprint + backup nag right after (03 step 1). */
  async init(): Promise<string> {
    const existing = await this.keyStore.get<StoredIdentity>(IDENTITY);
    if (existing) return existing.keyId;
    const aes = await generateLocalAesKey();
    await this.keyStore.set(AES_KEY, aes);
    const identity = await generateIdentity(aes);
    await this.keyStore.set(IDENTITY, toStored(identity));
    if (!(await this.local.get<Envelope>(BOOK_KEY))) {
      await this.local.set(BOOK_KEY, await sealJson(aes, emptyBook()));
    }
    return identity.keyId;
  }

  async status(): Promise<VaultStatus> {
    const stored = await this.keyStore.get<StoredIdentity>(IDENTITY);
    if (!stored) return { initialized: false };
    return {
      initialized: true,
      keyId: stored.keyId,
      publicKey: b64uDecode(stored.publicKey),
    };
  }

  /** The signing path. Key is non-extractable, single-use, never stored. */
  async withSigningKey<T>(fn: (key: CryptoKey, meta: { keyId: string; publicKey: Uint8Array }) => Promise<T>): Promise<T> {
    const { aes, identity } = await this.parts();
    const priv = await unwrapIdentityPrivateKey(fromStored(identity), aes);
    try {
      return await fn(priv, { keyId: identity.keyId, publicKey: b64uDecode(identity.publicKey) });
    } finally {
      // nothing to zero for a non-extractable CryptoKey; dropping the
      // reference is the deal — GC is the wipe
    }
  }

  async loadBook(): Promise<Book> {
    const { aes } = await this.parts();
    const env = await this.local.get<Envelope>(BOOK_KEY);
    return env ? await openJson<Book>(aes, env) : emptyBook();
  }

  async saveBook(book: Book): Promise<void> {
    const { aes } = await this.parts();
    await this.local.set(BOOK_KEY, await sealJson(aes, book));
  }

  /** Backup export/import (03/06) live in core/backup.ts; these are the
   * custody primitives it drives. */
  async parts(): Promise<{ aes: CryptoKey; identity: StoredIdentity }> {
    const aes = await this.keyStore.get<CryptoKey>(AES_KEY);
    const identity = await this.keyStore.get<StoredIdentity>(IDENTITY);
    if (!aes || !identity) throw new Error('vault uninitialized');
    return { aes, identity };
  }

  async restoreIdentity(pkcs8: Uint8Array): Promise<string> {
    // Restoring on a FRESH device is the whole point of a backup (03):
    // if this device has no local wrapping key yet, create one now — the
    // imported key is then wrapped exactly like a locally generated one,
    // and its key id is unchanged (the seal is the identity, not the box).
    if (!(await this.keyStore.get<CryptoKey>(AES_KEY))) {
      await this.keyStore.set(AES_KEY, await generateLocalAesKey());
    }
    const aes = (await this.keyStore.get<CryptoKey>(AES_KEY))!;
    const identity = await importIdentityPkcs8(pkcs8, aes);
    await this.keyStore.set(IDENTITY, toStored(identity));
    return identity.keyId;
  }
}
