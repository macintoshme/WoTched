import { validateDiscovery, WotcherClient, WotcherError, type DiscoveryDoc, type FetchImpl } from '../core/wotclient.js';
import { syncSite, type Alarm, type SyncOutcome } from '../core/sync.js';
import { addContact, deleteContact, emptyBook, joinSite, removeShare, setContactLevel, setShare, type Book, type InventoryEntry, type Level } from '../core/book.js';
import { exportBackup, openBackup, applyRestore, parseBackupText } from '../core/backup.js';
import { sendReport, type ReportInput } from '../core/publish.js';
import type { Vault } from '../core/vault.js';
import type { Kv } from '../core/store.js';
import { normalizeHandle } from '../lib/index.js';

/**
 * The service-worker brain, chrome-free and testable: the real bg/index.ts
 * wires this to chrome.* seams (storage areas, alarms, notifications).
 * MV3 statelessness rule (AGENTS.md): everything authoritative goes
 * through the injected Kvs — memory here is only per-message scratch.
 *
 * Signing policy (06 #3/#6, AGENTS.md): snapshots are only ever signed and
 * pushed for sites whose JOIN WIZARD the user completed — the wizard is
 * the explicit authorization; the per-push seal is mechanical after that.
 * Reports and revocations are separate explicit actions. Discovery and
 * checkpoint audits never sign anything.
 */

const INVENTORY = 'inventory:v1';
const ALARMS = 'alarms:v1';
const POLICY = 'policy:v1';
const sessionKey = (origin: string) => `session:${origin}`;

export interface BgDeps {
  vault: Vault;
  local: Kv;
  session: Kv;
  fetchImpl: FetchImpl;
  now: () => number;
  notify: (id: string, title: string, body: string) => void;
  setBadge: (text: string) => void;
}

export interface SiteStatus {
  origin: string;
  state: 'found' | 'joined' | 'none';
  serviceKeyId?: string;
  policyEpoch?: number;
  slot?: number;
  spread?: { state: string; until?: number; reason?: string };
  override?: 'none' | 'denied' | 'restored';
  sponsors?: number;
  lastSyncOk?: boolean;
  lastError?: string;
}

export interface StatusResponse {
  initialized: boolean;
  keyId: string | null;
  backupTakenAt?: number;
  book: Book;
  sites: SiteStatus[];
  alarms: Alarm[];
}

export type BgMessage =
  | { t: 'site-found'; origin: string; doc: DiscoveryDoc }
  | { t: 'page-ready'; origin: string }
  | { t: 'grant'; origin: string; grant: string }
  | { t: 'status' }
  | { t: 'init-identity' }
  | { t: 'join'; origin: string; shares: Record<string, Level> }
  | { t: 'set-contact'; handle: string; level: Level; name?: string; note?: string }
  | { t: 'set-level'; handle: string; level: Level }
  | { t: 'delete-contact'; handle: string }
  | { t: 'set-share'; origin: string; handle: string; level: Level; governanceOnly?: boolean }
  | { t: 'remove-share'; origin: string; handle: string }
  | { t: 'report'; origin: string; input: ReportInput }
  | { t: 'sync'; origin?: string }
  | { t: 'backup'; password: string }
  | { t: 'restore'; text: string; password: string }
  | { t: 'clear-alarms' };

export interface SessionRecord {
  token: string;
  exp: number;
  handle: string;
}

export class Bg {
  private constructor(readonly deps: BgDeps) {}
  static open(deps: BgDeps): Bg {
    return new Bg(deps);
  }

  async handle(msg: BgMessage): Promise<Record<string, unknown>> {
    switch (msg.t) {
      case 'site-found':
        return this.onSiteFound(msg.origin, msg.doc);
      case 'page-ready':
        return this.onPageReady(msg.origin);
      case 'grant':
        return this.onGrant(msg.origin, msg.grant);
      case 'status':
        return (await this.status()) as unknown as Record<string, unknown>;
      case 'init-identity': {
        const keyId = await this.deps.vault.init();
        return { ok: true, keyId };
      }
      case 'join': {
        const ok = await this.join(msg.origin, msg.shares);
        return { ok: true, ...ok };
      }
      case 'set-contact': {
        const book = await this.loadBook();
        const handle = normalizeHandle(msg.handle);
        if (!handle) return { ok: false, error: 'not a valid email identity' };
        await this.saveBook(addContact(book, { handle, level: msg.level, name: msg.name, note: msg.note }));
        return { ok: true };
      }
      case 'set-level': {
        const book = await this.loadBook();
        await this.saveBook(setContactLevel(book, msg.handle, msg.level));
        return { ok: true };
      }
      case 'delete-contact': {
        const book = await this.loadBook();
        await this.saveBook(deleteContact(book, msg.handle));
        void this.syncAll(); // sites must drop the entry promptly
        return { ok: true };
      }
      case 'set-share': {
        const book = await this.loadBook();
        const handle = normalizeHandle(msg.handle);
        if (!handle) return { ok: false, error: 'not a valid email identity' };
        // governanceOnly: a vote against a subject outside the book (06 #6) —
        // the ledger row exists ONLY to carry this vote; deleting contacts
        // never silently erases it (deleteContact keeps such rows)
        await this.saveBook(setShare(book, msg.origin, handle, msg.level, { governanceOnly: msg.governanceOnly }));
        void this.syncAll(msg.origin);
        return { ok: true };
      }
      case 'remove-share': {
        const book = await this.loadBook();
        const handle = normalizeHandle(msg.handle);
        if (!handle) return { ok: false, error: 'not a valid email identity' };
        await this.saveBook(removeShare(book, msg.origin, handle));
        void this.syncAll(msg.origin);
        return { ok: true };
      }
      case 'report': {
        const client = this.client(msg.origin);
        const res = await sendReport(this.deps.vault, client, msg.origin, msg.input, this.deps.now());
        return { ok: true, ...res };
      }
      case 'sync': {
        const results = await this.syncAll(msg.origin);
        return { ok: true, results };
      }
      case 'backup': {
        const book = await this.loadBook();
        const blob = await exportBackup(this.deps.vault, msg.password, book, { now: this.deps.now });
        book.backupTakenAt = blob.taken_at;
        await this.saveBook(book);
        return { ok: true, text: JSON.stringify(blob) };
      }
      case 'restore': {
        const { pkcs8, payload } = await openBackup(parseBackupText(msg.text), msg.password);
        const r = await applyRestore(this.deps.vault, pkcs8, payload);
        return { ok: true, keyId: r.keyId, matches: r.blobKeyIdMatches };
      }
      case 'clear-alarms':
        await this.deps.local.set(ALARMS, []);
        await this.updateBadge();
        return { ok: true };
    }
  }

  // ---- discovery & inventory (06 #2) --------------------------------------

  private async onSiteFound(origin: string, doc: DiscoveryDoc): Promise<Record<string, unknown>> {
    // Re-check the content-scripted doc as if untrusted (it crossed one
    // hop; the origin rule is enforced on the OPEN port anyway):
    try {
      validateDiscovery(origin, doc);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    const inv = (await this.deps.local.get<Record<string, InventoryEntry>>(INVENTORY)) ?? {};
    const prior = inv[origin];
    const book = await this.loadBook();
    const sites = { ...book.sites };
    if (prior && prior.serviceKeyId !== doc.service_key_id) {
      // service re-keyed (or swap attack): loud, and publishing pauses for
      // a human — the user can re-join to accept the new service key
      const s = sites[origin];
      if (s?.joined) sites[origin] = { ...s, joined: false };
      await this.saveBook({ ...book, sites });
      await this.pushAlarm(origin, {
        kind: 'tamper',
        origin,
        at: this.deps.now(),
        detail: `service key changed ${prior.serviceKeyId} → ${doc.service_key_id}`,
      });
      this.deps.notify(`swap-${origin}`, 'WoTcher identity changed', `${origin}: new service key. Publishing paused — review and re-join to accept.`);
      inv[origin] = { ...inv[origin], serviceKeyId: doc.service_key_id, foundAt: this.deps.now() };
      await this.deps.local.set(INVENTORY, inv);
      return { ok: true, paused: true };
    }
    const epoch = (await this.deps.local.get<Record<string, number>>(POLICY)) ?? {};
    if (prior && epoch[origin] !== undefined && epoch[origin] !== doc.policy_epoch) {
      await this.pushAlarm(origin, { kind: 'policy', origin, at: this.deps.now(), detail: `policy epoch ${epoch[origin]} → ${doc.policy_epoch}` });
    }
    epoch[origin] = doc.policy_epoch;
    await this.deps.local.set(POLICY, epoch);
    inv[origin] = {
      origin,
      serviceKeyId: doc.service_key_id,
      woTcher: origin, // the discovery doc is served BY the WoTcher's site (07)
      policyDigest: doc.policy_digest ?? undefined,
      foundAt: prior?.foundAt ?? this.deps.now(),
      state: sites[origin]?.joined ? 'joined' : 'found',
    };
    await this.deps.local.set(INVENTORY, inv);
    return { ok: true, found: true };
  }

  /** Login flow (02 step 4): while the user logs in at a site WE ALREADY
   * JOINED, ask the content script for a grant. Non-joined sites get
   * nothing — no exchange, no bind, no signature without the wizard. */
  private async onPageReady(origin: string): Promise<Record<string, unknown>> {
    const status = await this.deps.vault.status();
    const book = await this.loadBook();
    const site = book.sites[origin];
    if (!status.initialized || !site?.joined) return { ok: true, fetchGrant: false };
    const sess = await this.deps.session.get<SessionRecord>(sessionKey(origin));
    if (sess && sess.exp > this.deps.now() + 30) {
      void this.syncAll(origin); // token still good: audit + push in the background
      return { ok: true, fetchGrant: false };
    }
    return { ok: true, fetchGrant: true };
  }

  private async onGrant(origin: string, grant: string): Promise<Record<string, unknown>> {
    const status = await this.deps.vault.status();
    if (!status.initialized || !status.keyId) return { ok: false, error: 'identity not initialized' };
    const inv = (await this.deps.local.get<Record<string, InventoryEntry>>(INVENTORY)) ?? {};
    if (!inv[origin]) return { ok: false, error: 'site not in inventory' };
    const client = this.client(origin);
    try {
      const res = await client.exchangeSession(grant, status.keyId);
      await this.deps.session.set(sessionKey(origin), {
        token: res.token,
        exp: this.deps.now() + Math.max(0, res.expires_in - 60),
        handle: res.handle,
      } satisfies SessionRecord);
      const sync = await this.syncAll(origin);
      return { ok: true, handle: res.handle, invite_redeemed: !!res.invite_redeemed, sync };
    } catch (e) {
      if (e instanceof WotcherError) return { ok: false, error: `${e.code}: ${e.message}` };
      throw e;
    }
  }

  // ---- join wizard ---------------------------------------------------------

  /** Wizard completion (04): the explicit yes that authorizes publishing
   * at this site. `shares` is exactly the checked table — the wizard named
   * the site and showed each row (06 #5). */
  private async join(origin: string, shares: Record<string, Level>): Promise<{ slot?: number }> {
    let book = await this.loadBook();
    book = joinSite(book, origin);
    for (const [raw, level] of Object.entries(shares)) {
      const handle = normalizeHandle(raw);
      if (!handle) continue;
      book = setShare(book, origin, handle, level);
    }
    await this.saveBook(book);
    const results = await this.syncAll(origin);
    return results[0]?.published ? { slot: results[0].published.slot } : {};
  }

  // ---- sync plumbing -------------------------------------------------------

  client(origin: string): WotcherClient {
    return new WotcherClient(origin, origin, this.deps.fetchImpl, async () => {
      const sess = await this.deps.session.get<SessionRecord>(sessionKey(origin));
      return sess && sess.exp > this.deps.now() ? sess.token : null;
    });
  }

  /** Sync one or all joined sites. Sequential: shared book, no races. */
  async syncAll(origin?: string): Promise<SyncOutcome[]> {
    const inv = (await this.deps.local.get<Record<string, InventoryEntry>>(INVENTORY)) ?? {};
    let book = await this.loadBook();
    const out: SyncOutcome[] = [];
    for (const [site0, entry] of Object.entries(inv)) {
      if (origin && site0 !== origin) continue;
      if (!book.sites[site0]?.joined) continue;
      const sess = await this.deps.session.get<SessionRecord>(sessionKey(site0));
      if (!sess || sess.exp <= this.deps.now()) continue; // needs a login first
      try {
        const r = await syncSite(book, site0, {
          client: this.client(site0),
          vault: this.deps.vault,
          keyId: (await this.deps.vault.status()).keyId!,
          serviceKeyId: entry.serviceKeyId,
          now: this.deps.now,
        });
        book = r.book;
        await this.saveBook(book);
        for (const a of r.alarms) await this.pushAlarm(site0, a);
        out.push(r);
      } catch (e) {
        // Sync failure is surfaced, not silent — but never blocks browsing.
        await this.pushAlarm(site0, {
          kind: 'tamper',
          origin: site0,
          at: this.deps.now(),
          detail: `sync failed: ${e instanceof WotcherError ? `${e.code} ${e.message}` : String(e)}`,
        });
      }
    }
    return out;
  }

  // ---- state helpers -------------------------------------------------------

  async loadBook(): Promise<Book> {
    const status = await this.deps.vault.status();
    return status.initialized ? this.deps.vault.loadBook() : emptyBook();
  }
  private async saveBook(book: Book): Promise<void> {
    if ((await this.deps.vault.status()).initialized) await this.deps.vault.saveBook(book);
  }

  private async pushAlarm(origin: string, alarm: Alarm): Promise<void> {
    const alarms = (await this.deps.local.get<Alarm[]>(ALARMS)) ?? [];
    alarms.push(alarm);
    await this.deps.local.set(ALARMS, alarms.slice(-50));
    await this.updateBadge();
    const title = alarm.kind === 'takeover' ? '⚠ Key takeover suspected' : alarm.kind === 'tamper' ? '⚠ WoTcher audit' : alarm.kind === 'spread' ? 'Vouch spread' : alarm.kind === 'override' ? 'Governance decision' : 'Policy update';
    this.deps.notify(`${alarm.kind}-${origin}-${alarms.length}`, title, alarmDetailText(alarm));
  }

  private async updateBadge(): Promise<void> {
    const alarms = (await this.deps.local.get<Alarm[]>(ALARMS)) ?? [];
    this.deps.setBadge(alarms.length ? String(alarms.length) : '');
  }

  async status(): Promise<StatusResponse> {
    const vault = await this.deps.vault.status();
    const book = await this.loadBook();
    const inv = (await this.deps.local.get<Record<string, InventoryEntry>>(INVENTORY)) ?? {};
    const epoch = (await this.deps.local.get<Record<string, number>>(POLICY)) ?? {};
    const alarms = (await this.deps.local.get<Alarm[]>(ALARMS)) ?? [];
    const origins = [...new Set([...Object.keys(inv), ...Object.keys(book.sites)])];
    const sites: SiteStatus[] = origins.map((origin) => ({
      origin,
      state: book.sites[origin]?.joined ? 'joined' : inv[origin] ? 'found' : 'none',
      serviceKeyId: inv[origin]?.serviceKeyId,
      policyEpoch: epoch[origin],
      slot: book.sites[origin]?.lastPublished?.slot,
      spread: book.sites[origin]?.spread,
      override: book.sites[origin]?.override,
      sponsors: book.sites[origin]?.sponsors,
    }));
    return {
      initialized: vault.initialized,
      keyId: vault.keyId ?? null,
      backupTakenAt: book.backupTakenAt,
      book,
      sites,
      alarms,
    };
  }
}

function alarmDetailText(a: Alarm): string {
  switch (a.kind) {
    case 'takeover':
      return `${a.origin}: your handle is now sealed by a key you don't hold (${a.found_key_id.slice(0, 12)}…). If that wasn't you, open WoTched → Security.`;
    case 'foreign-bind':
      return `${a.origin}: your handle was bound to another key (${a.found_key_id.slice(0, 12)}…) before you published.`;
    case 'rollback':
      return `${a.origin}: snapshot history rewound from slot ${a.local_slot} to ${a.server_slot}.`;
    case 'tamper':
      return `${a.origin}: ${a.detail}`;
    case 'spread':
      return a.spread.state === 'paused'
        ? `${a.origin}: spread paused pending moderator review — auto-expires ${fmtTime(a.spread.until)}; moderators can clear early.`
        : `${a.origin}: seasoning — your vouches go live around ${fmtTime(a.spread.until)}.`;
    case 'override':
      return a.override === 'denied'
        ? `${a.origin}: a moderator vote is currently blocking your access here even though your class stands. Appeal to a moderator or the site owner — never silent.`
        : `${a.origin}: the owner has overridden a moderator deny on your account — you are restored.`;
    case 'policy':
      return `${a.origin}: ${a.detail}. Your access may change at the next verdict.`;
  }
}

function fmtTime(unix?: number): string {
  return unix ? new Date(unix * 1000).toLocaleString() : 'unknown';
}
