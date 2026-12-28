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

Pre-implementation. The protocol and UX are specified in the WoTcher
repo's planning docs — start at
[`docs/06-extension.md`](https://github.com/macintoshme/WoTcher/blob/main/docs/06-extension.md);
build order in [`docs/ROADMAP.md`](https://github.com/macintoshme/WoTcher/blob/main/docs/ROADMAP.md)
(extension lands in Phase 3, after the service works end-to-end).

## License

Apache-2.0

[WoTcher]: https://github.com/macintoshme/WoTcher
