import {createHash} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import type {ModulaDb} from '../database/client.js'
import {isPublicRelease} from './catalogue-truth.js'
import type {GreenfieldModuleReleaseRecord} from './module-domain.js'
import {moduleError} from './module-errors.js'

/**
 * Revocation epoch for one immutable release, derived read-only from
 * the revocation facts the registry already records.
 *
 * A downloaded RN host checks an epoch on every authorisation,
 * including session renewal, so a long-lived session cannot outrun a
 * kill switch. It needs one value that changes exactly when the
 * safety facts change and never otherwise: this is the SHA-256 of
 * the canonical release state, every revocation row in scope
 * (release, module, publisher), every quarantine row for the
 * release (lifted ones included, so lifting also moves the epoch),
 * and the publisher status. No new table, no counter to keep in
 * sync, no write of any kind, and no reason or actor ever leaves
 * this service: a host needs to know that safety changed, not why
 * or who decided it.
 */

export type ReleaseRevocationStatus = {
  releaseId: string
  moduleId: string
  version: string
  releaseState: string
  revoked: boolean
  quarantined: boolean
  /** Opaque; equality is the only operation a host may perform. */
  epoch: string
}

export type RevocationFacts = {
  releaseId: string
  releaseState: string
  publisherStatus: string
  revocations: Array<{id: string; scope: string; targetId: string; createdAt: string}>
  quarantines: Array<{id: string; policyAction: string; createdAt: string; liftedAt: string | null}>
}

/** Pure so the epoch rule is testable without a database. */
export function revocationEpoch(facts: RevocationFacts): string {
  const byId = <T extends {id: string}>(rows: T[]) => [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return createHash('sha256').update(canonicalJsonStringify({
    v: 1,
    releaseId: facts.releaseId,
    releaseState: facts.releaseState,
    publisherStatus: facts.publisherStatus,
    revocations: byId(facts.revocations),
    quarantines: byId(facts.quarantines),
  })).digest('hex')
}

export class GreenfieldReleaseRevocationService {
  constructor(private readonly db: ModulaDb) {}

  async forRelease(release: Pick<GreenfieldModuleReleaseRecord, 'releaseId' | 'moduleId' | 'version' | 'publisherId' | 'releaseState'>): Promise<ReleaseRevocationStatus> {
    const [publisher, revocations, quarantines] = await Promise.all([
      this.db.selectFrom('greenfield_publishers').select(['status']).where('publisher_id', '=', release.publisherId).executeTakeFirst(),
      this.db.selectFrom('greenfield_module_revocations')
        .select(['revocation_id', 'scope', 'target_id', 'created_at'])
        .where(eb => eb.or([
          eb.and([eb('scope', '=', 'release'), eb('target_id', '=', release.releaseId)]),
          eb.and([eb('scope', '=', 'module'), eb('target_id', '=', release.moduleId)]),
          eb.and([eb('scope', '=', 'publisher'), eb('target_id', '=', release.publisherId)]),
        ]))
        .execute(),
      this.db.selectFrom('greenfield_module_quarantines')
        .select(['quarantine_id', 'policy_action', 'created_at', 'lifted_at'])
        .where('release_id', '=', release.releaseId)
        .execute(),
    ])
    const facts: RevocationFacts = {
      releaseId: release.releaseId,
      releaseState: release.releaseState,
      publisherStatus: publisher?.status ?? 'unknown',
      revocations: revocations.map(row => ({
        id: row.revocation_id, scope: row.scope, targetId: row.target_id,
        createdAt: new Date(row.created_at).toISOString(),
      })),
      quarantines: quarantines.map(row => ({
        id: row.quarantine_id, policyAction: row.policy_action,
        createdAt: new Date(row.created_at).toISOString(),
        liftedAt: row.lifted_at ? new Date(row.lifted_at).toISOString() : null,
      })),
    }
    return {
      releaseId: release.releaseId,
      moduleId: release.moduleId,
      version: release.version,
      releaseState: release.releaseState,
      revoked: release.releaseState === 'revoked' || revocations.length > 0,
      quarantined: release.releaseState === 'quarantined' || quarantines.some(row => !row.lifted_at),
      epoch: revocationEpoch(facts),
    }
  }

  /**
   * The poll a host makes for a release it already holds. Only a
   * release that actually published answers: hiding a revocation
   * would be the opposite of truth, and answering for drafts would
   * leak unpublished work to anyone holding an id.
   */
  async poll(releaseId: string): Promise<ReleaseRevocationStatus> {
    const row = await this.db.selectFrom('greenfield_module_releases')
      .select(['release_id', 'module_id', 'version', 'publisher_id', 'release_state', 'published_at'])
      .where('release_id', '=', releaseId)
      .executeTakeFirst()
    if (!row || !isPublicRelease({releaseState: row.release_state, publishedAt: row.published_at})) {
      throw moduleError('NOT_FOUND', 'Module release not found')
    }
    return this.forRelease({
      releaseId: row.release_id, moduleId: row.module_id, version: row.version,
      publisherId: row.publisher_id, releaseState: row.release_state,
    })
  }
}
