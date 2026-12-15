/**
 * Web cookie session transport (SESSION.md, 2026-12-15).
 *
 * The refresh credential for a web session exists only in an API-issued
 * cookie; it is never returned in JSON, so page script cannot read it and
 * nothing durable is stored in localStorage/sessionStorage/IndexedDB.
 * The short-lived access token is returned in JSON for memory-only use
 * and is presented as a Bearer header exactly like native, so no
 * authenticated API action gains an ambient credential: the cookie is
 * scoped to the web session routes and is sent nowhere else.
 *
 * Cookie shape:
 * - host-only (no Domain), so only the API host receives it;
 * - Secure + HttpOnly + SameSite=Strict (`app.` and `api.` are same-site
 *   but cross-origin, so Strict still allows the credentialed fetch);
 * - Path=/v1/sessions/web, covering only the web sign-in/refresh/logout
 *   routes. `__Host-` is therefore unavailable (it forces Path=/), so the
 *   name carries `__Secure-` and the parser below fails closed on a
 *   duplicate cookie name, which is how a sibling subdomain tossing a
 *   Domain= cookie with the same name would present.
 *
 * CSRF control is not SameSite alone: every web session route additionally
 * requires the exact configured web Origin (not every general CORS origin)
 * and a custom header a simple cross-site form or a compromised sibling
 * subdomain cannot attach without a CORS preflight this API will refuse.
 */
export const WEB_REFRESH_COOKIE_NAME = '__Secure-modula_refresh'
export const WEB_SESSION_COOKIE_PATH = '/v1/sessions/web'
/** Custom header every web session request must carry, with this exact value. */
export const WEB_SESSION_HEADER = 'x-modula-web-session'
export const WEB_SESSION_HEADER_VALUE = '1'

const COOKIE_ATTRIBUTES = `Path=${WEB_SESSION_COOKIE_PATH}; Secure; HttpOnly; SameSite=Strict`

export function buildWebRefreshCookie(refreshToken: string, expiresAt: Date, now = new Date()): string {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000))
  return `${WEB_REFRESH_COOKIE_NAME}=${refreshToken}; ${COOKIE_ATTRIBUTES}; Max-Age=${maxAge}; Expires=${expiresAt.toUTCString()}`
}

/** Clears the cookie with the same attributes it was set with. */
export function buildClearedWebRefreshCookie(): string {
  return `${WEB_REFRESH_COOKIE_NAME}=; ${COOKIE_ATTRIBUTES}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
}

/**
 * Reads the refresh cookie from a Cookie header. Returns null when it is
 * absent, empty, malformed, or present more than once (fail closed on a
 * tossed duplicate rather than guessing which one the browser meant).
 * Refresh tokens are opaque base64url; anything else is not one of ours.
 */
export function readWebRefreshCookie(cookieHeader: string | string[] | undefined): string | null {
  if (!cookieHeader) return null
  const header = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader
  const values: string[] = []
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== WEB_REFRESH_COOKIE_NAME) continue
    values.push(part.slice(eq + 1).trim())
  }
  if (values.length !== 1) return null
  const value = values[0]!
  return /^[A-Za-z0-9_-]{32,512}$/.test(value) ? value : null
}

export type WebSessionRequestCheck = {ok: true} | {ok: false; reason: 'disabled' | 'origin' | 'header'}

/**
 * The gate every web session route runs before anything else. Unconfigured
 * means disabled (no cookie is ever issued by accident); configured means
 * the exact web Origin and the custom header, both, every time.
 */
export function checkWebSessionRequest(
  headers: Record<string, string | string[] | undefined>,
  webSessionOrigin: string | null | undefined,
): WebSessionRequestCheck {
  if (!webSessionOrigin) return {ok: false, reason: 'disabled'}
  if (headers.origin !== webSessionOrigin) return {ok: false, reason: 'origin'}
  if (headers[WEB_SESSION_HEADER] !== WEB_SESSION_HEADER_VALUE) return {ok: false, reason: 'header'}
  return {ok: true}
}
