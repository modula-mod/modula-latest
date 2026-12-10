import {sql, type Kysely} from 'kysely'
import {createDb} from '../../src/database/client.js'
import type {Database} from '../../src/database/types.js'

export async function authorizeFirstPartyPublisherFixture(
  db: Kysely<Database>,
  publisherId: string,
  displayName: string,
  namespace: string,
  trustAuthorityUrl = process.env.MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL,
) {
  const now = new Date()
  await db.insertInto('greenfield_publishers').values({
    publisher_id: publisherId,
    display_name: displayName,
    website: null,
    status: 'verified',
    trust_level: 'firstParty',
    created_at: now,
    updated_at: now,
    verified_at: now,
    suspended_at: null,
    revoked_at: null,
  }).onConflict(oc => oc.column('publisher_id').doUpdateSet({
    display_name: displayName,
    status: 'verified',
    trust_level: 'firstParty',
    updated_at: now,
    verified_at: now,
    suspended_at: null,
    revoked_at: null,
  })).execute()

  const existingNamespace = await db.selectFrom('greenfield_publisher_namespaces')
    .select(['publisher_id', 'verified_at', 'revoked_at'])
    .where('namespace', '=', namespace)
    .executeTakeFirst()
  if (existingNamespace && existingNamespace.publisher_id !== publisherId) {
    throw new Error(`Fixture namespace ${namespace} is already owned by ${existingNamespace.publisher_id}`)
  }
  if (existingNamespace?.verified_at && !existingNamespace.revoked_at) return
  if (!existingNamespace) {
    await db.insertInto('greenfield_publisher_namespaces').values({
      namespace,
      publisher_id: publisherId,
      verification_method: 'testFixturePolicy',
      verification_evidence: {fixture: 'module-platform-02', productionApproval: false},
      verified_at: null,
      revoked_at: null,
      created_at: now,
    }).execute()
  }
  const authorityUrl = trustAuthorityUrl
  if (!authorityUrl) throw new Error('MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL is required for namespace fixture review')
  const authorityRole = new URL(authorityUrl).username
  const actor = await db.selectFrom('greenfield_publisher_release_authority_principals')
    .select('account_id').where('database_role', '=', authorityRole)
    .where('authority', '=', 'PUBLISHER_TRUST_AUTHORITY').where('active', '=', true)
    .executeTakeFirstOrThrow()
  const authorityDb = createDb(authorityUrl, undefined, {max: 1, applicationName: 'test-namespace-verifier'})
  try {
    await sql`SELECT public.greenfield_namespace_authority_verify(${actor.account_id}, ${namespace},
      'Disposable module fixture namespace review')`.execute(authorityDb)
  } finally {
    await authorityDb.destroy()
  }
}
