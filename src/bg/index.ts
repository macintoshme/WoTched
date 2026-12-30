import { Bg } from './app.js';
import { Vault } from '../core/vault.js';
import { chromeKv } from '../core/store.js';
import { idbKv } from '../core/idb.js';

/**
 * MV3 service worker: thin glue only. All logic lives in app.ts (tested);
 * nothing authoritative is kept in memory — the worker can die any moment.
 */

const bg = Bg.open({
  vault: Vault.open(idbKv(), chromeKv('local')),
  local: chromeKv('local'),
  session: chromeKv('session'),
  fetchImpl: (url, init) => fetch(url, init),
  now: () => Math.floor(Date.now() / 1000),
  notify: (id, title, body) => {
    // Firefox (and Chrome 121+) promise this call: a missing API on some
    // platforms throws synchronously; quota/collision failures reject.
    // Neither is ever fatal (06: alarms are visible in the popup anyway).
    try {
      void Promise.resolve(
        chrome.notifications?.create(`wotched-${id}`, { type: 'basic', iconUrl: 'icon.png', title, message: body })
      ).catch(() => undefined);
    } catch {
      /* notification API absent (e.g. Firefox on some platforms) */
    }
  },
  setBadge: (text) => void chrome.action.setBadgeText({ text }).catch(() => undefined),
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  bg.handle(msg).then(
    (r) => sendResponse(r),
    (e) => sendResponse({ ok: false, error: String((e as Error)?.message ?? e) })
  );
  return true; // async response
});

// periodic audit + push (06 #7: alarms fire during ordinary use, by
// construction). Signing still only happens for wizard-joined sites.
chrome.alarms.create('wotched-sync', { periodInMinutes: 15 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'wotched-sync') void bg.syncAll();
});
