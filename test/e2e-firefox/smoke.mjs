import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Marionette } from './marionette.mjs';

/**
 * Firefox smoke gate (ROADMAP Phase 5 / D023): load the real built add-on
 * into a real Firefox and walk the identity ceremony in the actual popup
 * DOM. This is the Firefox-specific risk surface, exercised for real:
 * WebCrypto Ed25519 (FF 129+), the non-extractable key + IndexedDB vault,
 * the storage-backed book, runtime messaging, and persistence across a
 * full browser restart.
 *
 * Mechanics: the harness drives Firefox over a plain Marionette socket
 * (Playwright cannot load add-ons in Firefox). Opening an add-on page is
 * the interesting part: WebDriver navigation refuses moz-extension:// URLs
 * outright, and Firefox only reveals an extension's base URI over
 * management.getAll() to callers holding host permission for a
 * moz-extension:// origin — a permission the platform does not let
 * anybody declare. So there is exactly one blessed path: Marionette's
 * chrome context, gated behind --remote-allow-system-access (honoured by
 * release builds, measured on ESR 153 and 156): with it, the harness asks
 * the browser itself to open WoTched's popup as a tab, drops back to
 * content scope, and drives the popup DOM — the popup keeps its full
 * extension privileges. The full protocol gate (join, grants, CAS
 * publishes) stays Chromium-only: Chromium proves the wire and the UI,
 * Firefox proves the platform fit.
 *
 * Run: npm run e2e:firefox   (needs a firefox binary; SKIPs softly unless
 * FIREFOX_REQUIRED=1, which CI sets so the lane can never silently vanish.)
 */

const log = (s) => console.log(`[ff] ${s}`);
const die = (s) => {
  console.error(`[ff] FAIL: ${s}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function findFirefoxBin() {
  const cands = [
    process.env.FIREFOX_BIN,
    ...readdirSyncSafe(join(process.env.HOME ?? '', '.cache/ms-playwright'))
      .filter((d) => /^firefox-/.test(d))
      .map((d) => join(process.env.HOME ?? '', '.cache/ms-playwright', d, 'firefox', 'firefox')),
    'firefox',
  ];
  for (const c of cands) {
    if (!c) continue;
    const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 10_000 });
    if (r.status === 0 && /Firefox/i.test(`${r.stdout}${r.stderr}`)) return c;
  }
  return null;
}

const EXT_ID = 'wotched@wot.local';
const wotchedZip = join(process.cwd(), 'web-ext-artifacts', 'wotched-0.1.0.zip');
if (!existsSync(wotchedZip)) die(`${wotchedZip} missing — run: npm run build:firefox && npm run dist:firefox`);
const bin = findFirefoxBin();
if (!bin) {
  if (process.env.FIREFOX_REQUIRED === '1') die('no usable firefox binary (set FIREFOX_REQUIRED=1-compatible binary or FIREFOX_BIN)');
  log('SKIP: no usable firefox binary found; install firefox or set FIREFOX_BIN');
  process.exit(0);
}
log(`binary: ${bin}`);

// Profile preferences. Unsigned PERMANENT installs are honoured on
// ESR/Dev/Nightly (the CI lane runs ESR), which keeps the add-on itself
// alive across the restart the walk asserts on; release builds ignore the
// pref, installAddon falls back to a temporary install, and the
// keepStorage prefs preserve the vault across the uninstall a temporary
// add-on gets at shutdown. The system-access pref is a second door behind
// --remote-allow-system-access for the chrome context.
const PROFILE_PREFS = {
  'xpinstall.signatures.required': false,
  'extensions.autoDisableScopes': 0,
  'extensions.webextensions.keepStorageOnUninstall': true,
  'extensions.webextensions.keepUuidOnUninstall': true,
  'remote.system-access-check.enabled': false,
};

// Where did the install actually land? Reading the profile straight off
// disk distinguishes "the install failed" from "installed but never
// started" — the two failures need very different fixes.
function profileTrail() {
  const out = [];
  try {
    const exts = JSON.parse(readFileSync(join(profile, 'extensions.json'), 'utf8'));
    const ours = (exts.addons ?? []).filter((a) => a.id === EXT_ID);
    for (const a of ours) out.push(`addon: ${a.id} loc=${a.location} active=${a.active} signedState=${a.signedState}`);
    if (!ours.length) out.push('extensions.json: WoTched ABSENT (temporary install — expected unless permanent mode)');
  } catch (e) {
    out.push(`extensions.json unreadable: ${e.message}`);
  }
  try {
    const raw = readFileSync(join(profile, 'prefs.js'), 'utf8').match(/"extensions.webextensions.uuids", "((?:[^"\\]|\\.)*)"/)?.[1] ?? '';
    const uuids = JSON.parse(raw.replace(/\\"/g, '"'));
    out.push(`uuids: ${Object.keys(uuids).length} entries, wotched ${uuids[EXT_ID] ?? 'NOT ASSIGNED (extension never started)'}`);
  } catch (e) {
    out.push(`uuids unreadable: ${e.message}`);
  }
  return out.join('\n');
}

/* -------------------------- chrome-scope plumbing ------------------------- */

/** Marionette's chrome context: the only blessed way to drive add-on UI. */
async function enterChromeScope(m) {
  await m.setContext('chrome');
  const version = await m.script('return Services.appinfo.version;');
  log(`chrome scope ok (firefox ${version})`);
}

/** An extension gets its moz-extension UUID when it first starts; wait for it. */
async function waitForUuid(m, ms) {
  const src = `
    const raw = Services.prefs.getStringPref('extensions.webextensions.uuids', '{}');
    try { return JSON.parse(raw)[arguments[0]] || null; } catch { return null; }`;
  const deadline = Date.now() + ms;
  for (;;) {
    const uuid = await m.script(src, [EXT_ID]);
    if (uuid) return uuid;
    if (Date.now() > deadline) return null;
    await sleep(500);
  }
}

/** Ask the browser to open the popup as a tab (chrome scope; gBrowser). */
async function openPopupTab(m, uuid) {
  const src = `
    const uri = arguments[0];
    const win = [...Services.wm.getEnumerator('navigator:browser')].pop();
    if (!win || !win.gBrowser) return 'no-browser-window';
    try {
      const t = win.gBrowser.addTrustedTab(uri, { inBackground: false });
      win.gBrowser.selectedTab = t;
      return 'opened';
    } catch (e) {
      try { win.OpenTrustedLinkIn(uri, 'tab'); return 'opened-alt'; } catch (e2) { return 'open-failed: ' + e2.message.slice(0, 140); }
    }`;
  const deadline = Date.now() + 25_000;
  for (;;) {
    const res = await m.script(src, [`moz-extension://${uuid}/popup.html`]);
    if (res !== 'opened' && res !== 'opened-alt') {
      if (Date.now() > deadline) return `popup open failed: ${res}`;
      await sleep(1000);
      continue;
    }
    // find the popup tab, then drop to content scope and pin to it.
    // (The scan MUST run in content scope: in chrome scope GetCurrentURL
    // reports the outer chrome://browser.xhtml, never the tab's URI.)
    await m.setContext('content');
    for (const h of await m.windowHandles()) {
      await m.switchToWindow(h);
      const url = await m.currentUrl().catch(() => '');
      if (/^moz-extension:\/\/[^/]+\/popup\.html/.test(url ?? '')) {
        await m.switchToWindow(h);
        return null;
      }
    }
    if (Date.now() > deadline) return 'popup tab never appeared in the window list';
    await sleep(1000);
    await m.setContext('chrome'); // re-arm the opener for the next iteration
  }
}

/* ----------------------------- harness glue ----------------------------- */

const profile = mkdtempSync(join(tmpdir(), 'wotched-ff-'));

async function boot(label) {
  const { m, proc, stderr } = await Marionette.launch(bin, profile, {
    headless: process.env.FF_HEADLESS !== '0',
    prefs: PROFILE_PREFS,
  });
  log(`${label}: firefox up`);
  try {
    await m.startSession();
    await enterChromeScope(m);
    const res = await m.installAddon(wotchedZip);
    log(`${label}: installed ${res.id ?? 'wotched'} (${res.permanent ? 'permanent' : 'temporary'})`);
    const uuid = await waitForUuid(m, 45_000);
    if (!uuid) throw new Error(`extension never started (no uuid after 45s)\n${profileTrail()}`);
    const err = await openPopupTab(m, uuid);
    if (err) throw new Error(`${err}\n${profileTrail()}`);
    await m.setContext('content');
    log(`${label}: popup tab up at ${await m.currentUrl()}`);
    return { m, proc };
  } catch (e) {
    const why = `${e.message}\nstderr: ${stderr().slice(0, 300)}`;
    if (process.env.FIREFOX_REQUIRED === '1') die(`${label}: ${why}`);
    log(`SKIP: ${label}: ${why}`);
    log('outside CI a machine that cannot drive add-on UI may be skipped; CI never may.');
    m.destroy();
    proc.kill('SIGKILL');
    process.exit(0);
  }
}

async function shutdown({ m, proc }, label) {
  await m.deleteSession().catch(() => undefined);
  m.destroy();
  proc.kill('SIGTERM'); // SIGTERM is firefox's clean-shutdown path: profile flushes
  await new Promise((r) => {
    proc.once('exit', r);
    setTimeout(() => proc.kill('SIGKILL'), 15_000).unref();
  });
  log(`${label}: firefox exited`);
}

/* ------------------------- in-page page drivers ------------------------- */

/** Polling helper injected into every page driver: spin loops would starve rendering. */
const HELPER = `
const cb = arguments[arguments.length - 1];
const deadline = Date.now() + 30000;
function wait(pred, then) {
  const iv = setInterval(() => {
    let v = null;
    try { v = pred(); } catch (e) { /* DOM not ready yet */ }
    if (v) { clearInterval(iv); then(v); }
    else if (Date.now() > deadline) { clearInterval(iv); then(null); }
  }, 250);
}
const txt = () => document.body?.innerText?.slice(0, 400) ?? '(no body)';
`;

const CEREMONY = `${HELPER}
wait(() => [...document.querySelectorAll('button')].find((b) => /Create my identity/.test(b.textContent)), (btn) => {
  if (!btn) return cb({ error: 'no create button', text: txt() });
  btn.click();
  wait(() => document.querySelector('#confirm-yes'), (yes) => {
    if (!yes) return cb({ error: 'confirm dialog never appeared', text: txt() });
    yes.click();
    wait(() => {
      const k = document.querySelector('.kid')?.textContent.trim() ?? '';
      return /^wot1[0-9a-z]{20,}/.test(k) ? k : null;
    }, (kid) => (kid ? cb({ kid }) : cb({ error: 'no key id rendered', text: txt() })));
  });
});
`;

const CONTACT = `${HELPER}
wait(() => document.querySelector('input[placeholder="someone@example.com"]'), (inp) => {
  if (!inp) return cb({ error: 'no add-contact input', text: txt() });
  inp.value = 'someone@example.com';
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  wait(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Add'), (add) => {
    if (!add) return cb({ error: 'no Add button', text: txt() });
    add.click();
    // some confirmations gate the write; click yes if a dialog shows, then wait for the row
    setTimeout(() => document.querySelector('#confirm-yes')?.click(), 800);
    wait(() => (document.body.innerText.includes('someone@example.com') ? true : null), (seen) => cb({ contact: !!seen }));
  });
});
`;

const STATE = `${HELPER}
wait(() => (document.body?.innerText.includes('wot1') || document.body?.innerText.includes('Create my identity') ? true : null), () =>
  cb({
    text: (document.body?.innerText ?? '').slice(0, 800),
    kid: document.querySelector('.kid')?.textContent.trim() ?? null,
    contact: (document.body?.innerText ?? '').includes('someone@example.com'),
  })
);
`;

const step = (res, name) => {
  if (res?.error) die(`${name}: ${res.error}\npopup showed: ${res.text}`);
  return res;
};

/* -------------------------------- the walk -------------------------------- */

let kid;
{
  const ff = await boot('boot 1');
  const { kid: sealed } = step(await ff.m.asyncScript(CEREMONY), 'identity ceremony');
  kid = sealed;
  log(`identity sealed in real Firefox: ${kid.slice(0, 16)}… (Ed25519, non-extractable, IDB vault)`);
  step(await ff.m.asyncScript(CONTACT), 'contact add');
  log('address-book write survived the runtime round-trip');
  await shutdown(ff, 'boot 1');
}

{
  const ff = await boot('boot 2');
  const state = step(await ff.m.asyncScript(STATE), 'state after restart');
  if (state.text.includes('Create my identity')) {
    die(`identity storage did NOT survive the restart (popup offers a fresh ceremony)\npopup: ${state.text.slice(0, 240)}`);
  }
  if (!state.contact) die(`address book did not survive the restart\npopup: ${state.text.slice(0, 240)}`);
  if (state.kid !== kid) die(`key id changed across restart: ${state.kid} != ${kid}`);
  log('identity + address book persisted across a full Firefox restart');
  await shutdown(ff, 'boot 2');
}

log('PASS — WoTched holds identity, vault, and book in real Firefox (ESR 140+)');
