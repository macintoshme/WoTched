/**
 * Smoke-lane companion add-on — WoTched itself is untouched. Firefox
 * refuses driver-level navigation into moz-extension:// and gates
 * chrome-scope scripting behind system access that release builds deny, so
 * the popup must be put on screen by an add-on: management.getAll() finds
 * WoTched's baseUri, tabs.create opens its real popup.html as a tab, and
 * the Marionette harness drives that tab from ordinary content scope (the
 * popup runs with its full extension privileges either way).
 *
 * Two contracts with the harness (test/e2e-firefox/smoke.mjs):
 *  - beacon: the background downloads a small file the moment it runs —
 *    proof this machine can execute webextension code at all;
 *  - popup: once WoTched is installed and enabled, its popup opens as a tab.
 */

const WOTCHED_ID = 'wotched@wot.local';

let running = false;
let opened = false;

async function beacon() {
  // a download is the one disk side effect an add-on legitimately has
  await browser.downloads.download({
    url: 'data:text/plain,wotched-smoke-companion-alive',
    filename: 'wotched-smoke-beacon.txt',
    saveAs: false,
  });
}

async function tryOpenPopup() {
  const wot = (await browser.management.getAll()).find((a) => a.id === WOTCHED_ID);
  if (!wot || !wot.enabled || !wot.baseUri) return;
  await browser.tabs.create({ url: `${wot.baseUri}popup.html` });
  opened = true;
}

async function main() {
  if (running || opened) return;
  running = true;
  try {
    await beacon();
  } catch {
    /* beacon failure must not block the popup job */
  }
  for (let i = 0; i < 120 && !opened; i++) {
    try {
      await tryOpenPopup();
    } catch {
      /* WoTched not installed/enabled yet — that is what this poll is for */
    }
    if (!opened) await new Promise((r) => setTimeout(r, 1000));
  }
  running = false;
}

// MV2 event page: the top level runs whenever the page wakes; content.js
// forwards page loads as wake events too, covering builds where install
// events alone leave the page asleep.
main();
browser.runtime.onInstalled.addListener(main);
browser.runtime.onStartup.addListener(main);
browser.runtime.onMessage.addListener((m) => {
  if (m && m.wake) main();
  return false;
});
