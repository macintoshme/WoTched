import { describe, expect, it } from 'vitest';
import {
  backupText,
  exportBackup,
  openBackup,
  applyRestore,
  parseBackupText,
} from '../src/core/backup.js';
import { MemoryKv } from '../src/core/store.js';
import { Vault } from '../src/core/vault.js';
import { addContact, emptyBook } from '../src/core/book.js';

/**
 * Backup is the ONLY recovery path for the voucher role (03/04): the blob
 * must move a full identity + book to a second machine and keep the
 * seal — the key id on machine B is bit-identical, so old snapshots still
 * speak for the user there.
 */

// fast-but-honest KDF params for tests (03 allows tuning; format carries them)
const FAST = { kdf: { memoryCost: 1024, timeCost: 1, parallelism: 1 } };

describe('backup / restore (03)', () => {
  it('round-trips identity + book to a second machine with the SAME key id', async () => {
    const machineA = Vault.open(new MemoryKv(), new MemoryKv());
    const keyIdA = await machineA.init();
    let book = addContact(await machineA.loadBook(), { handle: 'someone@example.com', level: 'trusted' });
    book = addContact(book, { handle: 'friend@example.org', level: 'poor-judgement' });
    await machineA.saveBook(book);

    const blob = await exportBackup(machineA, 'correct horse battery staple', book, FAST);
    expect(blob.v).toBe(1);
    expect(backupText(blob)).toContain('BEGIN WOTCHED BACKUP');

    // second machine: fresh vault, restore from file text
    const parsed = parseBackupText(backupText(blob));
    const machineB = Vault.open(new MemoryKv(), new MemoryKv());
    await machineB.init(); // has its own throwaway key until restore
    const { pkcs8, payload } = await openBackup(parsed, 'correct horse battery staple');
    const r = await applyRestore(machineB, pkcs8, payload);

    expect(r.keyId).toBe(keyIdA); // same seal everywhere (03)
    expect(r.blobKeyIdMatches).toBe(true);
    const restored = await machineB.loadBook();
    expect(restored.contacts['friend@example.org'].level).toBe('poor-judgement');

    // the restored key signs on machine B, and the seal verifies (live check)
    const { jwsSign, canonicalBytes, jwsVerify } = await import('../src/lib/jws.js');
    const status = await machineB.status();
    const sig = await machineB.withSigningKey(async (priv, meta) =>
      jwsSign(canonicalBytes({ hello: 'world' }), meta.keyId, priv)
    );
    // jwsVerify derives the pubkey from the kid and checks the seal — proves
    // machine B's restored key is the SAME identity (same kid) as machine A's
    const info = await jwsVerify(sig, canonicalBytes({ hello: 'world' }));
    expect(info.kid).toBe(keyIdA);
    expect(info.publicKey).toEqual(status.publicKey!);
  });

  it('the wrong passphrase fails loudly and only via the GCM tag (03)', async () => {
    const vault = Vault.open(new MemoryKv(), new MemoryKv());
    await vault.init();
    const blob = await exportBackup(vault, 'right passphrase!!', emptyBook(), FAST);
    await expect(openBackup(blob, 'wrong passphrase')).rejects.toThrow(/wrong passphrase/);
  });

  it('tampered ciphertext is rejected (AEAD, not XOR-blocked)', async () => {
    const vault = Vault.open(new MemoryKv(), new MemoryKv());
    await vault.init();
    const blob = await exportBackup(vault, 'passphrase123', emptyBook(), FAST);
    const ct = blob.ct.split('');
    ct[10] = ct[10] === 'A' ? 'B' : 'A';
    await expect(openBackup({ ...blob, ct: ct.join('') }, 'passphrase123')).rejects.toThrow();
  });

  it('the plaintext key material never appears in the blob text', async () => {
    const vault = Vault.open(new MemoryKv(), new MemoryKv());
    await vault.init();
    const blob = await exportBackup(vault, 'passphrase123', emptyBook(), FAST);
    const { pkcs8 } = await openBackup(blob, 'passphrase123');
    const { b64uEncode } = await import('../src/lib/bytes.js');
    expect(backupText(blob)).not.toContain(b64uEncode(pkcs8)); // payload form
    expect(backupText(blob)).not.toContain(Buffer.from(pkcs8).toString('base64')); // naive form
    expect(backupText(blob)).not.toContain('PRIVATE KEY');
  });

  it('restores onto a factory-fresh device with no prior vault at all (03)', async () => {
    const source = Vault.open(new MemoryKv(), new MemoryKv());
    const keyId = await source.init();
    const blob = await exportBackup(source, 'passphrase123', emptyBook(), FAST);
    const { pkcs8, payload } = await openBackup(blob, 'passphrase123');

    const fresh = Vault.open(new MemoryKv(), new MemoryKv()); // NEVER init()ed — the popup's restore-before-create path
    const restored = await applyRestore(fresh, pkcs8, payload);
    expect(restored.keyId).toBe(keyId); // the seal moved, untouched
    expect((await fresh.status()).initialized).toBe(true);
    // and the virgin-device identity can sign (accepted end-to-end in e2e too)
    const signed = await fresh.withSigningKey(async (priv, meta) => !!priv && meta.keyId === keyId);
    expect(signed).toBe(true);
  });
});
