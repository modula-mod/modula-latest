import type {IdentityAboutDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {ProfileRepository} from './repository.js'

/**
 * Find 408: About this identity, coarse transparency first.
 *
 * The question this answers is "who am I looking at, and why does it
 * carry the marks it carries?" -- and nothing else. So:
 *
 * - The viewer rule is the identity's own. This resolves through
 *   ProfileRepository.resolveByHandle, so a private identity, a
 *   followers-only identity the viewer does not follow, and an identity
 *   blocked in either direction answer exactly as the identity page
 *   does. Transparency never becomes a side door into a private person.
 * - Dates are months. The day somebody joined, or the day they changed
 *   their handle, is correlation material and helps nobody judge an
 *   identity.
 * - Former handles are never named. A count and a month say "this name
 *   is new" without handing a stalker, or anybody a person renamed
 *   themselves to get away from, the old name. The full history stays
 *   where it already was: the account's own, behind its own session.
 * - No location at any grain, no contact detail, no account id, no
 *   focus, no counts of people. A location label a person chose to show
 *   on their identity is already on their identity; repeating it in a
 *   transparency record would turn a choice into a dossier.
 * - Verification is the identity verification and its basis. Premium
 *   and every subscription are absent on purpose: premium never grants
 *   verification and verification is never sold, so a paid tier has no
 *   place in the record that explains a trust mark.
 * - Affiliations are only the rows the profile DTO already carries,
 *   which are only the rows that pass the full public display rule
 *   (active, not hidden by the person, page owner organisation-
 *   verified), each named with that basis.
 */
export class IdentityAboutService {
  private readonly profiles: ProfileRepository

  constructor(private readonly db: ModulaDb) {
    this.profiles = new ProfileRepository(db)
  }

  async about(
    handle: string,
    viewerActorId: string | null,
  ): Promise<{status: 'ok'; about: IdentityAboutDto} | {status: 'missing'} | {status: 'not-visible'}> {
    const resolved = await this.profiles.resolveByHandle(handle, viewerActorId)
    if (resolved.status !== 'ok') return resolved
    const profile = resolved.profile

    const actor = await this.db
      .selectFrom('actors')
      .select(['id', 'account_id'])
      .where('id', '=', profile.actorId)
      .executeTakeFirst()
    const accountId = actor?.account_id ?? null

    const verified = profile.verificationStatus === 'verified' && Boolean(profile.verifiedType)
    return {
      status: 'ok',
      about: {
        handle: profile.handle,
        displayName: profile.displayName,
        kind: profile.kind,
        joinedMonth: profile.joinedAt.slice(0, 7),
        verification: {
          status: verified ? 'verified' : 'unverified',
          type: verified ? profile.verifiedType ?? null : null,
          basis: verified && accountId ? await this.verificationBasis(accountId) : null,
        },
        ...(profile.page
          ? {page: {category: profile.page.category, verifiedOrganisation: profile.page.verifiedOrganisation}}
          : {}),
        affiliations: (profile.affiliations ?? []).map(row => ({
          pageHandle: row.pageHandle,
          pageDisplayName: row.pageDisplayName,
          title: row.title,
          basis: 'dual_consent_verified_organisation' as const,
        })),
        handleHistory: await this.handleHistory(accountId, profile.handle),
      },
    }
  }

  /**
   * The recorded basis of a live verification, or null when the record
   * carries none. Status and type come from the public projection (which
   * already applies the feature gate, the reverification date and the
   * live-grant rule), so this only explains a mark that is really
   * showing; it can never resurrect one that is not.
   */
  private async verificationBasis(accountId: string): Promise<IdentityAboutDto['verification']['basis']> {
    const row = await this.db
      .selectFrom('greenfield_verification_statuses')
      .select(['verified_via', 'verified_by_org_id'])
      .where('account_id', '=', accountId)
      .where('state', '=', 'verified')
      .executeTakeFirst()
    if (!row?.verified_via) return null
    if (row.verified_via === 'application') return {via: 'application'}
    const org = row.verified_by_org_id
      ? await this.db
          .selectFrom('greenfield_trusted_verifier_orgs')
          .select('name')
          .where('org_id', '=', row.verified_by_org_id)
          .executeTakeFirst()
      : undefined
    return {via: 'trusted_verifier', verifierName: org?.name ?? null}
  }

  /**
   * Handle changes are recorded for an account's primary identity only.
   * A secondary identity therefore says so rather than claiming a clean
   * zero it cannot prove. Only the count and the last month leave here;
   * the handles themselves are not even selected.
   */
  private async handleHistory(accountId: string | null, handle: string): Promise<IdentityAboutDto['handleHistory']> {
    if (!accountId) return {recorded: false}
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select('primary_handle')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!account || account.primary_handle.toLowerCase() !== handle.toLowerCase()) return {recorded: false}
    const rows = await this.db
      .selectFrom('greenfield_handle_history')
      .select('created_at')
      .where('account_id', '=', accountId)
      .where('action', '=', 'changed')
      .orderBy('created_at', 'desc')
      .execute()
    return {
      recorded: true,
      changes: rows.length,
      lastChangedMonth: rows[0] ? rows[0].created_at.toISOString().slice(0, 7) : null,
    }
  }
}
