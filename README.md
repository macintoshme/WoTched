# WoTched

The optional browser extension for [WoTcher]-gated sites: a GPG-style
address book where the entries are people, and the "fingerprints" are the
identities your communities gate on.

**What it does.** Generates a keypair you never see or manage
(non-extractable, WebCrypto), lets you rate people you know
(`Trusted` / `PoorJudgement` / `Untrusted`), and publishes — signed, and
*only* what you explicitly shared with a given site — your trust votes to
the WoTcher at the sites you choose via a first-visit wizard. That's it.
Your vouch is what gets new people into communities, and it carries your
signature wherever it lands.

**What it never does.** It is not required to browse any site. Login
flows never touch it. It cannot make access decisions — sites decide,
server-side, from signed records. It stores no plaintext anywhere a
server can see: backups are Argon2id+AES-GCM encrypted blobs; sites only
ever receive the rows you checked "share with this site."

**Why it's safe to trust with a key.** Every record it publishes is
sealed whole, DKIM-style, so no operator — even a hostile one — can edit
or invent your votes, and the extension audits its own history on every
sync: tampering or a key-swap under your name alarms you during ordinary
use.

## Status

Working dev build (Manifest V3). Build and load:

```
npm install
npm run build          # → dist/
```

Then load `dist/` unpacked via `chrome://extensions` (developer mode).

Implemented: key ceremony (non-extractable WebCrypto key, encrypted
backup/restore), site discovery and inventory, the join wizard with
per-entry publish consent, CAS snapshot sync with re-merge, and every
audit from the spec — seal re-verification, checkpoint monotonicity,
Merkle inclusion proofs, takeover/tamper/rollback alarms, and the
`vouch_spread` (seasoning/pause) status surfaced rather than hidden.
Reports are signed and attributed, as designed.

Tests: 68 unit/integration tests (`npm test` — hermetic, no browser),
including a vendored copy of the WoTcher protocol conformance vectors —
WoTched is an independent WebCrypto implementation, and those fixtures are
what keep the two stacks byte-compatible.

Plus an end-to-end lane (`npm run e2e`) that is the actual Phase-3 gate:
real Chromium loads this unpacked build against a real WoTcher site over
real HTTPS, and walks the whole story — key ceremony, join wizard, the
bind publish, vouch→admit, unshare→lockout-within-one-TTL, and
backup→factory-fresh-machine→same-fingerprint→slot-continuation.

```
npm run e2e:browsers     # one-time Chromium download
# requires the WoTcher repo checked out beside this one (or WOTCHER_DIR=…)
npm run build && npm run e2e
```

Still open: the Firefox lane — the manifest is now Firefox-compatible
(`background.scripts` fallback, gecko add-on id, data-collection
declaration; `web-ext lint` passes in CI) — what remains is one manual
walk-through on a real Firefox install, since our automation lane is
Chromium-only.


## License

Apache-2.0

[WoTcher]: https://github.com/macintoshme/WoTcher
