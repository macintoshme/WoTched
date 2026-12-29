/**
 * Same-origin page probe (06 #2, 02 step 4). Runs at document_idle in the
 * page's own origin, so both fetches below are SAME-ORIGIN and credentialed
 * — the extension itself needs no host permissions:
 *
 *  1. GET /.well-known/wotcher → report the discovery doc to the worker
 *     (the worker re-validates it; this script trusts nothing it forwards).
 *  2. If the worker says the user already joined this site and needs a
 *     session, POST /wot/grant (the app's guarded handoff route; the
 *     middleware mints the grant only for a verified, allowed login).
 *
 * No DOM injection, no form touching, no telemetry (06 non-features).
 */

const origin = location.origin;

async function main(): Promise<void> {
  let doc: unknown;
  try {
    const res = await fetch('/.well-known/wotcher', { credentials: 'include' });
    if (!res.ok) return; // not a WoTcher site; nothing to do, nothing sent
    doc = await res.json();
  } catch {
    return;
  }

  const found = await chrome.runtime.sendMessage({ t: 'site-found', origin, doc }).catch(() => null);
  if (!found?.ok) return;

  const ready = await chrome.runtime.sendMessage({ t: 'page-ready', origin }).catch(() => null);
  if (!ready?.fetchGrant) return;

  try {
    const g = await fetch('/wot/grant', { method: 'POST', credentials: 'include' });
    if (!g.ok) return; // deny/rejected: normal life without the plugin continues
    const j = (await g.json()) as { grant?: unknown };
    if (typeof j.grant === 'string') {
      await chrome.runtime.sendMessage({ t: 'grant', origin, grant: j.grant }).catch(() => undefined);
    }
  } catch {
    /* handoff route may not exist on this app — fine */
  }
}

void main();
