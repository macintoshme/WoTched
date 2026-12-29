import { expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Shared plumbing for the Phase-3 gate lane. */

export const ORIGIN = process.env.E2E_ORIGIN ?? 'https://wot.test:8443';
const DIST = resolve('dist'); // built extension; `npm run build` before `npm run e2e`

export interface SiteInfo {
  origin: string;
  service_token: string;
  owner_key_id: string;
  state_dir: string;
}

export function siteInfo(): SiteInfo {
  return JSON.parse(readFileSync(process.env.WOTCHED_E2E_INFO!, 'utf8')) as SiteInfo;
}

/**
 * A "machine": persistent context with the unpacked extension.
 * channel:'chromium' = full Chromium in new-headless (the headless shell
 * cannot load extensions). host-resolver-rules gives wot.test → loopback
 * inside the browser so the wire sees the bare https origin the schema
 * demands, without touching /etc/hosts.
 */
export async function launchMachine(userDataDir: string): Promise<BrowserContext> {
  return chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    ignoreHTTPSErrors: true,
    args: [
      `--disable-extensions-except=${DIST}`,
      `--load-extension=${DIST}`,
      '--host-resolver-rules=MAP wot.test 127.0.0.1, MAP wot2.test 127.0.0.1',
      // ignoreHTTPSErrors only covers page targets; the service worker is
      // its own target and would still reject the fixture's self-signed
      // cert. The flag makes the whole browser process not care.
      '--ignore-certificate-errors',
    ],
  });
}

/**
 * Chrome derives an unpacked extension's ID from an SHA-256 of its
 * absolute path (first 16 bytes, nibble→letter a–p). Deriving it beats
 * waiting for the service worker to boot: a fresh profile may not start
 * the worker until something talks to it — and the popup is exactly that
 * something (waiting on the worker first would deadlock).
 */
export function extensionIdFor(extDir: string = DIST): string {
  const hex = createHash('sha256').update(extDir).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

/** The popup, pinned to a site via ?origin= (see popup.ts refresh()). */
export async function openPopup(ctx: BrowserContext, origin: string = ORIGIN): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${extensionIdFor()}/popup.html?origin=${encodeURIComponent(origin)}`);
  await page.waitForFunction(() => (document.querySelector('#root')?.childElementCount ?? 0) > 0);
  return page;
}

export async function confirmYes(p: Page): Promise<void> {
  await p.locator('#confirm-yes').click();
}

export async function createIdentity(p: Page): Promise<string> {
  await p.getByRole('button', { name: 'Create my identity' }).click();
  await confirmYes(p);
  await expect(p.locator('.kid')).toContainText('wot1');
  return (await p.locator('.kid').innerText()).trim();
}

export async function addContact(p: Page, handle: string): Promise<void> {
  // the address-book add row is the one with the someone@ placeholder —
  // the popup legitimately holds several email inputs now (vote, report)
  await p.locator('input[placeholder="someone@example.com"]').fill(handle);
  await p.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(p.locator('body')).toContainText(handle);
}

/** Log in at the site INSIDE the browser (fake IdP; real same-origin cookie). */
export async function loginAt(sitePage: Page, email: string): Promise<void> {
  await sitePage.goto(`${ORIGIN}/`);
  await sitePage.evaluate(async (e) => {
    const r = await fetch('/login', { method: 'POST', body: new URLSearchParams({ email: e }) });
    if (!r.ok) throw new Error(`login failed: ${r.status}`);
  }, email);
}

/**
 * The popup only re-renders on interaction, and everything it must show
 * (e.g. `slot 1` after a background grant exchange + publish) is async —
 * so poll by reloading it and reading the rendered text.
 */
export async function waitForPopupText(p: Page, re: RegExp, timeout = 60_000): Promise<void> {
  await expect
    .poll(
      async () => {
        await p.reload();
        return p.locator('body').innerText();
      },
      { timeout, message: `popup never showed ${re}` }
    )
    .toMatch(re);
}

/** The site's consent ledger checkbox for a shared entry ("x → trusted"). */
export function ledgerCheckbox(p: Page, rowText: string) {
  return p.locator('tr').filter({ hasText: rowText }).locator('input[type="checkbox"]').first();
}

/**
 * Server-side truth, asserted over the API B surface (service token) — the
 * gate is a server decision, so the test checks the verdict, not pixels.
 * Node can't resolve the fixture hostname (that lives in Chrome's
 * resolver), so this speaks to loopback while naming the real origin. TLS
 * VERIFICATION STAYS ON: the worker process trusts exactly the fixture's
 * cert via NODE_EXTRA_CA_CERTS (site.setup exports it).
 */
export async function verdict(handle: string): Promise<{ allow: boolean; level: string | null }> {
  const url = new URL(ORIGIN);
  url.hostname = '127.0.0.1';
  const res = await fetch(`${url.origin}/api/v1/verdict`, {
    method: 'POST',
    headers: { authorization: `Bearer ${siteInfo().service_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ handle, origin: ORIGIN }),
  });
  if (!res.ok) throw new Error(`verdict ${res.status}: ${await res.text()}`);
  return (await res.json()) as { allow: boolean; level: string | null };
}

export async function pollVerdict(handle: string, want: boolean, timeout = 45_000): Promise<void> {
  await expect
    .poll(() => verdict(handle).then((v) => v.allow), { timeout, message: `verdict for ${handle} never became ${want}` })
    .toBe(want);
}
