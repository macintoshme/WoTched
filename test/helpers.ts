import {
  canonicalBytes,
  canonicalize,
  generateIdentity,
  generateLocalAesKey,
  isKeyId,
  jwsSign,
  leafHash,
  merkleProof,
  merkleRoot,
  sha256Hex,
  unwrapIdentityPrivateKey,
  utf8,
  verifySnapshot,
  type Snapshot,
} from '../src/lib/index.js';
import { MemoryKv } from '../src/core/store.js';
import { Vault } from '../src/core/vault.js';
import { WotcherClient, type FetchImpl, type VouchSpread } from '../src/core/wotclient.js';
import { emptyBook, joinSite, type Book } from '../src/core/book.js';

/**
 * In-memory WoTcher for tests: implements the API A surface the plugin
 * uses (session exchange, snapshot pull/push with CAS, journal, signed
 * checkpoints) ON TOP OF THE CLIENT'S OWN vendored lib — so the sync
 * engine and this mock cross-verify each other through the seals, exactly
 * as the real service would (the real WoTcher remains the normative
 * server; the conformance vectors pin both stacks to the same protocol).
 */

export const ORIGIN = 'https://wot.example.net';
export const HANDLE = 'someone@example.com';
export const GRANT = 'bW9jay1ncmFudA.c2ln'; // grant-shaped string; the mock accepts this exact value

interface Voice {
  slot: number;
  signerKeyId: string;
  text: string;
}

export class MockWoTcher {
  serviceKeyId = '';
  private priv!: CryptoKey;
  journal: string[] = [];
  voice: Voice | null = null;
  vouchSpread: VouchSpread = { state: 'active' };
  /** self-disclosure levers (D022): served on GET + PUT like the real server */
  override: 'none' | 'denied' | 'restored' = 'none';
  sponsors = 0;
  token = 'test-session-token';
  now = 1_767_000_000;
  /** snapshot text to journal right before the NEXT PUT's CAS check —
   * simulates the other offline laptop landing first (409 path) */
  conflictWith: string | null = null;
  /** mutate checkpoints on the way out (fork/rollback simulation): when
   * set, sign THIS (size, root) instead of the real journal state — models
   * an honest-but-curious service forking its own tree */
  fakeCheckpoint: { size: number; root: string } | null = null;

  static async create(): Promise<MockWoTcher> {
    const m = new MockWoTcher();
    const aes = await generateLocalAesKey();
    const id = await generateIdentity(aes);
    m.serviceKeyId = id.keyId;
    m.priv = await unwrapIdentityPrivateKey(id, aes);
    return m;
  }

  async checkpoint(): Promise<string> {
    const real = { size: this.journal.length, root: await merkleRoot(await this.leaves()) };
    const { size, root } = this.fakeCheckpoint ?? real;
    const def = {
      v: 1 as const,
      typ: 'checkpoint' as const,
      iss: this.serviceKeyId,
      size,
      root,
      time: this.now,
    };
    const sig = await jwsSign(canonicalBytes(def), this.serviceKeyId, this.priv);
    return canonicalize({ ...def, sig }) as string;
  }

  private async leaves(): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < this.journal.length; i++) {
      out.push(await leafHash(i + 1, await sha256Hex(utf8(this.journal[i]))));
    }
    return out;
  }

  /** journal + point at `text` without CAS (test injection: other devices,
   * takeover scenarios). Still seal-verified: the mock never stores junk. */
  async inject(text: string): Promise<number> {
    const { signer } = await verifySnapshot(text, { now: this.now, origin: ORIGIN });
    this.journal.push(text); // verified input is canonical by construction
    this.voice = { slot: (this.voice?.slot ?? 0) + 1, signerKeyId: signer.kid, text };
    return this.voice.slot;
  }

  readonly fetch: FetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
      json({ error: { version: '1', code, message, ...extra } }, status);
    const bearer = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    const authed = () => bearer === this.token;

    if (u.pathname === '/api/v1/session' && method === 'POST') {
      const body = JSON.parse(String(init.body)) as { grant?: string; key?: string };
      if (body.grant !== GRANT || !body.key || !isKeyId(body.key)) return err(401, 'bad-grant', 'grant rejected');
      return json({ token: this.token, expires_in: 3600, handle: HANDLE });
    }

    if (u.pathname === '/api/v1/snapshot' && method === 'GET') {
      if (!authed()) return err(401, 'unauthorized', 'valid session token required');
      return json({
        slot: this.voice?.slot ?? 0,
        pointer_key_id: this.voice?.signerKeyId ?? null,
        snapshot: this.voice?.text ?? null,
        checkpoint: await this.checkpoint(),
        vouch_spread: this.vouchSpread,
        override: this.override,
        sponsors: this.sponsors,
      });
    }

    if (u.pathname === '/api/v1/snapshot' && method === 'PUT') {
      if (!authed()) return err(401, 'unauthorized', 'valid session token required');
      if (this.conflictWith) {
        const winner = this.conflictWith;
        this.conflictWith = null;
        await this.inject(winner); // the other laptop lands first
      }
      let verified;
      try {
        verified = await verifySnapshot(String(init.body), { now: this.now, origin: ORIGIN });
      } catch (e) {
        const code = (e as { code?: string }).code ?? 'schema';
        return err(400, code, (e as Error).message);
      }
      const current = this.voice?.slot ?? 0;
      const base = (verified.artifact as Snapshot).base_slot;
      if (base < current) {
        return err(409, 'slot-stale', 'base_slot is behind the current slot', {
          current_slot: current,
          current_snapshot: this.voice?.text ?? null,
          vouch_spread: this.vouchSpread,
        });
      }
      if (base > current) return err(400, 'slot-future', `base_slot ${base} is ahead of slot ${current}`);
      const slot = current + 1;
      const text = String(init.body);
      this.journal.push(text);
      this.voice = { slot, signerKeyId: verified.signer.kid, text };
      const leaves = await this.leaves();
      return json({
        slot,
        seq: this.journal.length,
        inclusion_proof: { index: this.journal.length, size: leaves.length, path: await merkleProof(leaves, this.journal.length) },
        checkpoint: await this.checkpoint(),
        vouch_spread: this.vouchSpread,
        override: this.override,
        sponsors: this.sponsors,
      });
    }

    return err(404, 'not-found', `no route ${method} ${u.pathname}`);
  };
}

// ---------------------------------------------------------------------------
// harness: vault + stores + logged-in client + a joined book
// ---------------------------------------------------------------------------

export interface Harness {
  mock: MockWoTcher;
  vault: Vault;
  keyId: string;
  client: WotcherClient;
  session: MemoryKv;
  token: string;
  /** a book with `origin` joined; no shares yet */
  book0: Book;
  now: () => number;
  secondIdentity: () => Promise<{ keyId: string; signSnapshot: (base: number, entries: Record<string, { level: string; since?: number }>) => Promise<string> }>;
}

export async function harness(): Promise<Harness> {
  const mock = await MockWoTcher.create();
  const keyStore = new MemoryKv();
  const local = new MemoryKv();
  const session = new MemoryKv();
  const vault = Vault.open(keyStore, local);
  const keyId = await vault.init();
  const now = () => mock.now;

  const client = new WotcherClient(ORIGIN, ORIGIN, mock.fetch, async () => (await session.get<string>('token')) ?? null);
  const res = await client.exchangeSession(GRANT, keyId);
  await session.set('token', res.token);

  return {
    mock,
    vault,
    keyId,
    client,
    session,
    token: res.token,
    book0: joinSite(emptyBook(), ORIGIN),
    now,
    secondIdentity: async () => {
      const aes = await generateLocalAesKey();
      const id = await generateIdentity(aes);
      const priv = await unwrapIdentityPrivateKey(id, aes);
      return {
        keyId: id.keyId,
        signSnapshot: async (base, entries) => {
          const def = { v: 1, type: 'snapshot', site: ORIGIN, base_slot: base, published_at: mock.now, entries };
          const sig = await jwsSign(canonicalBytes(def), id.keyId, priv);
          return canonicalize({ ...def, sig }) as string;
        },
      };
    },
  };
}
