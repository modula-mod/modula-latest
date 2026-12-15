import {describe, expect, it} from 'vitest'
import {mapProfile, profileFieldVisible} from '../src/domains/profiles/mapper.js'

// Location/website used to ride in every profile payload whatever visibility
// the owner chose; the web client withheld the display, but the payload is
// the boundary. These pin the mapper rule the repository feeds with
// isSelf/viewerFollows (the same follow set behind isFollowing).
const now = new Date('2026-12-15T00:00:00Z')
const counts = {followers: 0, following: 0, posts: 0}

function row(locationVisibility: string, websiteVisibility: string) {
  return {
    id: 'profile-1',
    actor_id: 'actor-1',
    handle: 'someone',
    display_name: 'Someone',
    kind: 'person',
    bio: '',
    avatar_url: null,
    cover_url: null,
    cover_colour: null,
    pronouns: null,
    location_label: 'A precise place',
    location_visibility: locationVisibility,
    website_label: 'Site',
    website_url: 'https://example.com',
    website_domain: 'example.com',
    website_visibility: websiteVisibility,
    focus_status_id: 'available',
    focus_status_label: 'Available',
    focus_status_message: '',
    focus_status_updated_at: now,
    visibility: 'public',
    public_likes: false,
    module_count: 0,
    featured_module_ids: [],
    identity_claims: [],
    joined_at: now,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    version: 1,
  } as Parameters<typeof mapProfile>[0]
}

const link = (visibility: string) =>
  ({
    id: `link-${visibility}`,
    profile_id: 'profile-1',
    label: visibility,
    url: 'https://example.com',
    domain: 'example.com',
    visibility,
    sort_order: 0,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    version: 1,
  }) as Parameters<typeof mapProfile>[1][number]

describe('profile field visibility', () => {
  it('judges a field the way canView judges the identity, failing closed', () => {
    const stranger = {isSelf: false, viewerFollows: false}
    const follower = {isSelf: false, viewerFollows: true}
    const self = {isSelf: true, viewerFollows: false}
    expect(profileFieldVisible('public', stranger)).toBe(true)
    expect(profileFieldVisible('followers', stranger)).toBe(false)
    expect(profileFieldVisible('teams', stranger)).toBe(false)
    expect(profileFieldVisible('followers', follower)).toBe(true)
    expect(profileFieldVisible('teams', follower)).toBe(true)
    expect(profileFieldVisible('private', follower)).toBe(false)
    expect(profileFieldVisible('private', self)).toBe(true)
    expect(profileFieldVisible('something-new', follower)).toBe(false)
    expect(profileFieldVisible(null, stranger)).toBe(false)
  })

  it('a stranger (and the default viewer) gets no private or followers-only location/website', () => {
    for (const visibility of ['private', 'followers', 'teams']) {
      const dto = mapProfile(row(visibility, visibility), [], counts)
      expect(dto.location, visibility).toBeUndefined()
      expect(dto.website, visibility).toBeUndefined()
      expect(JSON.stringify(dto)).not.toContain('A precise place')
      expect(JSON.stringify(dto)).not.toContain('example.com')
    }
    const publicDto = mapProfile(row('public', 'public'), [], counts)
    expect(publicDto.location?.label).toBe('A precise place')
    expect(publicDto.website?.url).toBe('https://example.com')
  })

  it('a follower sees followers fields but not private ones; the owner sees their own', () => {
    const follower = mapProfile(row('followers', 'private'), [], counts, {isSelf: false, viewerFollows: true})
    expect(follower.location?.label).toBe('A precise place')
    expect(follower.website).toBeUndefined()
    const self = mapProfile(row('private', 'private'), [], counts, {isSelf: true, viewerFollows: false})
    expect(self.location?.label).toBe('A precise place')
    expect(self.website?.url).toBe('https://example.com')
  })

  it('links are filtered at the boundary too', () => {
    const links = [link('public'), link('followers'), link('private')]
    expect(mapProfile(row('public', 'public'), links, counts).links.map(l => l.visibility)).toEqual(['public'])
    expect(
      mapProfile(row('public', 'public'), links, counts, {isSelf: false, viewerFollows: true}).links.map(l => l.visibility),
    ).toEqual(['public', 'followers'])
    expect(
      mapProfile(row('public', 'public'), links, counts, {isSelf: true, viewerFollows: false}).links.map(l => l.visibility),
    ).toEqual(['public', 'followers', 'private'])
  })
})
