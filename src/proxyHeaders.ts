/**
 * Headers that must NOT be forwarded from the preview target to the browser.
 *
 * A previewed app (e.g. a Vite/Next dev server) may send its own
 * Content-Security-Policy or X-Frame-Options. Forwarding those would block
 * the app from embedding the preview at all ("no blocking of URLs"). The
 * preview runs on the user's own machine, same-origin through our proxy,
 * so we strip embedding blockers (and hop-by-hop transfer-encoding, which
 * Node handles itself).
 */
export const BLOCKED_PROXY_HEADERS = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "transfer-encoding",
]);

export function isBlockedProxyHeader(name: string): boolean {
  return BLOCKED_PROXY_HEADERS.has(String(name).toLowerCase());
}
