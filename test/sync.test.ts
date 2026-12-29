import { describe, expect, it } from 'vitest';
import { addContact, setShare, type Book } from '../src/core/book.js';
import { buildSignedSnapshot, syncSite, type SyncDeps } from '../src/core/sync.js';
import { verifySnapshot } from '../src/lib/index.js';
import { GRANT, HANDLE, MockWoTcher, ORIGIN, harness } from './helpers.js';

/**
 * Sync = CAS round-trip + audit (06 #7). These tests run the REAL engine
 * (WebCrypto seals, Merkle proofs, checkpoint monotonicity) against the
 * mock WoTcher, including the two-offline-laptops 409 dance and every
 * alarm class the docs promise to surface during ordinary use.
 */

function deps(h: Awaited<ReturnType<typeof harness>>): SyncDeps {
  return { client: h.client, vault: h.vault, keyId: h.keyId, serviceKeyId: h.mock.serviceKeyId, now: h.now };
}

describe('sync engine', () => {
  it('first-ever sync publishes the empty bind snapshot (06 #3: the publish IS the bind)', async () => {
    const h = await harness();
    const r = await syncSite(h.book0, ORIGIN, deps(h));
    expect(r.published).toEqual({ slot: 1, seq: 1 });
    expect(r.alarms).toEqual([]);
    expect(h.mock.voice?.signerKeyId).toBe(h.keyId);
    const site = r.book.sites[ORIGIN];
    expect(site.lastPublished?.slot).toBe(1);
    expect(site.checkpoints.length).toBeGreaterThanOrEqual(1); // GET checkpoint + appendix checkpoint
  });

  it('shared entries ship; unshared contacts never leave the device', async () => {
    const h = await harness();
    let book = addContact(h.book0, { handle: HANDLE, level: 'trusted' });
    book = addContact(book, { handle: 'friend@example.org', level: 'trusted' });
    book = setShare(book, ORIGIN, 'friend@example.org', 'trusted');
    const r = await syncSite(book, ORIGIN, deps(h));
    expect(r.published?.slot).toBe(1);
    const { artifact } = await verifySnapshot(h.mock.voice!.text, { now: h.now(), origin: ORIGIN });
    expect(Object.keys(artifact.entries)).toEqual(['friend@example.org']);
    expect(artifact.entries['friend@example.org'].level).toBe('trusted');
  });

  it('clean sync publishes nothing and stays silent', async () => {
    const h = await harness();
    const first = await syncSite(h.book0, ORIGIN, deps(h));
    const second = await syncSite(first.book, ORIGIN, deps(h));
    expect(second.published).toBeUndefined();
    expect(second.alarms).toEqual([]);
  });

  it('level edits ride the next snapshot with correct CAS base', async () => {
    const h = await harness();
    let book = addContact(h.book0, { handle: 'friend@example.org', level: 'trusted' });
    book = setShare(book, ORIGIN, 'friend@example.org', 'trusted');
    const r1 = await syncSite(book, ORIGIN, deps(h));
    const edited = setShare(r1.book, ORIGIN, 'friend@example.org', 'poor-judgement');
    const r2 = await syncSite(edited, ORIGIN, deps(h));
    expect(r2.published?.slot).toBe(2);
    const { artifact } = await verifySnapshot(h.mock.voice!.text, { now: h.now(), origin: ORIGIN });
    expect(artifact.base_slot).toBe(1);
    expect(artifact.entries['friend@example.org'].level).toBe('poor-judgement');
    expect(h.mock.journal).toHaveLength(2);
  });

  it('409 → re-merge against the winner slot and retry once (two offline laptops)', async () => {
    const h = await harness();
    const r1 = await syncSite(h.book0, ORIGIN, deps(h)); // our laptop: slot 1
    // offline here we add a contact; meanwhile the OTHER laptop (same
    // identity key) pushes a different dictionary and wins slot 2:
    const book = setShare(r1.book, ORIGIN, 'pal@example.com', 'trusted');
    const winner = await buildSignedSnapshot(h.vault, ORIGIN, 1, { 'other-device@example.org': { level: 'trusted' } }, h.now() + 5);
    h.mock.conflictWith = winner.text; // lands right before our PUT
    const r2 = await syncSite(book, ORIGIN, deps(h));
    expect(r2.published?.slot).toBe(3); // 1 ours, 2 winner (injected), 3 our retry
    expect(r2.alarms).toEqual([]); // same key — no false takeover alarm
    const { artifact } = await verifySnapshot(h.mock.voice!.text, { now: h.now(), origin: ORIGIN });
    expect(Object.keys(artifact.entries)).toEqual(['pal@example.com']); // local ledger wins for OUR dictionary
    expect(r2.book.sites[ORIGIN].lastPublished?.slot).toBe(3);
  });

  it('a different key sealing our handle raises the takeover alarm (03)', async () => {
    const h = await harness();
    const r1 = await syncSite(h.book0, ORIGIN, deps(h));
    const evil = await h.secondIdentity();
    await h.mock.inject(await evil.signSnapshot(h.mock.voice!.slot, {}));
    const r2 = await syncSite(r1.book, ORIGIN, deps(h));
    expect(r2.alarms.map((a) => a.kind)).toContain('takeover');
  });

  it('a foreign bind before we ever published is surfaced too', async () => {
    const h = await harness();
    const evil = await h.secondIdentity();
    await h.mock.inject(await evil.signSnapshot(0, {}));
    const r = await syncSite(h.book0, ORIGIN, deps(h));
    expect(r.alarms.map((a) => a.kind)).toContain('foreign-bind');
  });

  it('a rewound slot raises the rollback alarm', async () => {
    const h = await harness();
    // the book remembers publishing slot 2; the server now serves slot 1
    const s1 = await buildSignedSnapshot(h.vault, ORIGIN, 0, {}, h.now());
    const s2 = await buildSignedSnapshot(h.vault, ORIGIN, 1, {}, h.now() + 1);
    await h.mock.inject(s1.text); // server at slot 1
    const book: Book = {
      ...h.book0,
      sites: {
        ...h.book0.sites,
        [ORIGIN]: {
          ...h.book0.sites[ORIGIN],
          lastPublished: { slot: 2, entries: s2.snapshot.entries, signerKeyId: h.keyId, publishedAt: h.now() + 1 },
        },
      },
    };
    const r = await syncSite(book, ORIGIN, deps(h));
    expect(r.alarms.some((a) => a.kind === 'rollback' && a.local_slot === 2 && a.server_slot === 1)).toBe(true);
  });

  it('a checkpoint fork at the same size raises the tamper alarm', async () => {
    const h = await harness();
    const r1 = await syncSite(h.book0, ORIGIN, deps(h)); // stores checkpoint size 1
    // second sync: service signs a DIFFERENT root for the same journal size
    h.mock.fakeCheckpoint = { size: 1, root: 'f'.repeat(64) };
    const r2 = await syncSite(r1.book, ORIGIN, deps(h));
    expect(r2.alarms.some((a) => a.kind === 'tamper' && a.detail.includes('fork'))).toBe(true);
  });

  it('a shrunken journal (smaller checkpoint) raises the tamper alarm', async () => {
    const h = await harness();
    const r1 = await syncSite(h.book0, ORIGIN, deps(h)); // checkpoint size 1 stored
    h.mock.fakeCheckpoint = { size: 0, root: '0'.repeat(64) };
    const r = await syncSite(r1.book, ORIGIN, deps(h));
    expect(r.alarms.some((a) => a.kind === 'tamper' && a.detail.includes('shrank'))).toBe(true);
  });

  it('an unverifiable checkpoint raises the tamper alarm', async () => {
    const h = await harness();
    const r = await syncSite(h.book0, ORIGIN, { ...deps(h), serviceKeyId: (await h.secondIdentity()).keyId });
    expect(r.alarms.some((a) => a.kind === 'tamper' && a.detail.includes('checkpoint'))).toBe(true);
  });

  it('vouch_spread states are surfaced, never silent (D018)', async () => {
    const h = await harness();
    h.mock.vouchSpread = { state: 'seasoning', until: h.now() + 604_800, reason: 'new-member' };
    const r = await syncSite(h.book0, ORIGIN, deps(h));
    expect(r.spread?.state).toBe('seasoning');
    expect(r.alarms.some((a) => a.kind === 'spread')).toBe(true);
    expect(r.book.sites[ORIGIN].spread?.until).toBe(h.now() + 604_800);
  });

  it('a standing override raises ONE transition alarm, not one per sync (04/D022)', async () => {
    const h = await harness();
    h.mock.override = 'denied';
    const r1 = await syncSite(h.book0, ORIGIN, deps(h)); // none → denied: ALARM
    expect(r1.alarms.some((a) => a.kind === 'override' && a.override === 'denied')).toBe(true);
    expect(r1.book.sites[ORIGIN].override).toBe('denied');
    const r2 = await syncSite(r1.book, ORIGIN, deps(h)); // denied → denied: state, no new alarm
    expect(r2.alarms.some((a) => a.kind === 'override')).toBe(false);
    expect(r2.book.sites[ORIGIN].override).toBe('denied');
    // restored is a fresh transition → a new alarm, and the state clears
    h.mock.override = 'restored';
    const r3 = await syncSite(r2.book, ORIGIN, deps(h));
    expect(r3.alarms.some((a) => a.kind === 'override' && a.override === 'restored')).toBe(true);
    expect(r3.book.sites[ORIGIN].override).toBe('restored');
  });

  it('override clears silently when the server withdraws it (no alarm for good news)', async () => {
    const h = await harness();
    h.mock.override = 'denied';
    const r1 = await syncSite(h.book0, ORIGIN, deps(h));
    expect(r1.book.sites[ORIGIN].override).toBe('denied');
    h.mock.override = 'none';
    const r2 = await syncSite(r1.book, ORIGIN, deps(h));
    expect(r2.alarms.some((a) => a.kind === 'override')).toBe(false);
    expect(r2.book.sites[ORIGIN].override).toBeUndefined();
  });

  it('the sole-sponsor count rides the sync and lands in the book (06)', async () => {
    const h = await harness();
    h.mock.sponsors = 1;
    const r = await syncSite(h.book0, ORIGIN, deps(h));
    expect(r.book.sites[ORIGIN].sponsors).toBe(1);
  });

  it('un-joined sites refuse to sync at all', async () => {
    const h = await harness();
    const { emptyBook } = await import('../src/core/book.js');
    await expect(syncSite(emptyBook() as Book, ORIGIN, deps(h))).rejects.toThrow(/un-joined/);
  });
});

describe('session exchange (02 step 4)', () => {
  it('rejects a bad grant with a structured error', async () => {
    const mock = await MockWoTcher.create();
    const { WotcherClient, WotcherError } = await import('../src/core/wotclient.js');
    const client = new WotcherClient(ORIGIN, ORIGIN, mock.fetch);
    const bad = await client.exchangeSession('nope', 'wot1v6l8uvev0fznxv4an5987lds2h6utmc6q6k6vmvckw0mdqgvguaq2ee2a4').catch((e) => e);
    expect(bad).toBeInstanceOf(WotcherError);
    expect(bad.code).toBe('bad-grant');
  });

  it('the harness exchange bound the right handle', async () => {
    const h = await harness();
    const res = await h.client.exchangeSession(GRANT, h.keyId);
    expect(res.handle).toBe(HANDLE);
  });
});
