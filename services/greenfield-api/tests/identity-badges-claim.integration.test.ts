import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {identityBadgesForActor} from '../src/domains/identity-transfer/badges.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
const subjectActorId = `badge-claim-actor-${suffix}`
const basisActorId = `badge-claim-basis-${suffix}`
const grantorAccountId = `badge-claim-grantor-${suffix}`
const inactiveBadgeId = `badge-claim-inactive-${suffix}`
const grantedAt = new Date('2026-11-02T10:30:00.000Z')
const earnedAt = new Date('2026-11-20T09:15:00.000Z')

// Find 196: claim display from the real migration 168 rows only. Fixture
// rows are test data in a disposable database, not product content.
describeIfDb('identity badge claim display (find 196)', () => {
  let db: ModulaDb

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({
      account_id: grantorAccountId, primary_handle: `badgegrantor${suffix}`,
      status: 'active', created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('actors').values([
      {id: subjectActorId, account_id: null, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1},
      {id: basisActorId, account_id: null, kind: 'organisation', created_at: now, updated_at: now, deleted_at: null, version: 1},
    ]).execute()
    await db.insertInto('greenfield_badge_definitions').values({
      badge_id: inactiveBadgeId, label: 'Retired fixture', icon: 'rosette', kind: 'granted',
      criteria: {} as never, description: 'Inactive fixture definition.', active: false,
      created_at: now, updated_at: now,
    }).execute()
    const row = (badgeId: string, extra: Record<string, unknown>) => ({
      badge_row_id: `badge-claim-${badgeId}-${suffix}`,
      subject_actor_id: subjectActorId,
      badge_id: badgeId,
      state: 'active',
      source: 'grant',
      basis_actor_id: null,
      granted_by_account_id: null,
      evidence: {internalOnly: true} as never,
      awarded_at: grantedAt,
      revoked_at: null,
      revoke_reason: null,
      revision: 1,
      created_at: now,
      updated_at: now,
      ...extra,
    }) as never
    await db.insertInto('greenfield_identity_badges').values([
      row('founder', {granted_by_account_id: grantorAccountId}),
      row('influencer', {source: 'earned', basis_actor_id: basisActorId, awarded_at: earnedAt}),
      row('builder', {state: 'revoked', revoked_at: now, revoke_reason: 'fixture revocation'}),
      row(inactiveBadgeId, {}),
    ]).execute()
  })

  afterAll(async () => db?.destroy())

  it('carries the real claim record for a granted badge', async () => {
    const badges = await identityBadgesForActor(db, subjectActorId)
    const founder = badges.find(badge => badge.id === 'founder')
    expect(founder).toMatchObject({
      label: 'Founder',
      kind: 'granted',
      description: 'Granted by a platform operator to the founding accounts.',
      awardedAt: grantedAt.toISOString(),
      issuerLabel: 'Modula',
      status: 'active',
      expiresAt: null,
    })
  })

  it('round-trips an earned row with its current criteria', async () => {
    const badges = await identityBadgesForActor(db, subjectActorId)
    const influencer = badges.find(badge => badge.id === 'influencer')
    expect(influencer).toMatchObject({
      kind: 'earned',
      description: 'Earned by an identity with at least 10,000 followers; revoked when followers fall below 9,000.',
      awardedAt: earnedAt.toISOString(),
      issuerLabel: 'Modula',
      status: 'active',
      expiresAt: null,
    })
  })

  it('keeps revoked badges and inactive definitions absent', async () => {
    const badges = await identityBadgesForActor(db, subjectActorId)
    expect(badges.map(badge => badge.id)).toEqual(['founder', 'influencer'])
  })

  it('never publishes grantor, evidence or basis internals', async () => {
    const badges = await identityBadgesForActor(db, subjectActorId)
    expect(badges.length).toBeGreaterThan(0)
    for (const badge of badges) {
      for (const key of Object.keys(badge)) {
        expect(key.toLowerCase()).not.toContain('grantedby')
        expect(key.toLowerCase()).not.toContain('evidence')
        expect(key.toLowerCase()).not.toContain('basis')
      }
      expect(JSON.stringify(badge)).not.toContain(grantorAccountId)
      expect(JSON.stringify(badge)).not.toContain(basisActorId)
      expect(JSON.stringify(badge)).not.toContain('internalOnly')
    }
  })
})
