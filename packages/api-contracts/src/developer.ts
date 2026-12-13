export type DeveloperProgrammeState = 'NOT_ENROLLED' | 'PENDING' | 'ACTIVE' | 'PAST_DUE' | 'SUSPENDED' | 'TERMINATED'
/** Developer product kinds: the registry kinds plus the three developer aliases. Migration 172 added panel/extension to the DB; this list is the one code copy. */
export const DEVELOPER_PRODUCT_KINDS = [
  'module', 'addon', 'plugin', 'function', 'tool', 'widget', 'connector',
  'backend-service', 'backend-engine', 'game-module', 'service', 'engine',
  'game', 'integration', 'theme', 'panel', 'extension',
] as const
export type DeveloperProductKind = (typeof DEVELOPER_PRODUCT_KINDS)[number]
export type DeveloperProductVisibility = 'PRIVATE' | 'INTERNAL' | 'UNLISTED' | 'BETA' | 'PUBLIC'
export type DeveloperReleaseChannel = 'DEVELOPMENT' | 'INTERNAL' | 'ALPHA' | 'BETA' | 'RC' | 'STABLE'
export type DeveloperReviewState = 'DRAFT' | 'SUBMITTED' | 'AUTOMATED_REVIEW' | 'MANUAL_REVIEW' | 'CHANGES_REQUIRED' | 'APPROVED' | 'REJECTED' | 'PUBLISHED' | 'SUSPENDED' | 'REMOVED'

export type DeveloperProfileDto = {
  accountId: string
  displayName: string
  biography: string
  website: string | null
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED'
  createdAt: string
  updatedAt: string
}

export type DeveloperOrganisationDto = {
  organisationId: string
  slug: string
  displayName: string
  role: 'OWNER' | 'ADMIN' | 'DESIGNER' | 'DEVELOPER' | 'RELEASE_MANAGER' | 'VIEWER'
  state: 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'REMOVED'
}

export type DeveloperProductDto = {
  productId: string
  publisherId: string
  ownerAccountId: string | null
  ownerOrganisationId: string | null
  kind: DeveloperProductKind
  displayName: string
  description: string
  visibility: DeveloperProductVisibility
  state: 'DRAFT' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED'
  createdAt: string
  updatedAt: string
}

export type DeveloperOrganisationRole = 'OWNER' | 'ADMIN' | 'DESIGNER' | 'DEVELOPER' | 'RELEASE_MANAGER' | 'VIEWER'
export type DeveloperPublisherStatus = 'pending' | 'verified' | 'suspended' | 'revoked'
export type DeveloperPublisherTrustLevel = 'firstParty' | 'verifiedPublisher' | 'reviewedCommunity' | 'untrustedManifest'

/** Admin list surface (Builder Programme step 3): one row per programme enrolment. */
export type AdminProgrammeEnrolmentDto = {
  programmeMembershipId: string
  accountId: string | null
  organisationId: string | null
  state: DeveloperProgrammeState
  stateReason: string | null
  startedAt: string | null
  endedAt: string | null
  createdAt: string
  updatedAt: string
}

/** Admin list surface: one row per organisation, with member counts and the distinct ACTIVE roles. */
export type AdminOrganisationDto = {
  organisationId: string
  slug: string
  displayName: string
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED'
  createdByAccountId: string
  memberCount: number
  invitedMemberCount: number
  roles: DeveloperOrganisationRole[]
  createdAt: string
  updatedAt: string
}

/** Admin list surface: one row per publisher, with namespaces and owners. */
export type AdminPublisherDto = {
  publisherId: string
  displayName: string
  website: string | null
  status: DeveloperPublisherStatus
  trustLevel: DeveloperPublisherTrustLevel
  verifiedAt: string | null
  suspendedAt: string | null
  revokedAt: string | null
  namespaces: {namespace: string; verified: boolean}[]
  owners: {ownerType: 'ACCOUNT' | 'ORGANISATION' | 'IDENTITY'; accountId: string | null; organisationId: string | null; actorId?: string | null}[]
  createdAt: string
  updatedAt: string
}

/** Builder Programme step 2: one owner link on a publisher (admin-linked, never self-created). */
export type DeveloperPublisherOwnerDto = {
  publisherOwnerId: string
  publisherId: string
  ownerType: 'ACCOUNT' | 'ORGANISATION' | 'IDENTITY'
  accountId: string | null
  organisationId: string | null
  actorId?: string | null
  createdAt: string
}

export type DeveloperBoardDto = {
  profile: DeveloperProfileDto | null
  organisations: DeveloperOrganisationDto[]
  programme: {state: DeveloperProgrammeState; stateReason: string | null} | null
  products: DeveloperProductDto[]
  counts: {products: number; builds: number; releases: number; testers: number; pendingReviews: number}
}

/** Builder Programme step 6: an install code — the plaintext is returned only at issue, never in a list. */
export type InstallCodeDto = {
  installCodeId: string
  productId: string
  developerReleaseId: string | null
  code: string
  maxUses: number
  uses: number
  maxAccounts: number | null
  expiresAt: string
  revokedAt: string | null
  createdByAccountId: string
  createdAt: string
  updatedAt: string
}

/** Builder Programme step 6: an install code as listed (owner + admin lists) — no plaintext, with derived status. */
export type InstallCodeSummaryDto = {
  installCodeId: string
  productId: string
  developerReleaseId: string | null
  status: 'active' | 'revoked' | 'expired' | 'exhausted'
  maxUses: number
  uses: number
  maxAccounts: number | null
  expiresAt: string
  revokedAt: string | null
  createdByAccountId: string
  createdAt: string
  updatedAt: string
}

/** Builder Programme step 6: one account's grant from redeeming a code. Step 7 invitations reuse this table with source 'invitation'. */
export type InstallGrantDto = {
  grantId: string
  installCodeId: string
  productId: string
  developerReleaseId: string | null
  accountId: string
  source: 'code' | 'invitation'
  grantedAt: string
  redeemedAt: string
}
