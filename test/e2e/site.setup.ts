import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Boots the fixture site for the e2e lane: the WoTcher repo's e2e-site
 * (demo app + wotGuard + real WoTcher service behind one self-signed HTTPS
 * origin). The two repos are siblings; CI checks them out as such, and
 * WOTCHER_DIR overrides for any other layout.
 *
 * The fixture hostname is resolved by Chrome (--host-resolver-rules) and
 * by the fixture's own guard fetch — no /etc/hosts changes anywhere.
 */

export const ORIGIN = process.env.E2E_ORIGIN ?? 'https://wot.test:8443';

export default async function setup(): Promise<() => void> {
  const wotcher = resolve(process.env.WOTCHER_DIR ?? '../WoTcher');
  if (!existsSync(join(wotcher, 'package.json'))) {
    throw new Error(`WoTcher repo not found at ${wotcher} — clone it beside WoTched or set WOTCHER_DIR`);
  }
  execFileSync('npm', ['run', 'build'], { cwd: wotcher, stdio: 'inherit' }); // root script: topological order

  const state = mkdtempSync(join(tmpdir(), 'wotched-e2e-'));
  const info = join(state, 'info.json');
  const child: ChildProcess = spawn(
    process.execPath,
    [join(wotcher, 'packages/example/dist/e2e-site.js'), '--origin', ORIGIN, '--state', state, '--out', info],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const kill = () => {
    if (!child.killed) child.kill();
  };

  try {
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error('fixture site never became READY within 20s')), 20_000);
      child.stdout!.on('data', (d) => {
        if (String(d).includes('READY')) {
          clearTimeout(t);
          res();
        }
      });
      child.on('exit', (c) => {
        clearTimeout(t);
        rej(new Error(`fixture site exited early (code ${c})`));
      });
    });
  } catch (e) {
    kill();
    throw e;
  }

  process.env.WOTCHED_E2E_INFO = info;
  // Node-side assertions (verdict API) keep TLS verification ON and trust
  // exactly the fixture's self-signed cert. NODE_EXTRA_CA_CERTS is read at
  // process start, and workers are spawned fresh after globalSetup.
  process.env.NODE_EXTRA_CA_CERTS = join(state, 'tls.crt');
  return kill;
}
