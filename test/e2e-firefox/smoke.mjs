import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Marionette } from './marionette.mjs';

/**
 * Firefox smoke gate (ROADMAP Phase 5): load the real built add-on into a
 * real Firefox and walk the identity ceremony in the actual popup DOM.
 * This is the Firefox-specific risk surface, exercised for real: WebCrypto
 * Ed25519 (FF 129+), the non-extractable key + IndexedDB vault, the
 * storage-backed book, runtime messaging, and persistence across a full
 * browser restart.
 *
 * Mechanics: modern Firefox blocks driver navigation into moz-extension://
 * and gates chrome-scope scripting behind a system-access flag that
 * release builds honour inconsistently. So a test-only companion add-on
 * (companion/, management+tabs permissions) opens WoTched's own popup.html
 * as a tab, and we drive that tab from ordinary content scope — the popup
 * runs with its real extension privileges either way. The full protocol
 * gate (join, grants, CAS publishes) stays Chromium-only: Chromium proves
 * the wire, Firefox proves the platform fit.
 *
 * Run: npm run e2e:firefox   (needs a firefox binary; SKIPs softly unless
 * FIREFOX_REQUIRED=1, which CI sets so the lane can never silently vanish.)
 */

const log = (s) => console.log(`[ff] ${s}`);
const die = (s) => {
  console.error(`[ff] FAIL: ${s}`);
  process.exit(1);
};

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

const wotchedZip = join(process.cwd(), 'web-ext-artifacts', 'wotched-0.1.0.zip');
// web-ext sanitizes names unpredictably (spaces → _); match the companion zip loosely.
function findCompanionZip() {
  const dir = join(process.cwd(), 'web-ext-artifacts');
  const hit = readdirSyncSafe(dir).find((f) => /wotched.{0,2}smoke.{0,2}companion-.*\.zip$/i.test(f));
  return hit ? join(dir, hit) : '<none found>';
}
const companionZip = findCompanionZip();
for (const z of [wotchedZip, companionZip]) {
  if (!existsSync(z)) die(`${z} missing — run: npm run build:firefox && npm run dist:firefox && npm run dist:smoke-companion`);
}
const bin = findFirefoxBin();
if (!bin) {
  if (process.env.FIREFOX_REQUIRED === '1') die('no usable firefox binary (set FIREFOX_BIN)');
  log('SKIP: no usable firefox binary found; install firefox or set FIREFOX_BIN');
  process.exit(0);
}
log(`binary: ${bin}`);

// Can this machine run webextension code at all? The companion is a
// self-contained add-on: its background downloads a beacon file the moment
// it runs. No beacon ⇒ no add-on code executes here (some sandboxes refuse
// the webextension process type) and nothing downstream can work. Such
// machines may opt out; CI never may (FIREFOX_REQUIRED=1).
const beaconPath = () => join(process.env.HOME ?? '', 'Downloads', 'wotched-smoke-beacon.txt');

async function probeAddonRuntime(m) {
  try {
    await m.installAddon(companionZip);
  } catch (e) {
    return `companion install failed: ${e.message}`;
  }
  // a page load is an event; the companion's content script forwards it to its background
  await m.navigate('https://example.com/').catch(() => undefined);
  const beacon = beaconPath();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(beacon)) return null;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return 'companion background never ran — this machine appears unable to execute webextension processes';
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

/* ----------------------------- harness glue ----------------------------- */

const profile = mkdtempSync(join(tmpdir(), 'wotched-ff-'));
// redirect HOME so the companion's downloads beacon lands somewhere we own
const home = mkdtempSync(join(tmpdir(), 'wotched-ff-home-'));
process.env.HOME = home;

// Profile preferences for both add-on install modes. Unsigned PERMANENT
// installs are honoured on ESR/Dev/Nightly (the CI lane runs ESR), which
// keeps the add-ons alive across the restart the walk asserts on; release
// builds ignore these prefs, installAddon falls back to temporary
// installs, and the keepStorage prefs preserve the vault across the
// uninstall a temporary add-on gets at shutdown.
const PROFILE_PREFS = {
  'xpinstall.signatures.required': false,
  'extensions.autoDisableScopes': 0,
  'extensions.webextensions.keepStorageOnUninstall': true,
  'extensions.webextensions.keepUuidOnUninstall': true,
};

let probed = false;

async function boot(label) {
  const { m, proc, stderr } = await Marionette.launch(bin, profile, { prefs: PROFILE_PREFS });
  log(`${label}: firefox up`);
  await m.startSession();
  log(`${label}: session ok`);
  if (!probed) {
    probed = true;
    const perr = await probeAddonRuntime(m);
    if (perr) {
      if (process.env.FIREFOX_REQUIRED === '1') die(`add-on runtime probe: ${perr}`);
      log(`SKIP: ${perr}`);
      log('this sandbox cannot run webextension code; the lane is CI-only there. Set FIREFOX_RUNTIME_OK=1 to force the walk anyway.');
      if (process.env.FIREFOX_RUNTIME_OK !== '1') {
        m.destroy();
        proc.kill('SIGKILL');
        process.exit(0);
      }
    } else {
      log('add-on runtime probe: companion background executed');
    }
  } else {
    await m.installAddon(companionZip);
  }
  const res = await m.installAddon(wotchedZip);
  log(`${label}: wotched installed (${res.permanent ? 'permanent' : 'temporary'})${res.id ? ` as ${res.id}` : ' — persisted from earlier boot'}`);
  // wake trigger for the lazy event page + the popup, via the companion
  await m.navigate('https://example.com/').catch(() => undefined);
  const deadline = Date.now() + 60_000;
  for (;;) {
    for (const h of await m.windowHandles()) {
      await m.switchToWindow(h);
      const url = await m.currentUrl().catch(() => '');
      if (/^moz-extension:\/\/[^/]+\/popup\.html/.test(url ?? '')) {
        log(`${label}: popup tab up at ${url}`);
        return { m, proc };
      }
    }
    if (Date.now() > deadline) die(`${label}: popup tab never opened (companion dead? stderr: ${stderr().slice(0, 300)})`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function shutdown({ m, proc }, label) {
  await m.deleteSession();
  m.destroy();
  proc.kill('SIGTERM'); // SIGTERM is firefox's clean-shutdown path: profile flushes
  await new Promise((r) => {
    proc.once('exit', r);
    setTimeout(() => proc.kill('SIGKILL'), 15_000).unref();
  });
  log(`${label}: firefox exited`);
}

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
