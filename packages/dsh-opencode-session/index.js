/**
 * OpenCode's per-conversation routing header, on every route.
 *
 * OpenCode's API answers `400 MissingSessionID` to a request that carries no
 * `x-opencode-session`: it uses that header to shard traffic and to key prompt
 * caching, so a request without one cannot be routed "efficiently" and is
 * refused outright. pi-ai sends it on the routes it built itself — it wraps the
 * `opencode-go` provider's streams for exactly this reason — but a route
 * declared by hand in the profile is a plain protocol adapter (`openai-completions`,
 * `anthropic-messages`) with no such wrapper, so every model reached that way
 * fails on its first call.
 *
 * The session ID is already in hand: `llm-pi-ai` passes `sessionId` on every
 * request it makes, which is what pi-ai's own wrapper reads. This hooks the
 * same place, before dispatch, and fills the header in for any OpenCode route —
 * so a custom route behaves like the built-in one and keeps one conversation
 * on one session.
 *
 * @module @malipetek/dsh-opencode-session
 */

/** The header OpenCode routes and caches on. */
export const SESSION_HEADER = 'x-opencode-session';

/**
 * Provider ids this plugin fills in.
 *
 * OpenCode's own providers are `opencode` (Console) and `opencode-go`; every
 * hand-declared route for the same API is named after them (`opencode-go-new`,
 * `opencode-go-anthropic`). A prefix match covers the ones that exist and the
 * ones a profile adds later, without claiming another vendor's provider.
 */
const OPENCODE_PROVIDER_PREFIX = 'opencode';

/**
 * Whether this request goes to OpenCode.
 *
 * The provider id decides it. The base URL is checked as a second opinion only
 * when the id says nothing: a route pointed at `opencode.ai` under some other
 * name still needs the header, and a route named `opencode-*` that points
 * elsewhere must not get it.
 *
 * @param request - the header-preparation request: `{ provider, model, baseURL, sessionId }`.
 * @returns true when OpenCode will answer this request.
 */
export function isOpenCodeRequest(request) {
  if (request === null || typeof request !== 'object') return false;
  const provider = typeof request.provider === 'string' ? request.provider.toLowerCase() : '';
  if (provider.startsWith(OPENCODE_PROVIDER_PREFIX)) return true;
  const baseURL = typeof request.baseURL === 'string' ? request.baseURL.toLowerCase() : '';
  return baseURL.includes('opencode.ai');
}

/**
 * Add the header unless the route already set one.
 *
 * A profile is allowed to pin `x-opencode-session` itself, and pi-ai's own
 * wrapper may have filled it in already. Either way that value wins: this is a
 * fallback for routes nobody wrapped, not an override.
 *
 * @param request - the header-preparation request.
 * @param headers - the outgoing headers, mutated in place.
 * @returns the same headers.
 */
export function withOpenCodeSession(request, headers) {
  if (!isOpenCodeRequest(request)) return headers;
  const sessionId = request.sessionId === undefined || request.sessionId === null
    ? ''
    : String(request.sessionId).trim();
  if (sessionId.length === 0) return headers;
  if (headers.has(SESSION_HEADER)) return headers;
  headers.set(SESSION_HEADER, sessionId);
  return headers;
}

/**
 * Mount the header on `llm-pi-ai`'s request preparation.
 *
 * Listeners compose outermost-first and the last argument is the chain's
 * `next`, so this runs the rest of the chain first and then fills in the
 * header, leaving later listeners and pi-ai's own wrapper free to speak first.
 *
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    const prepared = next();
    return withOpenCodeSession(request, prepared);
  });
}
