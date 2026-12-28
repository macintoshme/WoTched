# AGENTS.md — WoTched (browser extension)

Manifest V3 TypeScript extension: the client half of a GPG-inspired Web of
Trust. It holds the user's identity key and trust vault, discovers sites
running a WoTcher (via `/.well-known/wotcher`), submits identities and trust
claims, and runs the per-site join wizard. Normal site access never requires
this extension; it is only required to give trust feedback or vouch for others.

Planning docs live in the WoTcher repo under `docs/` (index:
`docs/README.md`; in this workspace, `../WoTcher/docs/`). Key docs:
`03-identity-and-keys.md`, `05-data-model.md`, `06-extension.md`,
`08-threat-model.md`.

## Publishing hygiene (for every contributor and every agent)

1. Never commit a real name, personal email, phone, org, handle, or machine
   username anywhere: commit messages, comments, fixtures, icons, store
   listing copy, doc examples.
2. No absolute home paths in committed files; use `~/…`.
3. Test identities must be fake: `someone@example.com`, `https://example.net`,
   TEST-ONLY keys.
4. Never commit real keystores, vault exports, backups, or `.env` files.
5. Before committing:
   `git diff --cached | grep -inE '/home/|/Users/|@gmail|@outlook|@icloud'`
   and abort if anything matches.

## Personal identity stays local

The primary author's git author/committer identity is deliberately **not**
stored in this tracked file. It lives in `AGENTS.local.md`, which OpenCode
loads via `instructions` in `opencode.json` and git ignores via
`.git/info/exclude`. Contributors: set whatever identity you want per-repo
(`git config user.name …` / `git config user.email …`), optionally in your
own `AGENTS.local.md`.

## Engineering rules

- Identity keys are generated in the extension via WebCrypto and are
  **non-extractable**. Keys leave the browser only inside a password-encrypted
  (Argon2id + AES-GCM) backup blob. Never weaken this for convenience.
- Anything that signs on the network (book edits, snapshot publishes,
  reports) requires an explicit user action. No silent/background signing.
- Manifest V3 service workers are short-lived: no long-lived in-memory state;
  persist to `chrome.storage` / IndexedDB. Session tokens go in
  `chrome.storage.session` only.
- Wire format is canonicalized JSON (RFC 8785) + detached Ed25519 (JWS).
  Schema and CAS-sync rules in `../WoTcher/docs/05-data-model.md` are
  normative.
