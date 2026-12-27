/** The portal is the only origin allowed to place a bot in a frame. */
export const CSP = [
  "default-src 'self'",
  // Cloudflare's zone-level Web Analytics beacon is auto-injected on this zone.
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors https://ptechsolutions.net",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");
