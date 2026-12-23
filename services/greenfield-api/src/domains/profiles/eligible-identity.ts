import {sql} from 'kysely'

/**
 * The one eligibility predicate for "this identity can actually be reached":
 * the actor is not deleted and belongs to an account whose status is active.
 * Callers pair it with their own undeleted-profile check.
 *
 * Messaging handle resolution and Discover's suggested people MUST both use
 * this. They once disagreed -- suggested listed every public undeleted
 * profile while groups required an undeleted actor on an active account --
 * so the group picker offered people group creation then refused with an
 * unnamed 404 (2026-12-17). One predicate keeps the picker and the resolver
 * from drifting apart again.
 *
 * `actorColumn` is a literal column reference from the calling query, never
 * user input.
 */
export function identityIsReachable(actorColumn: 'profiles.actor_id' | 'p.actor_id') {
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM actors AS reachable_actor
    INNER JOIN greenfield_accounts AS reachable_account
      ON reachable_account.account_id = reachable_actor.account_id
    WHERE reachable_actor.id = ${sql.ref(actorColumn)}
      AND reachable_actor.deleted_at IS NULL
      AND reachable_account.status = 'active'
  )`
}
