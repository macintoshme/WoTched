import { canonicalBytes, canonicalize, jwsSign, normalizeHandle, type Report } from '../lib/index.js';
import type { Vault } from './vault.js';
import type { WotcherClient } from './wotclient.js';

/**
 * User-initiated signed publications beyond ordinary sync (06 #6/#9):
 * each of these is reached ONLY through an explicit confirmation dialog
 * that shows exactly what will be signed and where it goes. Reports are
 * labeled as signed and attributed — anonymous denunciation is the attack
 * this system blocks (04).
 */

export interface ReportInput {
  subject: string; // handle of the accused
  reason: string;
  evidence?: string[]; // sha256 hex digests of encrypted blobs (hash-referenced, 06 #9)
  links?: string[]; // never fetched by the server (04)
}

export async function signReport(
  vault: Pick<Vault, 'withSigningKey'>,
  origin: string,
  input: ReportInput,
  publishedAt: number
): Promise<{ text: string; report: Report }> {
  const sub = normalizeHandle(input.subject);
  if (!sub) throw new Error('report subject is not a valid normalized handle');
  const def: Omit<Report, 'sig'> = {
    v: 1,
    type: 'message',
    kind: 'report',
    site: origin,
    published_at: publishedAt,
    sub,
    reason: input.reason.trim(),
    ...(input.evidence?.length ? { evidence: input.evidence } : {}),
    ...(input.links?.length ? { links: input.links } : {}),
  };
  if (!def.reason) throw new Error('report reason must not be empty');
  const { text, sig } = await vault.withSigningKey(async (priv, meta) => {
    const sig = await jwsSign(canonicalBytes(def), meta.keyId, priv);
    return { text: canonicalize({ ...def, sig }) as string, sig };
  });
  return { text, report: { ...def, sig } };
}

/** File the report at its site (04: visible to Mods/Owner/accused only —
 * server-side distribution is the WoTcher's business, not ours). */
export async function sendReport(
  vault: Pick<Vault, 'withSigningKey'>,
  client: WotcherClient,
  origin: string,
  input: ReportInput,
  publishedAt: number
): Promise<{ seq: number }> {
  const { text } = await signReport(vault, origin, input, publishedAt);
  const res = await client.postMessage(text);
  return { seq: res.seq };
}

/**
 * A revocation (03/05): published when the user's key is compromised —
 * the UI surfaces this control ONLY in the key-compromise case (06 #8).
 * After publishing, generate a fresh identity and rebind by publishing a
 * snapshot with the new key at next login (pointer follows the signer).
 */
export async function signRevocation(
  vault: Pick<Vault, 'withSigningKey'>,
  origin: string,
  targetKeyId: string,
  reason: string,
  publishedAt: number,
  note?: string
): Promise<{ text: string }> {
  const def = {
    v: 1 as const,
    type: 'message' as const,
    kind: 'revocation' as const,
    site: origin,
    published_at: publishedAt,
    target: targetKeyId,
    reason: reason.trim() || 'key compromised',
    ...(note ? { note } : {}),
  };
  return vault.withSigningKey(async (priv, meta) => {
    const sig = await jwsSign(canonicalBytes(def), meta.keyId, priv);
    return { text: canonicalize({ ...def, sig }) as string };
  });
}
