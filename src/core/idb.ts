import type { Kv } from './store.js';

/**
 * Minimal IndexedDB Kv (06 storage model): the identity wrap record and
 * the local AES key are CryptoKey/binary material — chrome.storage cannot
 * hold those, but IndexedDB stores them via structuredClone (a
 * non-extractable CryptoKey survives; that is what makes the wrap-at-rest
 * custody model possible). The rest of the app talks to `Kv` and does not
 * care which adapter it got.
 */

const DB_NAME = 'wotched';
const STORE = 'kv';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = run(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

export function idbKv(): Kv {
  let dbP: Promise<IDBDatabase> | null = null;
  const db = () => (dbP ??= openDb());
  return {
    async get<T>(key: string) {
      const v = await tx<T | undefined>(await db(), 'readonly', (s) => s.get(key));
      return v === undefined ? undefined : v;
    },
    async set(key, value) {
      await tx(await db(), 'readwrite', (s) => s.put(value, key));
    },
    async del(key) {
      await tx(await db(), 'readwrite', (s) => s.delete(key));
    },
    async keys() {
      return tx<string[]>(await db(), 'readonly', (s) => s.getAllKeys());
    },
  };
}
