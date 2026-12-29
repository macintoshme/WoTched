import { z } from 'zod';
import { canonicalBytes } from './jws.js';
import { jwsVerify } from './jws.js';
import { strictParse } from './strict-json.js';
import { VerifyError } from './errors.js';

/**
 * Checkpoint (05): the service key signs (root, size, time) over the
 * journal. WoTched collects these during ordinary sync and keeps them;
 * retro-edits change the root, so any client holding an old checkpoint
 * catches tampering — CT's trick, per-site. Same detached-JWS envelope as
 * client artifacts (07: one verifier codebase), so verification here is
 * seal verification of a service-signed statement: the client checks the
 * seal against the discovery-doc service key before believing a word.
 */
const checkpointShape = {
  v: z.literal(1),
  typ: z.literal('checkpoint'),
  iss: z.string().min(8), // service key id
  size: z.number().int().nonnegative(),
  root: z.string().regex(/^[0-9a-f]{64}$/),
  time: z.number().int().nonnegative(),
};

const checkpointSchema = z.object({ ...checkpointShape, sig: z.string().min(20) }).strict();
const checkpointNoSigSchema = z.object(checkpointShape).strict();

export type Checkpoint = z.infer<typeof checkpointNoSigSchema>;

/** Throws VerifyError on any problem; returns the verified checkpoint. */
export async function verifyCheckpoint(raw: string, expectedIss?: string): Promise<Checkpoint> {
  let parsed: unknown;
  try {
    parsed = strictParse(raw);
  } catch (e) {
    throw new VerifyError('parse', (e as Error).message);
  }
  const obj = parsed as Record<string, unknown>;
  const sig = obj['sig'];
  if (typeof sig !== 'string') throw new VerifyError('schema', 'checkpoint missing sig');
  checkpointSchema.parse(obj); // whole envelope strict: no extra fields anywhere
  const { sig: _sig, ...rest } = obj;
  const def = checkpointNoSigSchema.safeParse(rest);
  if (!def.success) throw new VerifyError('schema', JSON.stringify(def.error.issues));
  await jwsVerify(sig, canonicalBytes(rest));
  if (expectedIss && def.data.iss !== expectedIss) {
    throw new VerifyError('jws', `checkpoint iss ${def.data.iss} != expected ${expectedIss}`);
  }
  return def.data;
}
