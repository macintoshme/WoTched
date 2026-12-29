/**
 * Storage plumbing (06 "Storage model"). MV3 service workers are
 * short-lived, so NOTHING authoritative lives in memory — everything goes
 * through these async stores:
 *
 *   local    chrome.storage.local (or an in-memory map under test)
 *            → inventory, prefs, display names, non-secret identity info
 *   vault    chrome.storage.local, value = AES-GCM envelope
 *            → the address book (encrypted-at-rest where the platform
 *              allows; seals are the integrity anchor regardless)
 *   session  chrome.storage.session → WoTcher session tokens; cleared by
 *            the browser on restart, by us on logout/expiry
 */

export interface Kv {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export class MemoryKv implements Kv {
  private readonly m = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.m.has(key) ? (structuredClone(this.m.get(key)) as T) : undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.m.set(key, structuredClone(value));
  }
  async del(key: string): Promise<void> {
    this.m.delete(key);
  }
  async keys(): Promise<string[]> {
    return [...this.m.keys()];
  }
}

/** chrome.storage adapter (area: 'local' | 'session'). In tests, `chrome`
 * is undefined and callers wire MemoryKv instead. */
export function chromeKv(area: 'local' | 'session'): Kv {
  const store = chrome.storage[area];
  return {
    async get<T>(key: string) {
      const o = (await store.get(key)) as Record<string, unknown>;
      return o[key] as T | undefined;
    },
    async set(key, value) {
      await store.set({ [key]: value });
    },
    async del(key) {
      await store.remove(key);
    },
    async keys() {
      const o = (await store.get(null)) as Record<string, unknown>;
      return Object.keys(o);
    },
  };
}

// ---------------------------------------------------------------------------
// encryption envelope for the vault value (AES-GCM under a local key; the
// local key is the same non-extractable AES key that wraps the identity
// key — see core/vault.ts)
// ---------------------------------------------------------------------------

export interface Envelope {
  /** base64url strings: JSON stays JSON (06 — indexable, diffable) */
  alg: 'A256GCM';
  iv: string;
  ct: string;
}

import { b64uDecode, b64uEncode, utf8 } from '../lib/bytes.js';

export async function sealJson(aesKey: CryptoKey, value: unknown): Promise<Envelope> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pt = utf8(JSON.stringify(value));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, pt as Uint8Array<ArrayBuffer>);
  return { alg: 'A256GCM', iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) };
}

export async function openJson<T>(aesKey: CryptoKey, env: Envelope): Promise<T> {
  if (env.alg !== 'A256GCM') throw new Error(`unknown envelope alg ${env.alg}`);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64uDecode(env.iv) as Uint8Array<ArrayBuffer> },
    aesKey,
    b64uDecode(env.ct) as Uint8Array<ArrayBuffer>
  );
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pt)) as T;
}
