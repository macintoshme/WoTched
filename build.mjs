import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, renameSync, writeFileSync } from 'node:fs';

/**
 * MV3 bundle: three IIFE entries + static assets → dist/ (load unpacked).
 * `node build.mjs --firefox` writes the Firefox target to dist-firefox/:
 * same code, esbuild's firefox target, and a manifest whose gecko block
 * carries a strict_min_version. The floor is Firefox 129 because that is
 * where WebCrypto gained Ed25519 (03: identity keys are Ed25519), and
 * 121 because that is where MV3 service workers landed.
 */

const firefox = process.argv.includes('--firefox');
const OUT = firefox ? 'dist-firefox' : 'dist';
const ESB_TARGET = firefox ? 'firefox129' : 'chrome120';

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

await build({
  entryPoints: ['src/bg/index.ts', 'src/content/index.ts', 'src/ui/popup.ts'],
  bundle: true,
  format: 'iife',
  target: ESB_TARGET,
  platform: 'browser',
  legalComments: 'none',
  outdir: OUT,
});

// flatten src/<name>/index.js → <out>/<name>.js
for (const [from, to] of [
  [`${OUT}/bg/index.js`, `${OUT}/bg.js`],
  [`${OUT}/content/index.js`, `${OUT}/content.js`],
  [`${OUT}/ui/popup.js`, `${OUT}/popup.js`],
]) {
  renameSync(from, to);
}
rmSync(`${OUT}/bg`, { recursive: true, force: true });
rmSync(`${OUT}/content`, { recursive: true, force: true });
rmSync(`${OUT}/ui`, { recursive: true, force: true });

if (firefox) {
  const manifest = JSON.parse(readFileSync('src/manifest.json', 'utf8'));
  manifest.browser_specific_settings.gecko.strict_min_version = '140.0'; // current ESR floor: Ed25519 WebCrypto (129) + data_collection_permissions (140)
  // Ship ONLY background.scripts: ESR builds refuse to start an MV3
  // extension whose manifest selects the (disabled) service worker, and a
  // service_worker key wins over scripts when both are present. Measured:
  // with both keys the add-on installs, reports enabled — and never boots
  // (no baseUri, no alarms). scripts-only starts everywhere.
  manifest.background = { scripts: ['bg.js'] };
  writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 2) + '\n');
} else {
  cpSync('src/manifest.json', `${OUT}/manifest.json`);
}
cpSync('src/ui/popup.html', `${OUT}/popup.html`);
cpSync('src/ui/icon.png', `${OUT}/icon.png`);
console.log(`${OUT}/ built — ${firefox ? 'lint with web-ext, load temporarily in about:debugging' : 'load unpacked in chrome://extensions'}`);
