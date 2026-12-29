import type { Snapshot } from '../lib/schema.js';

/**
 * The address book (06 #5): the user's global trust in people, plus
 * per-site overlays, plus the publish-consent ledger. The Server NEVER
 * receives the full book — only entries explicitly shared with a site
 * (siteShares), and the snapshot builder (core/publish.ts) mechanically
 * enforces that boundary.
 *
 * Model notes from the docs:
 *  - D016: the default level for a NEW relationship is `trusted`, with
 *    the "set PoorJudgement if you don't trust them to vouch onward" note
 *    living in UI.
 *  - D014: handles are normalized mailboxes; entry keys MUST already be
 *    normalized (schema-enforced at sign time; book refuses them at write).
 *  - 06 #6: a governance vote against a subject not in the book creates
 *    an explicit governance-only entry — the vote must never stall for
 *    lack of a contact row.
 */

export type Level = 'trusted' | 'poor-judgement' | 'untrusted';
export const LEVELS: readonly Level[] = ['trusted', 'poor-judgement', 'untrusted'];

export interface Contact {
  /** normalized mailbox — the identity (D014); display names are separate */
  handle: string;
  name?: string;
  /** global level; default `trusted` on add (D016) */
  level: Level;
  addedAt: number;
  note?: string;
}

/** One row of the publish ledger for a site: an entry the user checked
 * "share with this site" at some point (or cast as a governance vote). */
export interface SiteShare {
  handle: string;
  level: Level;
  /** governance votes against subjects with no contact row (06 #6) */
  governanceOnly?: boolean;
  /** unix seconds the level was set (becomes the entry's `since`) */
  since: number;
}

export interface SiteState {
  origin: string;
  /** join wizard completed → publishing to this site is allowed at all */
  joined: boolean;
  /** the publish consent table (06: "the site learns an entry only if
   * 'share with this site' is checked") */
  shares: Record<string, SiteShare>;
  /** last state the server accepted (the CAS base for the next push) */
  lastPublished?: {
    slot: number;
    entries: Record<string, { level: Level }>;
    signerKeyId: string;
    publishedAt: number;
  };
  /** checkpoints collected across syncs — the tamper audit trail (05) */
  checkpoints: { size: number; root: string; text: string }[];
  /** last vouch_spread status seen (05/D018) — surfaced, never silent */
  spread?: { state: 'active' | 'seasoning' | 'paused'; until?: number; reason?: string };
  /** last governance override seen against ME (04/D022 self-disclosure) */
  override?: 'none' | 'denied' | 'restored';
  /** live trust links supporting my access here (06 sole-sponsor warning) */
  sponsors?: number;
}

export interface InventoryEntry {
  origin: string;
  serviceKeyId: string;
  woTcher: string; // where the discovery doc said the WoTcher lives
  policyDigest?: string;
  foundAt: number;
  /** state machine from 06 #2: found → joined (wizard) */
  state: 'found' | 'joined';
}

export interface Book {
  v: 1;
  contacts: Record<string, Contact>;
  sites: Record<string, SiteState>;
  /** unix seconds of the last completed backup export (the nag, 06/03) */
  backupTakenAt?: number;
}

export const emptyBook = (): Book => ({ v: 1, contacts: {}, sites: {} });

// ---------------------------------------------------------------------------
// mutations (pure; the UI layer confirms each one before calling — 06 #6
// "every book edit gets its own confirmation")
// ---------------------------------------------------------------------------

export function addContact(book: Book, c: Omit<Contact, 'addedAt'> & { addedAt?: number }): Book {
  const contact: Contact = { ...c, addedAt: c.addedAt ?? Math.floor(Date.now() / 1000) };
  return { ...book, contacts: { ...book.contacts, [contact.handle]: contact } };
}

export function setContactLevel(book: Book, handle: string, level: Level): Book {
  const c = book.contacts[handle];
  if (!c) throw new Error(`no contact ${handle}`);
  return { ...book, contacts: { ...book.contacts, [handle]: { ...c, level } } };
}

/** Deleting a contact: the CALLER must have surfaced the warning (06 #6 —
 * removal drops the entry from the next snapshot, silently erasing a
 * standing mod vote). This also removes shares derived from the contact
 * unless they are governance-only votes. */
export function deleteContact(book: Book, handle: string): Book {
  const contacts = { ...book.contacts };
  delete contacts[handle];
  const sites: Record<string, SiteState> = {};
  for (const [origin, s] of Object.entries(book.sites)) {
    const shares = { ...s.shares };
    const share = shares[handle];
    if (share && !share.governanceOnly) delete shares[handle];
    sites[origin] = { ...s, shares };
  }
  return { ...book, contacts, sites };
}

/** What deleting a contact would erase at each site (drives the warning). */
export function deleteImpact(book: Book, handle: string): { origin: string; level: Level }[] {
  const out: { origin: string; level: Level }[] = [];
  for (const [origin, s] of Object.entries(book.sites)) {
    const share = s.shares[handle];
    if (share && !share.governanceOnly) out.push({ origin, level: share.level });
  }
  return out;
}

export function effectiveLevel(book: Book, handle: string, origin?: string): Level | null {
  const overlay = origin ? book.sites[origin]?.shares[handle]?.level : undefined;
  if (overlay) return overlay;
  return book.contacts[handle]?.level ?? null;
}

/** Set/replace a site share ("share with this site" checked, level X). */
export function setShare(
  book: Book,
  origin: string,
  handle: string,
  level: Level,
  opts?: { governanceOnly?: boolean }
): Book {
  const site = ensureSite(book.sites[origin], origin);
  const share: SiteShare = {
    handle,
    level,
    since: Math.floor(Date.now() / 1000),
    ...(opts?.governanceOnly ? { governanceOnly: true } : {}),
  };
  return {
    ...book,
    sites: { ...book.sites, [origin]: { ...site, shares: { ...site.shares, [handle]: share } } },
  };
}

/** Un-check "share with this site": the entry leaves the NEXT snapshot —
 * the site remembers the previous snapshot until a new one lands (05). */
export function removeShare(book: Book, origin: string, handle: string): Book {
  const site = ensureSite(book.sites[origin], origin);
  const shares = { ...site.shares };
  delete shares[handle];
  return { ...book, sites: { ...book.sites, [origin]: { ...site, shares } } };
}

function ensureSite(s: SiteState | undefined, origin: string): SiteState {
  return s ?? { origin, joined: false, shares: {}, checkpoints: [] };
}

/** Join-wizard completion (04): publishing to this site is allowed at all
 * only after this. The UI runs the wizard; this records its outcome. */
export function joinSite(book: Book, origin: string): Book {
  const site = ensureSite(book.sites[origin], origin);
  return { ...book, sites: { ...book.sites, [origin]: { ...site, joined: true } } };
}

/** The snapshot dictionary this book WOULD publish at `origin` right now
 * (05 entries). Publishing itself lives in core/publish.ts; this is the
 * consent-filtered projection — pure and testable. */
export function projectEntries(book: Book, origin: string): Record<string, { level: Level; since?: number }> {
  const site = book.sites[origin];
  if (!site?.joined) return {};
  const entries: Record<string, { level: Level; since?: number }> = {};
  for (const [handle, share] of Object.entries(site.shares)) {
    entries[handle] = { level: share.level, since: share.since };
  }
  return entries;
}

/** Record the server's acceptance (advances the CAS base). */
export function recordPublished(book: Book, origin: string, snap: Snapshot, slot: number, signerKeyId: string): Book {
  const site = ensureSite(book.sites[origin], origin);
  return {
    ...book,
    sites: {
      ...book.sites,
      [origin]: {
        ...site,
        lastPublished: {
          slot,
          entries: snap.entries,
          signerKeyId,
          publishedAt: snap.published_at,
        },
      },
    },
  };
}

/** Keep only the newest checkpoints (bounded audit trail; the newest is
 * all a rollback check needs plus the most recent few for context). */
export function keepCheckpoints(cps: SiteState['checkpoints'], cap = 20): SiteState['checkpoints'] {
  return cps.slice(-cap);
}
