import type {DeclaredIdentityLabelDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'

/** Declared labels for bylines/identity DTOs, batched like affiliations. */
export async function declaredLabelsForActors(db: ModulaDb, actorIds: string[]): Promise<Map<string, DeclaredIdentityLabelDto>> {
  const result = new Map<string, DeclaredIdentityLabelDto>()
  if (actorIds.length === 0) return result
  const rows = await db.selectFrom('greenfield_declared_identity_labels').selectAll()
    .where('actor_id', 'in', [...new Set(actorIds)]).execute()
  for (const row of rows) {
    result.set(row.actor_id, {label: row.label, subject: row.subject, declaredAt: row.declared_at.toISOString()})
  }
  return result
}

