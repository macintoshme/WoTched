import { expect, test } from '@playwright/test';
import {
  ORIGIN,
  addContact,
  confirmYes,
  createIdentity,
  launchMachine,
  ledgerCheckbox,
  loginAt,
  openPopup,
  pollVerdict,
  waitForPopupText,
} from './helpers.js';

/**
 * The Phase-3 gate (ROADMAP), walked end to end with a real Chromium
 * loading the real unpacked MV3 build against a real WoTcher over HTTPS:
 *
 *   A (Trusted) adds + vouches B  →  B gets access at the site
 *   A removes B                   →  B locked out within one verdict TTL
 *   backup → second machine       →  identity kept, publishing continues
 *                                     from the current slot (05 CAS)
 *
 * Assertions run where the truth lives: the server's verdict endpoint for
 * access, the popup's rendered state for the client, and the browser's own
 * cookie session for the app. Vouch seasoning is off in this fixture —
 * see the e2e-site header for why.
 */

test('gate: a vouch admits, an unshare locks out within one TTL', async ({}, testInfo) => {
  const alice = await launchMachine(testInfo.outputPath('alice'));
  const bob = await launchMachine(testInfo.outputPath('bob'));
  try {
    // 0. Before anyone vouches: bob logs in fine and is still DENIED (the
    //    site decides server-side; the extension is nowhere in this path).
    const bobSite = await bob.newPage();
    await loginAt(bobSite, 'bob@example.test');
    const denied = await bobSite.goto(`${ORIGIN}/private`);
    expect(denied?.status()).toBe(403);

    // 1. Alice: key ceremony on her real machine (03).
    const alicePop = await openPopup(alice);
    const aliceKey = await createIdentity(alicePop);
    expect(aliceKey).toMatch(/^wot1[a-z0-9]+$/);

    // 2. She logs in at the site — but the plugin has NOT joined, so the
    //    login probe must not even ask for a grant: no exchange, no bind,
    //    no signature without the wizard (06 #3, AGENTS.md hard rule).
    const aliceSite = await alice.newPage();
    await loginAt(aliceSite, 'alice@example.test');
    await expect(alicePop.locator('body')).toContainText('Join this site'); // found, not joined

    // 3. Address book + join wizard: add bob as Trusted, share him (06 #5).
    await addContact(alicePop, 'bob@example.test');
    await alicePop.getByRole('button', { name: 'Join this site' }).click();
    await confirmYes(alicePop);

    // 4. The next visit while logged in mints a grant and THE BIND happens:
    //    first snapshot sealed by alice's key → slot 1.
    await aliceSite.reload();
    await waitForPopupText(alicePop, /slot 1/);

    // 5. The gate flips where it lives — on the server, by signature check.
    await pollVerdict('bob@example.test', true);
    //    …and the APP follows within its verdict cache lifetime too (the
    //    cache is symmetric: re-admit is TTL-bounded just like lockout).
    await expect
      .poll(async () => (await bobSite.goto(`${ORIGIN}/private`))?.status(), { timeout: 30_000 })
      .toBe(200);
    await expect(bobSite.locator('body')).toContainText('the files'); // vouched member sees the app

    // 6. Alice unshares bob: her next snapshot drops the entry (slot 2),
    //    and access decays inside one verdict TTL (T10 semantics).
    await ledgerCheckbox(alicePop, 'bob@example.test → trusted').click();
    await confirmYes(alicePop);
    await waitForPopupText(alicePop, /slot 2/);
    await pollVerdict('bob@example.test', false);
    //    and the APP follows within one cache lifetime — same login, same
    //    cookies; only the trust graph changed.
    await expect
      .poll(async () => (await bobSite.goto(`${ORIGIN}/private`))?.status(), { timeout: 30_000 })
      .toBe(403);
  } finally {
    await alice.close();
    await bob.close();
  }
});

test('backup: identity and slot state move to a fresh machine', async ({}, testInfo) => {
  const PASSPHRASE = 'correct horse battery staple';
  let keyId = '';
  const machine1 = await launchMachine(testInfo.outputPath('machine1'));
  try {
    // Machine 1: dave joins, vouches erin, then backs everything up.
    const pop1 = await openPopup(machine1);
    keyId = await createIdentity(pop1);
    const site1 = await machine1.newPage();
    await loginAt(site1, 'dave@example.test'); // discovery must happen before the wizard exists
    await addContact(pop1, 'erin@example.test');
    await pop1.getByRole('button', { name: 'Join this site' }).click();
    await confirmYes(pop1);
    await site1.reload(); // logged-in visit: grant → exchange → the bind publish
    await waitForPopupText(pop1, /slot 1/);

    await pop1.locator('input[type="password"]').fill(PASSPHRASE);
    const dl = pop1.waitForEvent('download');
    await pop1.getByRole('button', { name: 'Backup now' }).click();
    const backupPath = testInfo.outputPath('wotched-backup.json');
    await (await dl).saveAs(backupPath);
    await expect(pop1.locator('body')).toContainText('Backup taken'); // the nag clears
  } finally {
    await machine1.close(); // browser + profile gone entirely — only the blob survives
  }

  const machine2 = await launchMachine(testInfo.outputPath('machine2'));
  try {
    // Machine 2: a factory-fresh install. The restore path is reachable
    // BEFORE any identity exists — that is exactly when it matters.
    const pop2 = await openPopup(machine2);
    await expect(pop2.getByRole('heading', { name: 'Or restore a backup' })).toBeVisible();
    await pop2.locator('input[type="password"]').fill(PASSPHRASE);
    await pop2.locator('input[type="file"]').setInputFiles(testInfo.outputPath('wotched-backup.json'));
    await pop2.getByRole('button', { name: 'Restore from backup' }).click();
    await confirmYes(pop2);

    // Same key id: every snapshot machine 1 ever signed still speaks for
    // this device (03 — the seal is the identity, not the machine).
    await expect(pop2.locator('.kid')).toHaveText(keyId);

    // Login → pull → the restored device knows it is AT slot 1 (05 CAS
    // state traveled inside the sealed book, not just the key).
    const site2 = await machine2.newPage();
    await loginAt(site2, 'dave@example.test');
    await site2.reload();
    await waitForPopupText(pop2, /slot 1/);

    // Publishing CONTINUES from the current slot: vouch frank → slot 2,
    // sealed by the restored key — the server CAS-accepted it, so the
    // chain picked up exactly where machine 1 left off.
    await addContact(pop2, 'frank@example.test');
    await ledgerCheckbox(pop2, 'frank@example.test (not shared)').click();
    await confirmYes(pop2);
    await waitForPopupText(pop2, /slot 2/);
    await pollVerdict('frank@example.test', true);
    await pollVerdict('erin@example.test', true); // still vouched by the same key
  } finally {
    await machine2.close();
  }
});

test('trust health: the sole-sponsor warning shows in the wizard (Phase 4 gate)', async ({}, testInfo) => {
  // The fixture seeds ONE edge into alice (Owner → alice) and the grant
  // handoff requires verdict-allowed, so alice is the lane's extension
  // user. She is the textbook sole-sponsor: one live link supports her
  // access — the popup must say so, persistently (06 #5, Phase-4 gate).
  // (A fresh browser = a fresh key on her handle: D013 rotation, allowed;
  // her slot number therefore only ever grows — match any slot.)
  const alice = await launchMachine(testInfo.outputPath('alice-health'));
  try {
    const pop = await openPopup(alice);
    await createIdentity(pop);
    const site = await alice.newPage();
    await loginAt(site, 'alice@example.test');

    // In the join wizard, with a contact listed: the D016 note sits under
    // the level picker — a vouch is a statement about someone's JUDGMENT.
    await addContact(pop, 'someone@example.test');
    await expect(pop.locator('text=provide trust to others')).toBeVisible();

    await pop.getByRole('button', { name: 'Join this site' }).click();
    await confirmYes(pop);
    await site.reload(); // logged-in visit: grant → exchange → the bind publish
    await waitForPopupText(pop, /slot \d+/);

    // The bind's sync pulled the self-disclosure: sponsors === 1 → the
    // 06 sole-sponsor warning renders in the trust-health screen, and it
    // keeps rendering — a state shown every time, never a one-shot toast.
    await waitForPopupText(pop, /exactly one trust relationship/);
    await site.reload();
    await waitForPopupText(pop, /exactly one trust relationship/);
  } finally {
    await alice.close();
  }
});
