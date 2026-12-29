import { concatBytes } from './bytes.js';
import { sha256Hex } from './keys.js';

/**
 * RFC 6962-style Merkle audit over the WoTcher journal (05: CT's trick,
 * per-site). leaf = H(0x00 || seq_be64 || artifact_hash), inner =
 * H(0x01 || L || R), last leaf duplicated on odd counts — byte-identical
 * tree to the server's. The (seq, hash) pair commitment means moving an
 * artifact to a different position changes the root even if its bytes are
 * identical. Async digests: WebCrypto SHA-256.
 *
 * The client only needs the VERIFY path (inclusion proofs come from the
 * service with each sync); root-building exists for tests/audits.
 */
export interface ProofNode {
  hash: string; // hex
  side: 'left' | 'right';
}

const LEAF = 0x00;
const INNER = 0x01;

function seqBytes(seq: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(seq));
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/.test(hex) || hex.length % 2 !== 0) throw new Error('bad hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function leafHash(seq: number, artifactHashHex: string): Promise<string> {
  return sha256Hex(concatBytes(new Uint8Array([LEAF]), seqBytes(seq), hexToBytes(artifactHashHex)));
}

async function innerHash(leftHex: string, rightHex: string): Promise<string> {
  return sha256Hex(concatBytes(new Uint8Array([INNER]), hexToBytes(leftHex), hexToBytes(rightHex)));
}

/** Deterministic root over leaf hashes for seqs 1..size. Empty tree = H(0x00). */
export async function merkleRoot(leafHashes: string[]): Promise<string> {
  if (leafHashes.length === 0) return sha256Hex(new Uint8Array([LEAF]));
  let level = [...leafHashes];
  while (level.length > 1) {
    if (level.length % 2 === 1) level.push(level[level.length - 1]);
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(await innerHash(level[i], level[i + 1]));
    level = next;
  }
  return level[0];
}

/** Inclusion proof for 1-based `index` (tests and the local audit replay). */
export async function merkleProof(leafHashes: string[], index: number): Promise<ProofNode[]> {
  if (index < 1 || index > leafHashes.length) throw new RangeError('index outside tree');
  const proof: ProofNode[] = [];
  let level = [...leafHashes];
  let i = index - 1;
  while (level.length > 1) {
    if (level.length % 2 === 1) level.push(level[level.length - 1]);
    const sibling = i % 2 === 0 ? i + 1 : i - 1;
    proof.push({ hash: level[sibling], side: sibling < i ? 'left' : 'right' });
    const next: string[] = [];
    for (let j = 0; j < level.length; j += 2) next.push(await innerHash(level[j], level[j + 1]));
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}

/**
 * Independent verification path (clients / audits use this). The side
 * sequence must encode the index's bits and the proof depth must match
 * (index, size), so a proof cannot be re-pointed at another position.
 */
export async function merkleVerify(
  leaf: string,
  proof: ProofNode[],
  index: number,
  size: number,
  root: string
): Promise<boolean> {
  if (index < 1 || index > size) return false;
  let s = size;
  let depth = 0;
  while (s > 1) {
    s = Math.ceil(s / 2);
    depth++;
  }
  if (proof.length !== depth) return false;
  let current = leaf;
  let i = index - 1;
  for (let k = 0; k < depth; k++) {
    const node = proof[k];
    const bit = i & 1; // 0 → sibling on the right (also covers the duplicated last leaf)
    if ((node.side === 'right') !== (bit === 0)) return false;
    current = bit === 0 ? await innerHash(current, node.hash) : await innerHash(node.hash, current);
    i >>= 1;
  }
  return current === root;
}
