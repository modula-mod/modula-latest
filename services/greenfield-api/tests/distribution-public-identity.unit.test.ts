import {describe, expect, it} from 'vitest'
import {
  embeddingOrigin,
  normaliseOrigin,
  projectPublicIdentity,
  renderIdentityCard,
  renderIdentitySitemap,
  renderPublicIdentityPage,
  type PublicIdentitySource,
} from '../src/domains/distribution/public-identity.js'

const base: PublicIdentitySource = {
  handle: 'bakery',
  displayName: 'The Bakery',
  kind: 'organisation',
  bio: 'Bread in King\u2019s Lynn',
  avatarUrl: 'https://cdn.example/a.png',
  locationLabel: 'Secret home address',
  locationVisibility: 'private',
  websiteLabel: 'Site',
  websiteUrl: 'https://bakery.example',
  websiteVisibility: 'followers',
  visibility: 'public',
  teenBlocked: false,
  indexingOptIn: false,
  links: [
    {label: 'Public', url: 'https://example.com/p', visibility: 'public'},
    {label: 'Private', url: 'https://example.com/secret', visibility: 'private'},
    {label: 'Script', url: 'javascript:alert(1)', visibility: 'public'},
    {label: 'Plain', url: 'http://example.com/insecure', visibility: 'public'},
  ],
}

describe('public identity allowlist (leak tests)', () => {
  it('drops non-public location, website and links, and non-https URLs', () => {
    const identity = projectPublicIdentity(base)!
    expect(identity.locationLabel).toBeNull()
    expect(identity.website).toBeNull()
    expect(identity.links).toEqual([{label: 'Public', url: 'https://example.com/p'}])
    const html = renderPublicIdentityPage(identity, 'https://api.example/public/identities/bakery')
    for (const secret of ['Secret home address', 'bakery.example', '/secret', 'javascript:', 'insecure']) {
      expect(html).not.toContain(secret)
    }
  })

  it('extra private fields on the source can never ride along', () => {
    const dirty = {...base, email: 'leak@example.com', focusStatus: 'Do Not Disturb', actorId: 'actor-1', dateOfBirth: '1999-01-01'} as PublicIdentitySource
    const html = renderPublicIdentityPage(projectPublicIdentity(dirty)!, 'https://api.example/x')
    for (const secret of ['leak@example.com', 'Do Not Disturb', 'actor-1', '1999-01-01']) expect(html).not.toContain(secret)
    expect(Object.keys(projectPublicIdentity(dirty)!).sort()).toEqual(
      ['avatarUrl', 'bio', 'displayName', 'handle', 'indexingOptIn', 'kind', 'links', 'locationLabel', 'website'])
  })

  it('non-public and teen-blocked identities project to nothing', () => {
    for (const visibility of ['private', 'followers', 'teams']) {
      expect(projectPublicIdentity({...base, visibility})).toBeNull()
    }
    expect(projectPublicIdentity({...base, teenBlocked: true})).toBeNull()
  })

  it('indexing is opt-in; the card is never indexed', () => {
    const off = renderPublicIdentityPage(projectPublicIdentity(base)!, 'https://api.example/x')
    expect(off).toContain('content="noindex"')
    const on = renderPublicIdentityPage(projectPublicIdentity({...base, indexingOptIn: true})!, 'https://api.example/x')
    expect(on).not.toContain('noindex')
    expect(on).toContain('"@type":"Organization"')
    expect(renderIdentityCard(projectPublicIdentity({...base, indexingOptIn: true})!, 'https://api.example/x')).toContain('noindex')
  })

  it('escapes HTML and JSON-LD breakouts', () => {
    const evil = {...base, displayName: '<img src=x onerror=alert(1)>', bio: '</script><script>alert(2)</script>'}
    const html = renderPublicIdentityPage(projectPublicIdentity(evil)!, 'https://api.example/x')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('</script><script>')
    expect(html).toContain('&lt;img')
  })

  it('sitemap escapes URLs and carries only given entries', () => {
    const xml = renderIdentitySitemap([{url: 'https://api.example/public/identities/a&b', lastModified: new Date('2026-12-12T00:00:00Z')}])
    expect(xml).toContain('a&amp;b')
    expect(xml).toContain('<lastmod>2026-12-12</lastmod>')
  })
})

describe('embed origin fence', () => {
  it('accepts exact https origins only', () => {
    expect(normaliseOrigin('https://bakery.example')).toBe('https://bakery.example')
    expect(normaliseOrigin('https://bakery.example/path')).toBeNull()
    expect(normaliseOrigin('http://bakery.example')).toBeNull()
    expect(normaliseOrigin('https://user:pass@bakery.example')).toBeNull()
    expect(normaliseOrigin('http://localhost:5173')).toBe('http://localhost:5173')
    expect(normaliseOrigin('*')).toBeNull()
  })

  it('no embedding context means denied', () => {
    expect(embeddingOrigin({})).toBeNull()
    expect(embeddingOrigin({referer: 'not a url'})).toBeNull()
    expect(embeddingOrigin({referer: 'https://bakery.example/about?x=1'})).toBe('https://bakery.example')
    expect(embeddingOrigin({origin: 'https://other.example', referer: 'https://bakery.example/'})).toBe('https://other.example')
  })
})
