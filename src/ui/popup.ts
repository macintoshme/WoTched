import type { StatusResponse } from '../bg/app.js';
import type { Level } from '../core/book.js';

/**
 * The popup: status, join wizard, address book, publish-consent ledger,
 * alarms, backup. Every book edit gets its own confirmation showing
 * exactly what changes and where it ships (06 #6); the seal at push time
 * is mechanical, not an approval.
 */

const $ = (sel: string) => document.querySelector(sel) as HTMLElement;
const el = (tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string)[]) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else n.setAttribute(k, v);
  }
  for (const kid of kids) n.append(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  return n;
};

const send = (msg: unknown): Promise<Record<string, unknown>> => chrome.runtime.sendMessage(msg);

/** create typed form elements */
const inp = (attrs: Record<string, string> = {}) => el('input', attrs) as HTMLInputElement;
const sel = (attrs: Record<string, string> = {}) => el('select', attrs) as HTMLSelectElement;

const LEVELS: { value: Level; label: string }[] = [
  { value: 'trusted', label: 'Trusted' },
  { value: 'poor-judgement', label: 'PoorJudgement' },
  { value: 'untrusted', label: 'Untrusted' },
];

async function confirmDialog(html: Node): Promise<boolean> {
  const dlg = $('#confirm') as HTMLDialogElement;
  const body = $('#confirm-body');
  body.replaceChildren(html);
  return new Promise((resolve) => {
    const yes = $('#confirm-yes'), no = $('#confirm-no');
    const done = (v: boolean) => { dlg.close(); yes.onclick = no.onclick = null; resolve(v); };
    yes.onclick = () => done(true);
    no.onclick = () => done(false);
    dlg.showModal();
  });
}

let status!: StatusResponse;
let tabOrigin = '';
let lastJson = '';

async function refresh(): Promise<void> {
  // ?origin= pins the site section (automation and multi-monitor demos);
  // otherwise the popup follows the active tab like a popup should.
  const forced = new URLSearchParams(location.search).get('origin');
  if (forced) {
    try {
      tabOrigin = new URL(forced).origin;
    } catch {
      /* garbage param: fall through to the active tab */
    }
  }
  if (!tabOrigin) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabOrigin = tab?.url ? new URL(tab.url).origin : '';
  }
  status = (await send({ t: 'status' })) as unknown as StatusResponse;
  // Re-render only on real change: the 2s ticker below then costs nothing
  // visually, and in-flight DOM (hover, clicks, transitions) is untouched.
  const json = JSON.stringify(status);
  if (json === lastJson) return;
  lastJson = json;
  render();
}

function siteStatus(origin: string) {
  return status.sites.find((s) => s.origin === origin);
}

function render(): void {
  const root = $('#root');
  root.replaceChildren();

  if (!status.initialized) {
    root.append(identityCeremony());
    return;
  }

  root.append(identitySection());
  const site = siteStatus(tabOrigin);
  if (site && site.state !== 'none') root.append(siteSection(site.state, site));
  else root.append(el('p', { class: 'mut' }, `No WoTcher found at ${tabOrigin || 'this page'}. Login and browsing work the same without WoTched — always.`));
  root.append(contactsSection());
  root.append(reportsSection());
  if (status.alarms.length) root.append(alarmsSection());
}

// ---- identity (03: ceremony, fingerprint, nag) -----------------------------

function identityCeremony(): HTMLElement {
  const s = el('section');
  s.append(
    el('p', {}, 'WoTched has not created your identity yet. A signing key is generated '),
    el('b', {}, 'on this device'),
    el('p', {}, 'It never leaves without your password-encrypted backup. Normal site access never needs it — only vouching does.')
  );
  const btn = el('button', { class: 'good' }, 'Create my identity');
  btn.onclick = async () => {
    const ok = await confirmDialog(el('div', {}, 'This generates one Ed25519 identity key for you, used at every WoTcher site. It is non-extractable: only encrypted backups can move it. Create it?'));
    if (!ok) return;
    await send({ t: 'init-identity' });
    await refresh();
  };
  s.append(btn);
  // A fresh install is exactly where restore matters most (second machine,
  // after a lost profile) — so the restore path lives here too, not only
  // behind an already-initialized identity.
  s.append(el('h2', {}, 'Or restore a backup'));
  const row = el('div', { class: 'row' });
  const pwd = inp({ type: 'password', placeholder: 'backup passphrase', class: 'grow' });
  const file = inp({ type: 'file', accept: '.json' });
  const rbtn = el('button', {}, 'Restore from backup');
  rbtn.onclick = () => void restoreFlow(pwd.value, file);
  row.append(pwd, file, rbtn);
  s.append(row);
  return s;
}

/** Restore shared by the ceremony view and the identity section. */
async function restoreFlow(password: string, input: HTMLInputElement): Promise<void> {
  const f = input.files?.[0];
  if (!f) return void flash('Choose the backup file first.');
  const text = await f.text();
  const ok = await confirmDialog(el('div', {}, 'Restoring REPLACES this device’s identity and address book with the backup’s. Continue?'));
  if (!ok) return;
  const r = await send({ t: 'restore', text, password });
  if (!r.ok) return void flash(String(r.error));
  flash(`Restored key ${String(r.keyId).slice(0, 16)}…`);
  await refresh();
}

function identitySection(): HTMLElement {
  const s = el('section');
  s.append(el('h2', { style: 'margin-top:0' }, 'Your identity'), el('div', { class: 'kid' }, status.keyId ?? ''));
  s.append(
    status.backupTakenAt
      ? el('div', { class: 'good' }, `Backup taken ${new Date(status.backupTakenAt * 1000).toLocaleDateString()}`)
      : el('div', { class: 'warn' }, 'No backup yet. Losing this browser without one = starting over as a vouching party.')
  );
  const row = el('div', { class: 'row' });
  const exp = inp({ type: 'password', placeholder: 'backup passphrase', class: 'grow' });
  const bbtn = el('button', {}, 'Backup now');
  bbtn.onclick = async () => {
    const r = await send({ t: 'backup', password: exp.value });
    if (!r.ok) return void flash(String(r.error));
    const url = URL.createObjectURL(new Blob([String(r.text)], { type: 'application/json' }));
    const a = el('a', { href: url, download: 'wotched-backup.json' }, 'download');
    document.body.append(a);
    a.click();
    a.remove();
    await refresh();
  };
  const imp = inp({ type: 'file', accept: '.json' });
  const rbtn = el('button', {}, 'Restore from backup');
  rbtn.onclick = () => void restoreFlow(exp.value, imp);
  row.append(exp, bbtn, imp, rbtn);
  s.append(row);
  return s;
}

// ---- current site (join wizard / consent ledger) ---------------------------

function siteSection(state: string, site: StatusResponse['sites'][number]): HTMLElement {
  const s = el('section');
  s.append(el('h2', { style: 'margin-top:0' }, site.origin), el('div', { class: 'mut' }, `service key ${site.serviceKeyId?.slice(0, 14) ?? '?'}…`, site.slot ? ` · slot ${site.slot}` : ''));
  const health = trustHealth(site);
  if (health) s.append(health);
  if (state === 'found') s.append(joinWizard(site.origin));
  else s.append(consentLedger(site.origin));
  const sync = el('button', {}, 'Sync now');
  sync.onclick = async () => {
    await send({ t: 'sync', origin: site.origin });
    await refresh();
  };
  s.append(el('div', { class: 'row' }, sync));
  return s;
}

/**
 * Trust-health screens (06 #5, Phase 4): everything the server disclosed
 * about MY standing here, rendered loud. Never silent: a `false`
 * spread_ok or a standing override explains itself, or it does not exist.
 */
function trustHealth(site: StatusResponse['sites'][number]): HTMLElement | null {
  const rows: HTMLElement[] = [];
  if (site.spread && site.spread.state !== 'active') rows.push(el('div', { class: 'warn' }, spreadText(site)));
  if (site.override === 'denied') {
    rows.push(el('div', { class: 'warn' }, 'A moderator vote is blocking your access at this site — your class stands; only the site Owner can override the vote. Talk to the humans.'));
  } else if (site.override === 'restored') {
    rows.push(el('div', { class: 'warn' }, 'The site Owner is standing against a moderator deny on your account — your access here rests on that override, not on the graph.'));
  }
  // 06 sole-sponsor warning: exactly one live link holds you up here.
  if (site.sponsors === 1) {
    rows.push(el('div', { class: 'warn' }, 'You have exactly one trust relationship supporting your access here — if that one link goes, your access goes. More independent sponsors make you durable.'));
  }
  if (!rows.length) return null;
  return el('div', { class: 'trust-health' }, ...rows);
}

function spreadText(site: StatusResponse['sites'][number]): string {
  const sp = site.spread!;
  const when = sp.until ? new Date(sp.until * 1000).toLocaleString() : 'unknown';
  return sp.state === 'seasoning'
    ? `Seasoning: your vouches here go live ~${when}.`
    : `Spread paused pending moderator review — auto-expires ${when}; moderators can clear it early.`;
}

/** 06 #5: the wizard NAMES the site and states exactly which entries will
 * be stored there. Only checked rows are published, ever. */
function joinWizard(origin: string): HTMLElement {
  const w = el('div');
  w.append(el('p', {}, `Share trust entries with `, el('b', {}, origin), `? Only the checked rows are ever stored there; your full book stays on this device.`));
  const contacts = Object.values(status.book.contacts);
  if (!contacts.length) w.append(el('p', { class: 'mut' }, 'Your address book is empty — you can join now and share people later.'));
  const boxes: { handle: string; box: HTMLInputElement; sel: HTMLSelectElement }[] = [];
  const table = el('table');
  for (const c of contacts) {
    const box = el('input', { type: 'checkbox' }) as HTMLInputElement;
    box.checked = true;
    const sel = levelSelect(c.level);
    boxes.push({ handle: c.handle, box, sel });
    table.append(el('tr', {}, el('td', {}, el('label', {}, box, ` ${c.name || c.handle}`)), el('td', {}, sel)));
  }
  if (boxes.length) w.append(table);
  // D016: the level you pick here is a statement about their JUDGMENT,
  // not just about liking them — the note must sit under the picker.
  if (boxes.length) w.append(el('p', { class: 'mut' }, 'Trusted means you trust this person to provide trust to others: their vouches carry weight. If you don’t trust their judgment that far, set them to PoorJudgement.'));
  const btn = el('button', { class: 'good' }, 'Join this site');
  btn.onclick = async () => {
    const shares: Record<string, Level> = {};
    for (const b of boxes) if (b.box.checked) shares[b.handle] = b.sel.value as Level;
    const ok = await confirmDialog(
      el('div', {}, `You are joining `, el('b', {}, origin), ` with `, el('b', {}, String(Object.keys(shares).length)), ` entries. The first snapshot seals your key to your login identity there — that publish is the bind. Continue?`)
    );
    if (!ok) return;
    await send({ t: 'join', origin, shares });
    await refresh();
  };
  w.append(btn);
  return w;
}

/** The publish-consent ledger: a site learns an entry ONLY while its box
 * is checked; unchecking removes it from the NEXT snapshot. */
function consentLedger(origin: string): HTMLElement {
  const w = el('div');
  const site = status.book.sites[origin];
  const rows = Object.values(status.book.contacts).map((c) => {
    const share = site?.shares[c.handle];
    const box = el('input', { type: 'checkbox' }) as HTMLInputElement;
    box.checked = !!share;
    box.onchange = async () => {
      if (box.checked) {
        const ok = await confirmDialog(el('div', {}, `You are sharing `, el('b', {}, c.handle), ` as `, el('b', {}, c.level), ` at `, el('b', {}, origin), `. It ships in your next snapshot and becomes permanent history.`));
        if (!ok) { box.checked = false; return; }
        await send({ t: 'set-share', origin, handle: c.handle, level: c.level });
      } else {
        const ok = await confirmDialog(el('div', {}, `You are unsharing `, el('b', {}, c.handle), ` at `, el('b', {}, origin), `. The site keeps its previous snapshot until your next one lands without this entry.`));
        if (!ok) { box.checked = true; return; }
        await send({ t: 'remove-share', origin, handle: c.handle });
      }
      await refresh();
    };
    const label = share ? `${c.name || c.handle} → ${share.level}` : `${c.name || c.handle} (not shared)`;
    return el('tr', {}, el('td', {}, el('label', {}, box, ` ${label}`)));
  });
  if (rows.length) {
    const t = el('table');
    for (const r of rows) t.append(r);
    w.append(t);
  } else w.append(el('p', { class: 'mut' }, 'No contacts yet.'));
  const gov = Object.entries(site?.shares ?? {}).filter(([, v]) => v.governanceOnly);
  if (gov.length) w.append(el('div', { class: 'mut' }, `governance-only votes: ${gov.map(([h]) => h).join(', ')}`));

  // Vote affordance (06 #6): a standing vote must never stall for lack of
  // a contact row — voting someone NOT in your book creates an explicit
  // governance-only entry (survives contact deletion by design).
  const subj = inp({ placeholder: 'subject@example.com', type: 'email', class: 'grow' });
  const voteLvl = levelSelect('untrusted');
  const voteBtn = el('button', {}, 'Cast vote');
  voteBtn.onclick = async () => {
    const handle = subj.value.trim().toLowerCase();
    if (!handle) return void flash('Who? Enter the subject’s email identity.');
    const known = !!status.book.contacts[handle];
    const ok = await confirmDialog(
      el('div', {}, `You are voting `, el('b', {}, handle), ` as `, el('b', {}, voteLvl.value), ` at `, el('b', {}, origin),
        `. It ships in your next snapshot to that site and becomes permanent history.`,
        known ? '' : ` You have no contact row for them: this creates a governance-only entry, kept until you remove it.`)
    );
    if (!ok) return;
    const r = await send({ t: 'set-share', origin, handle, level: voteLvl.value as Level, governanceOnly: !known });
    if (!r.ok) return void flash(String(r.error));
    await refresh();
  };
  w.append(el('div', { class: 'row' }, subj, voteLvl, voteBtn));
  return w;
}

// ---- contacts ---------------------------------------------------------------

function contactsSection(): HTMLElement {
  const s = el('section');
  s.append(el('h2', { style: 'margin-top:0' }, 'Address book'));
  const handle = inp({ placeholder: 'someone@example.com', type: 'email', class: 'grow' });
  const lvl = levelSelect('trusted');
  const add = el('button', {}, 'Add');
  add.onclick = async () => {
    const r = await send({ t: 'set-contact', handle: handle.value, level: lvl.value, });
    if (!r.ok) return void flash(String(r.error));
    await refresh();
  };
  s.append(el('div', { class: 'row' }, handle, lvl, add));
  s.append(el('p', { class: 'mut' }, 'New relationships default to Trusted. If you don’t trust this person to vouch onward, set them to PoorJudgement.'));
  for (const c of Object.values(status.book.contacts)) {
    const sel = levelSelect(c.level);
    sel.onchange = async () => {
      const ok = await confirmDialog(el('div', {}, `Set `, el('b', {}, c.handle), ` to `, el('b', {}, sel.value), ` globally? Shared sites pick this up on their next snapshot.`));
      if (!ok) { await refresh(); return; }
      await send({ t: 'set-level', handle: c.handle, level: sel.value });
      await refresh();
    };
    const del = el('button', {}, 'Delete');
    del.onclick = async () => {
      const impact = Object.entries(status.book.sites)
        .map(([origin, site]) => ({ origin, share: site.shares[c.handle] }))
        .filter((x) => x.share && !x.share.governanceOnly);
      const msg = el('div', {}, impact.length
        ? el('span', {}, `Deleting `, el('b', {}, c.handle), ` also drops it from `,
            el('b', {}, impact.map((i) => `${origin0(i.origin, i.share!.level)}`).join(', ')),
            ` — if a standing vote excluded someone, deleting can silently RE-ADMIT them. Continue?`)
        : el('span', {}, `Delete `, el('b', {}, c.handle), ` from your book?`));
      if (!(await confirmDialog(msg))) return;
      await send({ t: 'delete-contact', handle: c.handle });
      await refresh();
    };
    s.append(el('div', { class: 'row' }, el('span', { class: 'grow' }, c.name || c.handle), sel, del));
  }
  return s;
}

const origin0 = (origin: string, level: string) => `${origin} (${level})`;

function levelSelect(current: string): HTMLSelectElement {
  const s = sel();
  for (const l of LEVELS) {
    const o = el('option', { value: l.value }, l.label) as HTMLOptionElement;
    o.selected = l.value === current;
    s.append(o);
  }
  return s;
}

// ---- reports (06 #9: signed & attributed, by design) -----------------------

function reportsSection(): HTMLElement {
  const s = el('section');
  s.append(el('h2', { style: 'margin-top:0' }, 'File a report'));
  const joined = status.sites.filter((x) => x.state === 'joined');
  if (!joined.length) return (s.append(el('p', { class: 'mut' }, 'Join a site first.')), s);
  const siteSel = el('select') as HTMLSelectElement;
  for (const j of joined) siteSel.append(el('option', { value: j.origin }, j.origin));
  const subj = inp({ placeholder: 'accused@example.com', type: 'email', class: 'grow' });
  const reason = el('textarea', { placeholder: 'What happened (visible to Mods, Owner, and the accused)', rows: '3' }) as HTMLTextAreaElement;
  reason.className = 'grow';
  const btn = el('button', {}, 'Sign & send');
  btn.onclick = async () => {
    const ok = await confirmDialog(el('div', {}, `Reports are `, el('b', {}, 'signed by your key and attributed to you'), ` — anonymous denunciation is the attack this system blocks. Sending to `, el('b', {}, siteSel.value), `?`));
    if (!ok) return;
    const r = await send({ t: 'report', origin: siteSel.value, input: { subject: subj.value, reason: reason.value } });
    flash(r.ok ? `Filed (seq ${String(r.seq)}).` : String(r.error));
  };
  s.append(el('div', { class: 'row' }, siteSel, subj), reason, el('div', {}, btn));
  return s;
}

// ---- alarms -----------------------------------------------------------------

function alarmsSection(): HTMLElement {
  const s = el('section');
  s.append(el('h2', { style: 'margin-top:0' }, 'Alerts'));
  for (const a of [...status.alarms].reverse()) {
    s.append(el('div', { class: `alarm ${a.kind}` }, alarmLine(a)));
  }
  const clr = el('button', {}, 'Clear');
  clr.onclick = async () => {
    await send({ t: 'clear-alarms' });
    await refresh();
  };
  s.append(clr);
  return s;
}

function alarmLine(a: StatusResponse['alarms'][number]): string {
  const t = new Date(a.at * 1000).toLocaleString();
  switch (a.kind) {
    case 'takeover':
      return `⚠ ${a.origin}: your handle is sealed by a key you don't hold. If that wasn't you: change your site password, then revoke your key (Security). ${t}`;
    case 'foreign-bind':
      return `⚠ ${a.origin}: your handle was bound to another key before you published. ${t}`;
    case 'rollback':
      return `⚠ ${a.origin}: snapshot history rewound (${a.local_slot} → ${a.server_slot}). ${t}`;
    case 'tamper':
      return `⚠ ${a.origin}: ${a.detail} ${t}`;
    case 'spread':
      return `${a.origin}: ${a.spread.state}${a.spread.until ? ` until ${new Date(a.spread.until * 1000).toLocaleString()}` : ''} — ${a.spread.reason ?? ''} ${t}`;
    case 'override':
      return a.override === 'denied'
        ? `⚠ ${a.origin}: a moderator vote is blocking your access here even though your class stands. ${t}`
        : `${a.origin}: the owner overrode a moderator deny — you are restored. ${t}`;
    case 'policy':
      return `${a.origin}: ${a.detail} ${t}`;
  }
}

function flash(text: string): void {
  const f = el('div', { class: 'mut' }, text);
  $('#root').prepend(f);
  setTimeout(() => f.remove(), 4000);
}

void refresh();

// The popup lives while it is open, but discovery, grant handoffs, and
// syncs happen in the background — so keep status fresh while the user
// watches. Guarded: never clobber a form mid-typing or an open dialog.
setInterval(() => {
  if (document.querySelector('dialog[open]')) return;
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')) return;
  void refresh();
}, 2000);
