import {createHash} from 'node:crypto'

/**
 * Distribution idea 1+2 (2026-12-12): the ONLY projection allowed to
 * leave the server on a public identity page or an identity-card embed.
 *
 * This is an allowlist, built field by field. It deliberately never
 * spreads a profile row or DTO: the internal profile mapper carries
 * Focus, counts, identity claims, featured modules and location /
 * website regardless of their own visibility, none of which a crawler
 * or a third-party site may see. Adding a field here is a privacy
 * decision, not a rendering tweak.
 */
export interface PublicIdentitySource {
  handle: string
  displayName: string
  kind: string
  bio: string
  avatarUrl: string | null
  locationLabel: string | null
  locationVisibility: string | null
  websiteLabel: string | null
  websiteUrl: string | null
  websiteVisibility: string | null
  visibility: string
  /** True when teen-safety settings exist and do not allow a public identity. */
  teenBlocked: boolean
  indexingOptIn: boolean
  links: Array<{label: string; url: string; visibility: string}>
}

export interface PublicIdentity {
  handle: string
  displayName: string
  kind: string
  bio: string
  avatarUrl: string | null
  locationLabel: string | null
  website: {label: string; url: string} | null
  links: Array<{label: string; url: string}>
  indexingOptIn: boolean
}

export function httpsUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    return url.toString()
  } catch {
    return null
  }
}

export function projectPublicIdentity(source: PublicIdentitySource): PublicIdentity | null {
  if (source.visibility !== 'public' || source.teenBlocked) return null
  const websiteUrl = source.websiteVisibility === 'public' ? httpsUrl(source.websiteUrl) : null
  return {
    handle: source.handle,
    displayName: source.displayName,
    kind: source.kind,
    bio: source.bio,
    avatarUrl: httpsUrl(source.avatarUrl),
    locationLabel: source.locationVisibility === 'public' ? source.locationLabel : null,
    website: websiteUrl ? {label: source.websiteLabel || websiteUrl, url: websiteUrl} : null,
    links: source.links
      .filter(link => link.visibility === 'public')
      .flatMap(link => {
        const url = httpsUrl(link.url)
        return url ? [{label: link.label, url}] : []
      })
      .slice(0, 20),
    indexingOptIn: source.indexingOptIn,
  }
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function structuredData(identity: PublicIdentity, canonicalUrl: string): string {
  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': identity.kind === 'organisation' || identity.kind === 'team' ? 'Organization' : 'Person',
    name: identity.displayName,
    alternateName: `@${identity.handle}`,
    url: canonicalUrl,
  }
  if (identity.bio) data.description = identity.bio
  if (identity.avatarUrl) data.image = identity.avatarUrl
  const sameAs = [...(identity.website ? [identity.website.url] : []), ...identity.links.map(l => l.url)]
  if (sameAs.length) data.sameAs = sameAs
  // A bio containing </script> must not break out of the JSON-LD block.
  return JSON.stringify(data).replaceAll('<', '\\u003c')
}

const STYLE = 'body{font-family:system-ui,sans-serif;margin:0;background:#111;color:#f5f5f5}main{max-width:36rem;margin:0 auto;padding:2.5rem 1.25rem}img{width:96px;height:96px;border-radius:50%;object-fit:cover}h1{margin:.75rem 0 .25rem}.handle{opacity:.7;margin:0}a{color:#9ecbff}ul{padding-left:1.2rem}.card{padding:1rem}'

function identityBody(identity: PublicIdentity): string {
  const links = [...(identity.website ? [identity.website] : []), ...identity.links]
  return [
    identity.avatarUrl ? `<img src="${escapeHtml(identity.avatarUrl)}" alt="">` : '',
    `<h1>${escapeHtml(identity.displayName)}</h1>`,
    `<p class="handle">@${escapeHtml(identity.handle)} on Modula</p>`,
    identity.bio ? `<p>${escapeHtml(identity.bio)}</p>` : '',
    identity.locationLabel ? `<p>${escapeHtml(identity.locationLabel)}</p>` : '',
    links.length
      ? `<ul>${links.map(l => `<li><a href="${escapeHtml(l.url)}" rel="noopener noreferrer nofollow">${escapeHtml(l.label)}</a></li>`).join('')}</ul>`
      : '',
  ].join('')
}

/** Server-rendered page. Indexing is opt-in: noindex unless the owner chose it. */
export function renderPublicIdentityPage(identity: PublicIdentity, canonicalUrl: string): string {
  const title = escapeHtml(`${identity.displayName} (@${identity.handle}) on Modula`)
  const description = escapeHtml(identity.bio || `${identity.displayName} on Modula`)
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + `<title>${title}</title><meta name="description" content="${description}">`
    + (identity.indexingOptIn ? '' : '<meta name="robots" content="noindex">')
    + `<link rel="canonical" href="${escapeHtml(canonicalUrl)}">`
    + `<meta property="og:title" content="${title}"><meta property="og:description" content="${description}">`
    + `<meta property="og:url" content="${escapeHtml(canonicalUrl)}"><meta property="og:type" content="profile">`
    + (identity.avatarUrl ? `<meta property="og:image" content="${escapeHtml(identity.avatarUrl)}">` : '')
    + `<script type="application/ld+json">${structuredData(identity, canonicalUrl)}</script>`
    + `<style>${STYLE}</style></head><body><main>${identityBody(identity)}</main></body></html>`
}

/** The one embed type in this slice: a read-only identity card. Never indexed. */
export function renderIdentityCard(identity: PublicIdentity, canonicalUrl: string): string {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="robots" content="noindex">'
    + `<title>${escapeHtml(identity.displayName)} on Modula</title><style>${STYLE}</style></head>`
    + `<body><main class="card">${identityBody(identity)}`
    + `<p><a href="${escapeHtml(canonicalUrl)}" target="_top" rel="noopener">View identity on Modula</a></p>`
    + '</main></body></html>'
}

export function renderIdentitySitemap(entries: Array<{url: string; lastModified: Date}>): string {
  const urls = entries
    .map(e => `<url><loc>${escapeHtml(e.url)}</loc><lastmod>${e.lastModified.toISOString().slice(0, 10)}</lastmod></url>`)
    .join('')
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`
}

/** Exact origin, https only (http allowed solely for localhost development). */
export function normaliseOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    const localhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
    if (url.protocol !== 'https:' && !(localhost && url.protocol === 'http:')) return null
    if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return null
    return url.origin
  } catch {
    return null
  }
}

/**
 * An iframe GET carries no Origin header in most browsers, so the
 * embedding origin is taken from Origin when present, else Referer.
 * Missing or unparsable means denied: a token copied to another site,
 * or fetched with no embedding context, serves nothing.
 */
export function embeddingOrigin(headers: {origin?: string; referer?: string}): string | null {
  if (headers.origin) return normaliseOrigin(headers.origin)
  if (!headers.referer) return null
  try {
    return normaliseOrigin(new URL(headers.referer).origin)
  } catch {
    return null
  }
}

export function hashEmbedToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}
