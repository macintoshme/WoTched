/**
 * The WoTcher HTTP client (02: the plugin only ever talks to a site's own
 * WoTcher over API A). Thin and boring by design — all trust logic lives
 * in sync.ts, which re-verifies every artifact this returns. `fetchImpl`
 * is the test seam.
 *
 * Surface mirrors the server exactly (packages/server/src/api.ts):
 *  - discovery is public and lives at the SITE origin (`/.well-known/wotcher`);
 *  - session exchange takes {grant, key} where key is OUR wot1 key id;
 *  - rotate/revoke carry the token in the BODY (ip-limited, no bearer);
 *  - PUT snapshot / POST messages bodies are the canonical artifact text
 *    verbatim — the CAS `base_slot` rides inside the artifact (05 rule 4);
 *  - errors arrive as {error:{version, code, message, ...extra}}; a 409
 *    carries current_slot + current_snapshot so sync can re-merge.
 *
 * Deliberately absent: verdict and governance views are API B (service
 * token) — the plugin is not middleware (07); there is no GET-messages.
 */

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export class WotcherError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
    readonly extra: Record<string, unknown> = {}
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

export interface DiscoveryDoc {
  v: number;
  api: string;
  origin: string;
  service_key_id: string;
  service_pubkey: string;
  policy_digest: string | null;
  policy_epoch: number;
  latest_checkpoint: string | null;
  time: number;
}

export interface VouchSpread {
  state: 'active' | 'seasoning' | 'paused';
  until?: number;
  reason?: string;
}

/** Governance override standing against the SESSION SUBJECT (04, D022):
 * the server discloses it to the subject — the client must never be silent. */
export type Override = 'none' | 'denied' | 'restored';

export interface InclusionProof {
  index: number;
  size: number;
  path: { hash: string; side: 'left' | 'right' }[];
}

export interface SnapshotResponse {
  slot: number;
  pointer_key_id: string | null;
  snapshot: string | null; // canonical text; the seal is re-verified client-side
  checkpoint: string; // fresh signed checkpoint
  vouch_spread: VouchSpread;
  override?: Override; // self-disclosure (D022): governance state about ME
  sponsors?: number; // live trust links supporting my access (06 sole-sponsor warning)
  history?: { seq: number; slot: number; signer_key_id: string; artifact: string; ingested_at: number }[];
}

export interface PublishResponse {
  slot: number;
  seq: number;
  inclusion_proof: InclusionProof;
  checkpoint: string;
  vouch_spread: VouchSpread;
  override?: Override;
  sponsors?: number;
}

export interface SessionResponse {
  token: string;
  expires_in: number;
  handle: string;
  invite_code?: string;
  invite_redeemed?: boolean;
}

/**
 * Validate a discovery doc that allegedly came from `siteOrigin`. The
 * content script fetches the file and forwards it (trusting nothing it
 * forwards), and the background re-runs THIS on the other side of the
 * message port — the origin rule lives in exactly one place. A doc naming
 * a different origin is a WoTcher-swap attack (06 #2): refuse it here.
 */
export function validateDiscovery(siteOrigin: string, doc: DiscoveryDoc): DiscoveryDoc {
  if (doc.v !== 1) throw new WotcherError(502, 'discovery-version', `unsupported discovery v=${doc.v}`);
  if (doc.origin !== siteOrigin) {
    throw new WotcherError(502, 'discovery-origin-mismatch', `doc claims origin ${doc.origin} != ${siteOrigin}`);
  }
  if (typeof doc.service_key_id !== 'string' || !/^wot1[a-z0-9]+$/.test(doc.service_key_id)) {
    throw new WotcherError(502, 'discovery-key', 'service_key_id is not a wot1 key id');
  }
  return doc;
}

/**
 * Fetch the discovery doc from the SITE origin, credentialed (06 #2), and
 * sanity-check it. Kept for direct use/tests; the MV3 flow fetches in a
 * content script and re-validates with `validateDiscovery`.
 */
export async function discover(siteOrigin: string, fetchImpl: FetchImpl): Promise<DiscoveryDoc> {
  const res = await fetchImpl(`${siteOrigin}/.well-known/wotcher`, { credentials: 'include' });
  if (!res.ok) throw new WotcherError(res.status, 'discovery-unavailable', `status ${res.status}`);
  const doc = (await res.json()) as DiscoveryDoc;
  return validateDiscovery(siteOrigin, doc);
}

export class WotcherClient {
  constructor(
    readonly origin: string,
    private readonly base: string, // WoTcher origin from the discovery doc
    private readonly fetchImpl: FetchImpl,
    private readonly token?: () => Promise<string | null>
  ) {}

  private async req<T>(path: string, init: RequestInit = {}, auth: 'bearer' | 'none' = 'bearer'): Promise<T> {
    // NOTE: deliberately no `credentials` — API A authenticates by bearer
    // token only. Cookies never ride these cross-origin (extension→site)
    // requests, which is what makes WoTcher's open CORS on /api/v1 safe.
    const headers = new Headers(init.headers);
    if (auth === 'bearer') {
      const t = await this.token?.();
      if (!t) throw new WotcherError(401, 'no-session', 'no WoTcher session token held');
      headers.set('authorization', `Bearer ${t}`);
    }
    if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const res = await this.fetchImpl(`${this.base}${path}`, { ...init, headers });
    const text = await res.text();
    if (!res.ok) {
      let code = 'http-error';
      let message = `status ${res.status}`;
      let extra: Record<string, unknown> = {};
      try {
        const j = JSON.parse(text) as { error?: { code?: string; message?: string } & Record<string, unknown> };
        if (j.error) {
          const { code: c, message: m, ...rest } = j.error;
          code = c ?? code;
          message = m ?? message;
          extra = rest;
        }
      } catch {
        /* non-JSON error body */
      }
      throw new WotcherError(res.status, code, message, extra);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Grant → session exchange (02 step 4). Grants are single-use; the key
   * claim is our identity key id, which the server records as `key_claim`. */
  exchangeSession(grant: string, keyId: string): Promise<SessionResponse> {
    return this.req('/api/v1/session', { method: 'POST', body: JSON.stringify({ grant, key: keyId }) }, 'none');
  }

  rotateSession(token: string): Promise<{ token: string; expires_in: number }> {
    return this.req('/api/v1/session/rotate', { method: 'POST', body: JSON.stringify({ token }) }, 'none');
  }

  revokeSession(token: string): Promise<unknown> {
    return this.req('/api/v1/session/revoke', { method: 'POST', body: JSON.stringify({ token }) }, 'none');
  }

  getSnapshot(opts: { history?: boolean } = {}): Promise<SnapshotResponse> {
    return this.req(`/api/v1/snapshot${opts.history ? '?history=1' : ''}`);
  }

  /** Body is the canonical artifact text verbatim; `base_slot` is inside. */
  putSnapshot(canonicalArtifactText: string): Promise<PublishResponse> {
    return this.req('/api/v1/snapshot', { method: 'PUT', body: canonicalArtifactText });
  }

  /** Reports/revocations travel verbatim too (invites do not exist here:
   * 07 routes them through the Owner CLI + API B). */
  postMessage(canonicalArtifactText: string): Promise<{ seq: number; inclusion_proof: InclusionProof; checkpoint: string; vouch_spread: VouchSpread; override?: Override }> {
    return this.req('/api/v1/messages', { method: 'POST', body: canonicalArtifactText });
  }
}

/** Extracts the 409 re-merge payload (05 rule 4), or null if it isn't a
 * CAS conflict carrying the winner's bytes. */
export function staleConflict(e: unknown): { current_slot: number; current_snapshot: string | null; vouch_spread: VouchSpread | null } | null {
  if (e instanceof WotcherError && e.status === 409 && e.code === 'slot-stale') {
    const cur = e.extra['current_slot'];
    const snap = e.extra['current_snapshot'];
    const v = e.extra['vouch_spread'];
    if (typeof cur === 'number') {
      return {
        current_slot: cur,
        current_snapshot: typeof snap === 'string' ? snap : null,
        vouch_spread: v && typeof v === 'object' && 'state' in v ? (v as VouchSpread) : null,
      };
    }
  }
  return null;
}
