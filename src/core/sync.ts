import {
  canonicalBytes,
  canonicalize,
  jwsSign,
  sha256Hex,
  utf8,
  verifyCheckpoint,
  verifySnapshot,
  leafHash,
  merkleVerify,
  type Snapshot,
} from '../lib/index.js';
import type { Vault } from './vault.js';
import { projectEntries, recordPublished, keepCheckpoints, type Book, type Level, type SiteState } from './book.js';
import { staleConflict, WotcherError, type InclusionProof, type Override, type VouchSpread, type WotcherClient } from './wotclient.js';

/**
 * Sync (06 #7): every sync is a compare-and-swap round-trip AND an audit.
 *
 *   pull current snapshot + slot + checkpoint
 *     → re-verify the seal (mailbox rule, 03: never trust served bytes)
 *     → the signer must be OUR key (else takeover alarm, 03)
 *     → the slot must not have gone backwards (else rollback alarm)
 *     → checkpoint seal + monotonic journal growth (journal fork / rewind
 *       = tamper alarm, 05 "CT's trick")
 *   merge local edits (the local consent ledger is the sole authority for
 *   what WE publish — the two-offline-laptops rule) and push against the
 *   fetched slot; 409 → re-merge against the winner's slot and retry once.
 *
 * Pure logic, dependencies injected; WebCrypto underneath, so Node tests
 * exercise the exact code the service worker runs.
 */

export type Alarm =
  | { kind: 'takeover'; origin: string; at: number; expected_key_id: string; found_key_id: string }
  | { kind: 'foreign-bind'; origin: string; at: number; found_key_id: string }
  | { kind: 'rollback'; origin: string; at: number; local_slot: number; server_slot: number }
  | { kind: 'tamper'; origin: string; at: number; detail: string }
  | { kind: 'spread'; origin: string; at: number; spread: VouchSpread }
  /** a governance override stands against US here (04/D022 self-disclosure).
   * Raised on TRANSITION (none→denied etc.), not per-sync: a standing deny
   * is a state, and alarms are events. */
  | { kind: 'override'; origin: string; at: number; override: 'denied' | 'restored' }
  /** policy epoch changed at a site — access may change at next verdict (06 #8) */
  | { kind: 'policy'; origin: string; at: number; detail: string };

export interface SyncDeps {
  client: WotcherClient;
  vault: Pick<Vault, 'withSigningKey'>;
  /** own identity key id (from vault.status — no unwrap to read it) */
  keyId: string;
  /** from the discovery doc (inventory): the service key signing checkpoints */
  serviceKeyId: string;
  now: () => number;
}

export interface SyncOutcome {
  book: Book;
  alarms: Alarm[];
  published?: { slot: number; seq: number };
  spread: VouchSpread | null;
}

export async function syncSite(book: Book, origin: string, deps: SyncDeps): Promise<SyncOutcome> {
  const now = deps.now;
  const alarms: Alarm[] = [];
  const site = book.sites[origin];
  if (!site?.joined) throw new Error(`sync to un-joined site ${origin}`);

  const res = await deps.client.getSnapshot();
  const spread: VouchSpread | null = res.vouch_spread ?? null;
  // self-disclosures (D022): governance state about US, from the server.
  // 'none' normalizes to null: no standing state at all (nothing stored).
  const override: Override | null = res.override && res.override !== 'none' ? res.override : null;
  const sponsors = res.sponsors ?? null;

  // ---- checkpoint: service seal + monotonic journal growth (05) ----
  let checkpointAccepted = false;
  try {
    const cp = await verifyCheckpoint(res.checkpoint, deps.serviceKeyId);
    const last = site.checkpoints.at(-1);
    if (last && cp.size < last.size) {
      alarms.push({ kind: 'tamper', origin, at: now(), detail: `journal shrank: checkpoint size ${cp.size} < stored ${last.size}` });
    } else if (last && cp.size === last.size && cp.root !== last.root) {
      alarms.push({ kind: 'tamper', origin, at: now(), detail: `journal fork at size ${cp.size}: roots differ` });
    } else {
      checkpointAccepted = true;
    }
  } catch (e) {
    alarms.push({ kind: 'tamper', origin, at: now(), detail: `checkpoint rejected: ${(e as Error).message}` });
  }

  // ---- the pull-side audit of our own snapshot (03 takeover semantics) ----
  let serverEntries: Record<string, { level: Level; since?: number }> | null = null;
  if (res.snapshot !== null) {
    try {
      // served history: accepted window is huge — old is valid, just old
      const { artifact, signer } = await verifySnapshot(res.snapshot, {
        now: now(),
        origin,
        window: { past: 10 * 365 * 86_400, future: 300 },
      });
      serverEntries = artifact.entries;
      if (artifact.base_slot + 1 !== res.slot) {
        alarms.push({
          kind: 'tamper',
          origin,
          at: now(),
          detail: `slot mismatch: current slot ${res.slot}, artifact built on base_slot ${artifact.base_slot}`,
        });
      }
      // The pointer is the SEAL, not the server's cache: a snapshot under
      // our handle sealed by a key we don't hold is 03's takeover.
      if (signer.kid !== deps.keyId) {
        if (site.lastPublished) {
          alarms.push({ kind: 'takeover', origin, at: now(), expected_key_id: deps.keyId, found_key_id: signer.kid });
        } else {
          alarms.push({ kind: 'foreign-bind', origin, at: now(), found_key_id: signer.kid });
        }
      }
      if (site.lastPublished && res.slot < site.lastPublished.slot) {
        alarms.push({ kind: 'rollback', origin, at: now(), local_slot: site.lastPublished.slot, server_slot: res.slot });
      }
    } catch (e) {
      // a snapshot served under OUR handle that doesn't verify is tampering
      alarms.push({ kind: 'tamper', origin, at: now(), detail: `served snapshot rejected: ${(e as Error).message}` });
    }
  }

  // ---- merge + push (CAS) ----
  const desired = projectEntries(book, origin);
  // a standing override is disclosed on every sync; the ALARM is for the
  // transition (none→denied, denied→restored): states are visible in the
  // site section, alarms mark the moment they change. Never silent.
  // (override is already narrowed to denied|restored|null — 'none' cleared.)
  if (override && site.override !== override) {
    alarms.push({ kind: 'override', origin, at: now(), override });
  }
  const out = applySite(book, origin, {
    spread,
    override,
    sponsors,
    checkpoints: checkpointAccepted ? acceptCheckpoint(site, res.checkpoint) : site.checkpoints,
  });

  const firstEver = !site.lastPublished && res.snapshot === null && res.slot === 0;
  if (differs(desired, serverEntries) || firstEver) {
    const push = await pushSnapshot(out, origin, desired, res.slot, alarms, deps);
    if ('conflict' in push) {
      // two-offline-laptops rule: our consent ledger is authoritative for
      // OUR dictionary — rebuild against the winner's slot, retry once
      const retry = await pushSnapshot(push.conflict.book, origin, desired, push.conflict.current_slot, alarms, deps);
      if ('conflict' in retry) {
        return { book: retry.conflict.book, alarms, spread: retry.conflict.spread ?? spread };
      }
      return finish(retry);
    }
    return finish(push);
  }

  if (spread && spread.state !== 'active') alarms.push({ kind: 'spread', origin, at: now(), spread });
  return { book: out, alarms, spread };

  function finish(p: PushOk): SyncOutcome {
    if (p.spread && p.spread.state !== 'active') alarms.push({ kind: 'spread', origin, at: now(), spread: p.spread });
    return { book: p.book, alarms, published: { slot: p.slot, seq: p.seq }, spread: p.spread ?? spread };
  }
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

interface PushOk {
  book: Book;
  slot: number;
  seq: number;
  spread: VouchSpread | null;
}
interface PushConflict {
  conflict: { book: Book; current_slot: number; spread: VouchSpread | null };
}

/** Seal a snapshot for `origin` at `base_slot` with our identity key. The
 * returned text is exactly what the journal will store verbatim (05 rule
 * 1) — signing is only ever reached through an explicit user flow. */
export async function buildSignedSnapshot(
  vault: Pick<Vault, 'withSigningKey'>,
  origin: string,
  baseSlot: number,
  entries: Record<string, { level: Level; since?: number }>,
  publishedAt: number
): Promise<{ text: string; snapshot: Snapshot; keyId: string }> {
  const def = {
    v: 1 as const,
    type: 'snapshot' as const,
    site: origin,
    base_slot: baseSlot,
    published_at: publishedAt,
    entries,
  };
  const { sig, keyId } = await vault.withSigningKey(async (priv, meta) => ({
    sig: await jwsSign(canonicalBytes(def), meta.keyId, priv),
    keyId: meta.keyId,
  }));
  return { text: canonicalize({ ...def, sig }) as string, snapshot: { ...def, sig }, keyId };
}

async function pushSnapshot(
  book: Book,
  origin: string,
  desired: Record<string, { level: Level; since?: number }>,
  baseSlot: number,
  alarms: Alarm[],
  deps: SyncDeps
): Promise<PushOk | PushConflict> {
  const { text, snapshot, keyId } = await buildSignedSnapshot(deps.vault, origin, baseSlot, desired, deps.now());

  try {
    const res = await deps.client.putSnapshot(text);
    let out = recordPublished(book, origin, snapshot, res.slot, keyId);

    // audit what the server recorded: our bytes, in the journal, under the
    // fresh checkpoint (05: proof over canonical bytes)
    const appendProblems = await auditAppendix(text, res.inclusion_proof, res.checkpoint, deps);
    for (const detail of appendProblems) alarms.push({ kind: 'tamper', origin, at: deps.now(), detail });

    const site = out.sites[origin];
    // the PUT echoes the fresh self-disclosure; a mod vote landing between
    // our GET and PUT is a legitimate transition — alarm the same way.
    // 'none' normalizes to null (cleared) so the book never stores 'none'.
    const putOverride: Override | null = res.override && res.override !== 'none' ? res.override : null;
    if (putOverride && site.override !== putOverride) {
      alarms.push({ kind: 'override', origin, at: deps.now(), override: putOverride });
    }
    out = applySite(out, origin, {
      spread: res.vouch_spread ?? null,
      override: putOverride,
      sponsors: res.sponsors ?? null,
      checkpoints: appendProblems.length ? site.checkpoints : acceptCheckpoint(site, res.checkpoint),
    });
    return { book: out, slot: res.slot, seq: res.seq, spread: res.vouch_spread ?? null };
  } catch (e) {
    const conflict = staleConflict(e);
    if (conflict) {
      return { conflict: { book, current_slot: conflict.current_slot, spread: conflict.vouch_spread } };
    }
    throw e;
  }
}

/** Verify our just-published artifact really is in the journal where the
 * service says it is (inclusion proof against the fresh checkpoint). */
async function auditAppendix(snapshotText: string, proof: InclusionProof, checkpointText: string, deps: SyncDeps): Promise<string[]> {
  const problems: string[] = [];
  try {
    const cp = await verifyCheckpoint(checkpointText, deps.serviceKeyId);
    if (cp.size !== proof.size) {
      problems.push(`appendix: checkpoint size ${cp.size} != proof size ${proof.size}`);
      return problems;
    }
    const artifactHash = await sha256Hex(utf8(snapshotText));
    const leaf = await leafHash(proof.index, artifactHash);
    if (!(await merkleVerify(leaf, proof.path, proof.index, proof.size, cp.root))) {
      problems.push('appendix: inclusion proof does not verify against the fresh checkpoint');
    }
  } catch (e) {
    problems.push(`appendix: checkpoint rejected: ${(e as Error).message}`);
  }
  return problems;
}

function differs(
  desired: Record<string, { level: Level }>,
  server: Record<string, { level: Level; since?: number }> | null
): boolean {
  const remote = server ?? {};
  const dk = Object.keys(desired).sort();
  const sk = Object.keys(remote).sort();
  if (dk.length !== sk.length || dk.some((k, i) => k !== sk[i])) return true;
  return dk.some((k) => desired[k].level !== remote[k].level);
}

function applySite(
  book: Book,
  origin: string,
  patch: {
    spread: VouchSpread | null;
    override?: Override | null;
    sponsors?: number | null;
    checkpoints: SiteState['checkpoints'];
  }
): Book {
  const site = book.sites[origin];
  const next: SiteState = {
    ...site,
    spread: patch.spread ? { state: patch.spread.state, until: patch.spread.until, reason: patch.spread.reason } : undefined,
    ...(patch.override === undefined ? {} : { override: patch.override ?? undefined }),
    ...(patch.sponsors === undefined ? {} : { sponsors: patch.sponsors ?? undefined }),
    checkpoints: patch.checkpoints,
  };
  return { ...book, sites: { ...book.sites, [origin]: next } };
}

/** Record a verified checkpoint; keep the trail bounded. A duplicate (same
 * size, same root) is a no-op. */
function acceptCheckpoint(site: SiteState, text: string): SiteState['checkpoints'] {
  const parsed = JSON.parse(text) as { size: number; root: string };
  const last = site.checkpoints.at(-1);
  if (last && last.size === parsed.size && last.root === parsed.root) return site.checkpoints;
  return keepCheckpoints([...site.checkpoints, { size: parsed.size, root: parsed.root, text }]);
}

/** WotcherError helper re-export so the bg layer doesn't double-import. */
export { WotcherError };
