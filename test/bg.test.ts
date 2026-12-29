import { describe, expect, it } from 'vitest';
import { Bg, type BgDeps } from '../src/bg/app.js';
import type { DiscoveryDoc } from '../src/core/wotclient.js';
import { MemoryKv } from '../src/core/store.js';
import { GRANT, HANDLE, ORIGIN, harness } from './helpers.js';

/**
 * The service-worker brain end-to-end on fakes: discovery → wizard →
 * grant handoff → first bind publish → consent edits → audits surfacing
 * as alarms + notifications. chrome.* is only seams (MemoryKv, notify,
 * badge); everything else is production code paths.
 */

interface BgHarness {
  bg: Bg;
  h: Awaited<ReturnType<typeof harness>>;
  notifications: { id: string; title: string; body: string }[];
  badge: () => string;
  status: () => Promise<Awaited<ReturnType<Bg['status']>>>;
  doc: (over?: Partial<DiscoveryDoc>) => DiscoveryDoc;
}

async function bgHarness(): Promise<BgHarness> {
  const h = await harness();
  // NOTE: the harness client/token is for the mock's sake; Bg keeps its OWN
  // stores and token, exactly like the service worker does.
  const notifications: BgHarness['notifications'] = [];
  let badge = '';
  const deps: BgDeps = {
    vault: h.vault,
    local: new MemoryKv(),
    session: new MemoryKv(),
    fetchImpl: h.mock.fetch,
    now: h.now,
    notify: (id, title, body) => notifications.push({ id, title, body }),
    setBadge: (t) => (badge = t),
  };
  const bg = Bg.open(deps);
  return {
    bg,
    h,
    notifications,
    badge: () => badge,
    status: () => bg.status(),
    doc: (over = {}) => ({
      v: 1,
      api: '1',
      origin: ORIGIN,
      service_key_id: h.mock.serviceKeyId,
      service_pubkey: '',
      policy_digest: null,
      policy_epoch: 0,
      latest_checkpoint: null,
      time: h.now(),
      ...over,
    }),
  };
}

describe('bg journey (02/03/04/06)', () => {
  it('identity → discovery → wizard → grant → bind publish → consent edits', async () => {
    const b = await bgHarness();

    // key ceremony (explicit user action, 03 step 1)
    const init = await b.bg.handle({ t: 'init-identity' });
    expect(init.ok).toBe(true);

    // site appears — inventory records it, state `found`
    const found = await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc() });
    expect(found).toMatchObject({ ok: true, found: true });

    // NOT joined yet → the login probe must NOT ask for a grant:
    // no exchange, no bind, no signature without the wizard (AGENTS.md)
    const ready0 = await b.bg.handle({ t: 'page-ready', origin: ORIGIN });
    expect(ready0.fetchGrant).toBe(false);
    expect(b.h.mock.voice).toBeNull(); // nothing was published

    // user adds a contact and completes the wizard sharing them
    await b.bg.handle({ t: 'set-contact', handle: 'friend@example.org', level: 'trusted' });
    const join = await b.bg.handle({ t: 'join', origin: ORIGIN, shares: { 'friend@example.org': 'trusted' } });
    // join ran sync but there is no session yet → no publish yet, wizard only records consent
    expect(join.ok).toBe(true);
    const s1 = await b.status();
    expect(s1.sites.find((x) => x.origin === ORIGIN)?.state).toBe('joined');
    expect(b.h.mock.voice).toBeNull();

    // login at the site now: probe wants a grant, content script fetches it
    const ready1 = await b.bg.handle({ t: 'page-ready', origin: ORIGIN });
    expect(ready1.fetchGrant).toBe(true);
    const granted = await b.bg.handle({ t: 'grant', origin: ORIGIN, grant: GRANT });
    expect(granted).toMatchObject({ ok: true, handle: HANDLE });

    // THE BIND: first snapshot sealed by our key, sharing exactly the wizard table
    expect(b.h.mock.voice?.signerKeyId).toBe(b.h.keyId);
    const { artifact } = await (await import('../src/lib/index.js')).verifySnapshot(b.h.mock.voice!.text, {
      now: b.h.now(),
      origin: ORIGIN,
    });
    expect(Object.keys(artifact.entries)).toEqual(['friend@example.org']);

    // unshare → next snapshot drops the entry (site learns only via pushes)
    await b.bg.handle({ t: 'remove-share', origin: ORIGIN, handle: 'friend@example.org' });
    const synced = await b.bg.handle({ t: 'sync', origin: ORIGIN });
    expect(synced.ok).toBe(true);
    const { artifact: a2 } = await (await import('../src/lib/index.js')).verifySnapshot(b.h.mock.voice!.text, {
      now: b.h.now(),
      origin: ORIGIN,
    });
    expect(Object.keys(a2.entries)).toEqual([]);
  });

  it('a service key swap pauses publishing and shouts (06 #2)', async () => {
    const b = await bgHarness();
    await b.bg.handle({ t: 'init-identity' });
    await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc() });
    await b.bg.handle({ t: 'join', origin: ORIGIN, shares: {} });
    const evil = await b.h.secondIdentity();
    await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc({ service_key_id: evil.keyId }) });
    const st = await b.status();
    expect(st.sites.find((x) => x.origin === ORIGIN)?.state).toBe('found'); // publishing PAUSED
    expect(st.alarms.some((a) => a.kind === 'tamper' && a.detail.includes('service key changed'))).toBe(true);
    expect(b.notifications.some((n) => n.title.includes('identity changed'))).toBe(true);
  });

  it('a policy epoch bump is surfaced (06 #8)', async () => {
    const b = await bgHarness();
    await b.bg.handle({ t: 'init-identity' });
    await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc({ policy_epoch: 0 }) });
    await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc({ policy_epoch: 1 }) });
    const st = await b.status();
    expect(st.alarms.some((a) => a.kind === 'policy')).toBe(true);
  });

  it('takeover during ordinary sync → badge + loud notification (03/06 #8)', async () => {
    const b = await bgHarness();
    await b.bg.handle({ t: 'init-identity' });
    await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc() });
    await b.bg.handle({ t: 'join', origin: ORIGIN, shares: {} });
    await b.bg.handle({ t: 'grant', origin: ORIGIN, grant: GRANT });
    const evil = await b.h.secondIdentity();
    await b.h.mock.inject(await evil.signSnapshot(b.h.mock.voice!.slot, {}));
    await b.bg.handle({ t: 'sync', origin: ORIGIN });
    const st = await b.status();
    expect(st.alarms.some((a) => a.kind === 'takeover')).toBe(true);
    expect(b.badge()).toBe(String(st.alarms.length));
    expect(b.notifications.some((n) => n.title.includes('takeover'))).toBe(true);
    // clear silences the badge
    await b.bg.handle({ t: 'clear-alarms' });
    expect(b.badge()).toBe('');
  });

  it('a bogus discovery doc is refused at the boundary', async () => {
    const b = await bgHarness();
    await b.bg.handle({ t: 'init-identity' });
    const r = await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc({ origin: 'https://evil.example' }) });
    expect(r.ok).toBe(false);
  });

  it('governance-only vote: a stranger gets a ledger row, ships sealed, survives deletes (06 #6)', async () => {
    const b = await bgHarness();
    await b.bg.handle({ t: 'init-identity' });
    await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc() });
    await b.bg.handle({ t: 'join', origin: ORIGIN, shares: {} });
    await b.bg.handle({ t: 'grant', origin: ORIGIN, grant: GRANT });

    // vote against a subject with NO contact row — mixed case must normalize
    const r = await b.bg.handle({ t: 'set-share', origin: ORIGIN, handle: 'Spammer@Example.ORG', level: 'untrusted', governanceOnly: true });
    expect(r.ok).toBe(true);
    await b.bg.handle({ t: 'sync', origin: ORIGIN });
    const st = await b.status();
    expect(st.book.sites[ORIGIN]?.shares['spammer@example.org']).toMatchObject({ level: 'untrusted', governanceOnly: true });

    // and it SHIPPED — the snapshot is the vote (04: entries are votes)
    const { artifact } = await (await import('../src/lib/index.js')).verifySnapshot(b.h.mock.voice!.text, {
      now: b.h.now(),
      origin: ORIGIN,
    });
    expect(artifact.entries['spammer@example.org']?.level).toBe('untrusted');

    // a non-identity is refused at the boundary, ledger untouched
    const bad = await b.bg.handle({ t: 'set-share', origin: ORIGIN, handle: 'not-an-email', level: 'untrusted', governanceOnly: true });
    expect(bad.ok).toBe(false);

    // the standing vote is never silently erased by contact delete churn (06 #6)
    await b.bg.handle({ t: 'set-contact', handle: 'spammer@example.org', level: 'trusted' });
    await b.bg.handle({ t: 'delete-contact', handle: 'spammer@example.org' });
    const st2 = await b.status();
    expect(st2.book.sites[ORIGIN]?.shares['spammer@example.org']?.governanceOnly).toBe(true);
    expect(st2.book.contacts['spammer@example.org']).toBeUndefined();
  });

  it('override + sponsors surface through status (D022 self-disclosure)', async () => {
    const b = await bgHarness();
    await b.bg.handle({ t: 'init-identity' });
    await b.bg.handle({ t: 'site-found', origin: ORIGIN, doc: b.doc() });
    await b.bg.handle({ t: 'join', origin: ORIGIN, shares: {} });
    await b.bg.handle({ t: 'grant', origin: ORIGIN, grant: GRANT });
    b.h.mock.override = 'denied';
    b.h.mock.sponsors = 1;
    await b.bg.handle({ t: 'sync', origin: ORIGIN });
    const st = await b.status();
    const site = st.sites.find((s) => s.origin === ORIGIN);
    expect(site?.override).toBe('denied');
    expect(site?.sponsors).toBe(1);
    // and the transition is an alarm + notification, not a quiet book edit
    expect(st.alarms.some((a) => a.kind === 'override' && a.override === 'denied')).toBe(true);
    expect(b.notifications.some((n) => n.title === 'Governance decision')).toBe(true);
  });
});
