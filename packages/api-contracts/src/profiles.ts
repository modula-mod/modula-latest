export type ProfileKind =
  | 'person'
  | 'creator'
  | 'professional'
  | 'organisation'
  | 'team'

export type ProfileVisibility = 'public' | 'followers' | 'teams' | 'private'

export type PublicVerificationType = 'person' | 'notable_person' | 'organization' | 'public_body' | 'official_module_developer'
export type PublicVerificationMark = 'blue_identity_seal' | 'ink_squircle' | 'slate_hexagon' | 'developer_seal'
export type PublicPremiumTier = 'core' | 'plus' | 'horizon' | 'horizon_plus' | 'studio'
export type PublicIdentitySummary = {
  schemaVersion: 1
  verification: {status: 'unverified' | 'verified'; type: PublicVerificationType | null; mark: PublicVerificationMark | null}
  membership: {tier: PublicPremiumTier; status: 'core' | 'active' | 'grace' | 'expired' | 'revoked' | 'downgraded'; badgeVisible: boolean; mark: 'modula_unit' | null}
  /** P19: trusted-verifier organisation this account owns, if any (scalloped badge while active). */
  trustedVerifier?: {orgId: string; name: string; mark: 'trusted_verifier_scallop' | null; status: 'active' | 'suspended'} | null
  /** P19: paid verified tier subscription badge. Independent of identity verification. */
  paidVerification?: {active: boolean; mark: 'paid_verified_check' | null; impersonationMonitoring: boolean} | null
}

export type ProfileFocusStatus = {
  id: string
  label: string
  message: string
  updatedAt: string
}

export type ProfileLink = {
  id: string
  label: string
  url: string
  domain: string
  visibility: ProfileVisibility
}

export type ProfileLocation = {
  label: string
  visibility: ProfileVisibility
}

export type ProfileTabBuiltinKey = 'posts' | 'media' | 'pictures' | 'video' | 'modules' | 'saved'

export type ProfileTabKind = 'builtin' | 'collection' | 'module' | 'feed' | 'link'

/**
 * One entry of a profile's tab strip (DESIGN.md §10). Built-ins carry a
 * `builtinKey`; custom tabs carry a per-kind `target` (collection tabs:
 * `{collectionId, collectionName}`, feed tabs: `{feedId, feedTitle}`,
 * module tabs: `{moduleId}`, link tabs: `{url}`; an unresolved fork target
 * adds `unresolved: true`). Hidden tabs are present only for the owner.
 */
export type ProfileTabDto = {
  id: string
  kind: ProfileTabKind
  builtinKey: ProfileTabBuiltinKey | null
  title: string
  icon: string | null
  target: Record<string, unknown>
  position: number
  hidden: boolean
  version: number
  createdAt: string
  updatedAt: string
}

/** One profile badge (Identity Transfer + Badges design section 7): a server-owned identity fact, actor-keyed. Distinct from the P19 publicIdentity block. Find 196 adds the claim record additively: description is the definition's current criteria, awardedAt the award row's time, expiresAt null because no expiry is stored. Optional so older payloads and fixtures stay valid; absence must never be filled with invented values. A badge record is not identity verification. */
export type ProfileBadgeDto = {
  id: string
  label: string
  icon: string
  kind: 'granted' | 'earned'
  description?: string
  awardedAt?: string
  issuerLabel?: string
  status?: 'active'
  expiresAt?: string | null
}

/** Company Pages (design section 1.3): present only when the identity has a page record. `verifiedOrganisation` is derived at read time from the current owner's P19 organisation verification — never stored. `teamCount` counts only publicly displayed affiliations (section 2.3 display rule). */
export type ProfilePageDto = {
  category: string
  about?: string
  links: {label: string; url: string}[]
  verifiedOrganisation: boolean
  teamCount: number
}

/** One publicly displayable affiliation (design sections 1.3/2.4): the DTO carries only rows that pass the full display rule (active, not hidden on the person's side, page owner organisation-verified). The same rows feed post/comment bylines and search. */
export type ProfileAffiliationDto = {pageActorId: string; pageHandle: string; pageDisplayName: string; title: string}

/** Find 423: a self-declared fan/parody label. A declaration only — never verification, never sold, and never a shield against impersonation reports or moderation. */
export type DeclaredIdentityLabelDto = {label: 'fan' | 'parody'; subject: string | null; declaredAt: string}

export type ModulaProfileDto = {
  id: string
  /**
   * The actor id for this profile (actor-<accountId>). A DIFFERENT id
   * space from `id`, which is the profile id (profile-<accountId>).
   * Anything keyed on authorship -- posts, follows, custom-feed
   * `profiles` rules -- must use the actor id, never the profile id.
   */
  actorId: string
  handle: string
  displayName: string
  kind: ProfileKind
  avatarUri?: string
  coverUri?: string
  coverColour?: string
  bio: string
  pronouns?: string
  location?: ProfileLocation
  website?: ProfileLink
  followerCount: number
  followingCount: number
  moduleCount: number
  postCount: number
  joinedAt: string
  focusStatus: ProfileFocusStatus
  identityClaims: Array<Record<string, unknown>>
  links: ProfileLink[]
  featuredModuleIds: string[]
  visibility: ProfileVisibility
  isFollowing: boolean
  followsViewer: boolean
  version?: number
  /** Modula Premium tier while entitled (active or grace); null for Core. */
  premiumTier?: 'plus' | 'horizon' | 'horizon_plus' | 'studio' | null
  /** Premium tenure start, never reset. Null unless premiumTier is set. */
  premiumSince?: string | null
  /** Verification mark, independent of billing and never purchasable. */
  verifiedType?: PublicVerificationType | null
  /** verifiedType !== null. */
  isVerified?: boolean
  /** Server-authoritative identity summary. Additive for older clients. */
  publicIdentity?: PublicIdentitySummary
  premiumBadgeVisible?: boolean
  verificationStatus?: 'unverified' | 'verified'
  /**
   * Profile Replies shelf (SERVER-REQUIREMENTS §5.1). Always enabled once the
   * listing exists. `count` is the author's replies on public, non-deleted
   * posts; the list itself applies full per-post visibility, so it may be
   * shorter than the count for a viewer who cannot see some parent posts.
   */
  replies?: {enabled: boolean; count?: number}
  /**
   * Profile Likes shelf (SERVER-REQUIREMENTS §5.2). Present only when the
   * owner opted in (`public` true, with `count`) or when the viewer is the
   * owner (`public` false, no count). Never carries a count when public is
   * false. Omitted for other viewers while likes are private.
   */
  likes?: {enabled: boolean; public: boolean; count?: number}
  /**
   * P1 LIVE badge: the id of the account's currently-live stream, or null
   * when not live. The native app renders the LIVE ring from this.
   */
  liveStreamId?: string | null
  /**
   * Custom profile tabs (§10): the owner's ordered tab set. Hidden tabs are
   * excluded unless the viewer is the owner. Additive — older servers omit
   * the field and clients fall back to the canonical built-ins.
   */
  tabs?: ProfileTabDto[]
  /**
   * Profile badges (design section 7): active badge rows of the profile's
   * actor. Additive — older servers omit the field. Never part of the
   * P19 publicIdentity block.
   */
  badges?: ProfileBadgeDto[]
  /** Company Pages page block (section 1.3). Present only for identities with a page record. Search results render the category + "Page" kind from this block. Additive. */
  page?: ProfilePageDto
  /** Publicly displayable affiliations of this identity (section 2.4), present only when at least one row passes the display rule. Additive. */
  affiliations?: ProfileAffiliationDto[]
  /** Find 423 declared fan/parody label, present only while declared. Carried wherever the identity DTO feeds a byline. Additive. */
  declaredLabel?: DeclaredIdentityLabelDto
}

/**
 * Find 408: About this identity, coarse transparency only
 * (GET /v1/identities/:handle/about). The same viewer rule as the
 * identity itself decides whether this answers at all. Dates are months,
 * former handles are never named (a count and a month are the most a
 * stranger learns), and there is no location, no contact detail, no
 * account id and no subscription in here: premium is not verification,
 * and verification is never sold, so only the identity verification
 * itself and its basis appear.
 */
export type IdentityAboutDto = {
  handle: string
  displayName: string
  /** The identity's own kind, as its page already shows it. */
  kind: ProfileKind
  /** YYYY-MM. Coarse on purpose: the day somebody joined is nobody's business. */
  joinedMonth: string
  verification: {
    status: 'unverified' | 'verified'
    type: PublicVerificationType | null
    /**
     * How a verified identity was verified: an application Modula
     * reviewed, or a named trusted verifier. Null while unverified, and
     * null when the record predates a recorded basis -- never guessed.
     */
    basis: {via: 'application'} | {via: 'trusted_verifier'; verifierName: string | null} | null
  }
  /** Present only for a page identity. verifiedOrganisation is derived live from the current owner's organisation verification. */
  page?: {category: string; verifiedOrganisation: boolean}
  /** Only affiliations that pass the full public display rule: active, not hidden by the person, and the page owner organisation-verified. */
  affiliations: Array<{pageHandle: string; pageDisplayName: string; title: string; basis: 'dual_consent_verified_organisation'}>
  handleHistory:
    | {recorded: true; changes: number; lastChangedMonth: string | null}
    /** Secondary identities have no handle-change record yet; that is said, not rounded down to zero changes. */
    | {recorded: false}
}

/**
 * Actor identity and ownership fields are never accepted here — the profile
 * to patch is always resolved from the authenticated session.
 */
export type PatchProfileInput = {
  displayName?: string
  bio?: string
  pronouns?: string
  avatarUri?: string
  coverUri?: string
  coverColour?: string
  location?: ProfileLocation
  website?: {label: string; url: string; domain: string; visibility: ProfileVisibility}
  visibility?: ProfileVisibility
  focusStatus?: {id: string; label: string; message: string}
  expectedVersion: number
}

/**
 * Identity media (188): one picture or cover an identity has used, still,
 * GIF or short video. Dedicated history, never a post. `url` is the
 * original bytes (animated for a GIF, the clip for a video);
 * `thumbnailUrl` / `previewUrl` are still JPEG derivatives when they
 * exist. The profile DTO's avatarUri / coverUri always stay a still, so
 * old clients never receive an animation they cannot render. Visibility
 * inherits the profile's viewer rule and blocks; external-URL identities
 * have no items.
 */
export type IdentityMediaKind = 'avatar' | 'cover'
export type IdentityMediaReactionType = 'like' | 'love' | 'celebrate' | 'insightful' | 'support' | 'funny'
export type IdentityMediaItemDto = {
  id: string
  profileId: string
  kind: IdentityMediaKind
  attachmentId: string
  mediaKind: 'image' | 'video'
  mimeType: string
  url: string
  thumbnailUrl?: string
  previewUrl?: string
  width?: number
  height?: number
  durationSeconds?: number
  altText?: string
  isCurrent: boolean
  createdAt: string
  reactionCount: number
  commentCount: number
  viewerReaction: IdentityMediaReactionType | null
  viewerSaved: boolean
  canComment: boolean
}

/** Flat v1 comment on an identity-media item. `author.id` is the author's profile id. Comment notifications are out of v1. */
export type IdentityMediaCommentDto = {
  id: string
  itemId: string
  author: {id: string; handle: string; displayName: string; avatarUri?: string}
  text: string
  createdAt: string
  canDelete: boolean
}
