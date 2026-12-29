/**
 * Handle normalization (05, D014): casefolded + IDN-normalized mailbox
 * equality ONLY. No dot-folding, no plus-stripping, no alias merging —
 * `a.b+c@example.com` and `ab@example.com` are distinct identities.
 * Domain goes through WHATWG UTS #46; local part ASCII/Unicode casefold.
 * The browser (and Node) WHATWG URL parser IS a UTS #46 implementation,
 * so it stands in for `url.domainToASCII` on both sides — the vendored
 * vectors keep the two implementations honest.
 */
export function normalizeHandle(h: unknown): string | null {
  if (typeof h !== 'string') return null;
  const at = h.lastIndexOf('@');
  if (at <= 0 || at !== h.indexOf('@') || at === h.length - 1) return null;
  const local = h.slice(0, at);
  const domain = h.slice(at + 1);
  if (local.length === 0 || /[\s@]/.test(local)) return null;
  const asciiDomain = domainToAscii(domain.toLowerCase());
  if (asciiDomain === null) return null; // UTS #46 rejects
  return `${local.toLowerCase()}@${asciiDomain}`;
}

/** WHATWG UTS #46 via the platform URL parser (browser + Node agree);
 * null when the mapping/verification step rejects the host. */
function domainToAscii(domain: string): string | null {
  const bare = domain.replace(/\.+$/, ''); // strip the root label, as UTS #46 does
  if (bare.length === 0) return null;
  // chars the URL parser would silently re-parse into another component,
  // plus '_' which UTS #46 forbids in domains but the host parser allows
  if (/[\/\\?#%:@\s_]/.test(bare)) return null;
  try {
    const host = new URL(`http://${bare}/`).hostname;
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

/** An entry key is valid only if it is ALREADY normalized (D014: case
 * variants are an impersonation vector, so verifiers must reject them). */
export function isNormalizedHandle(h: string): boolean {
  return normalizeHandle(h) === h;
}
