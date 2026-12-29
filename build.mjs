import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';

/** MV3 bundle: three IIFE entries + static assets → dist/ (load unpacked). */

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

await build({
  entryPoints: ['src/bg/index.ts', 'src/content/index.ts', 'src/ui/popup.ts'],
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  platform: 'browser',
  legalComments: 'none',
  outdir: 'dist',
});

// flatten src/<name>/index.js → dist/<name>.js
for (const [from, to] of [
  ['dist/bg/index.js', 'dist/bg.js'],
  ['dist/content/index.js', 'dist/content.js'],
  ['dist/ui/popup.js', 'dist/popup.js'],
]) {
  const { renameSync } = await import('node:fs');
  renameSync(from, to);
}
rmSync('dist/bg', { recursive: true, force: true });
rmSync('dist/content', { recursive: true, force: true });
rmSync('dist/ui', { recursive: true, force: true });

cpSync('src/manifest.json', 'dist/manifest.json');
cpSync('src/ui/popup.html', 'dist/popup.html');
cpSync('src/ui/icon.png', 'dist/icon.png');
console.log('dist/ built — load unpacked in chrome://extensions');
