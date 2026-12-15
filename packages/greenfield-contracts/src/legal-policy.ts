/**
 * DRAFT legal copy for modula.digital/privacy and /terms.
 * Not reviewed by counsel and not yet in effect. Keep statements factual:
 * every practice described here must match what the product actually does.
 */
export type LegalSection = {heading: string; paragraphs: string[]}
export type LegalDocument = {
  id: 'privacy' | 'terms'
  title: string
  status: 'DRAFT' | 'FINAL'
  lastUpdated: string
  summary: string
  sections: LegalSection[]
}

export const LEGAL_CONTACT = {
  privacy: 'privacy@modula.digital',
  support: 'support@modula.digital',
} as const

export const PRIVACY_DRAFT: LegalDocument = {
  id: 'privacy',
  title: 'Privacy Policy',
  status: 'DRAFT',
  lastUpdated: '2026-10-03',
  summary:
    'This is a draft. It describes how Modula handles your information today, but it has not been reviewed by counsel and is not yet in effect.',
  sections: [
    {
      heading: 'What we collect',
      paragraphs: [
        'Account details you give us: your email address, username, display name, profile photo and any profile fields you fill in.',
        'What you create: posts, comments, stories, messages, collections, drafts you sync and files you upload.',
        'Sign-in and security data: session records (device type, app version, approximate time of last use), passkeys and authenticator setup, and security events such as password changes.',
        'Support requests: what you write to us and, only if you choose to attach it, basic diagnostics such as app version and device model.',
      ],
    },
    {
      heading: 'What we don’t do',
      paragraphs: [
        'We don’t sell your personal information and we don’t show third-party advertising.',
        'We don’t record impressions or who viewed your profile. Creator insights count only interactions such as likes, comments, shares, saves, follows and story views.',
        'Photos you upload from the iPhone app are re-encoded so location and camera details stay on your device, unless you turn on “Keep original file data”.',
      ],
    },
    {
      heading: 'How we use it',
      paragraphs: [
        'To run Modula: showing your content to the audience you chose, delivering messages and notifications, and keeping your account secure.',
        'To send email you asked for, such as sign-in codes, security alerts and, if you turn them on, weekly or morning digests.',
        'To answer support requests and to investigate reports of abuse.',
      ],
    },
    {
      heading: 'Your choices',
      paragraphs: [
        'Export: download a copy of your data from Settings → Data & Storage → Export.',
        'Delete: schedule deletion from Settings → Account → Delete Account. Deletion waits 7 days so you can change your mind; you can cancel any time before then.',
        'Notifications and digests: choose which notifications are created and whether digests are emailed from Settings → Notifications.',
      ],
    },
    {
      heading: 'Retention',
      paragraphs: [
        'We keep your information while your account is open. After deletion completes, your content and profile are removed. Records we must keep by law, such as payment records if payments are ever introduced, are kept only as long as required.',
      ],
    },
    {
      heading: 'Contact',
      paragraphs: [`Questions about privacy: ${LEGAL_CONTACT.privacy}. Everything else: ${LEGAL_CONTACT.support}.`],
    },
  ],
}

export const TERMS_DRAFT: LegalDocument = {
  id: 'terms',
  title: 'Terms of Service',
  status: 'DRAFT',
  lastUpdated: '2026-10-03',
  summary:
    'This is a draft of the terms for using Modula. It has not been reviewed by counsel and is not yet in effect.',
  sections: [
    {
      heading: 'Using Modula',
      paragraphs: [
        'You need an account to post, message or install modules. Keep your sign-in details secure; you’re responsible for activity on your account.',
        'Don’t use Modula to break the law, harass people, share content you don’t have the right to share, or interfere with the service.',
      ],
    },
    {
      heading: 'Your content',
      paragraphs: [
        'You own what you post. You give Modula permission to store, display and deliver it to the audience you choose, only as needed to run the service.',
        'You can delete your posts at any time, and you can delete your account with a 7-day grace period.',
      ],
    },
    {
      heading: 'Modules',
      paragraphs: [
        'Modules can be built by Modula or by others. A module only gets the permissions you grant when you install it, and you can remove it at any time.',
      ],
    },
    {
      heading: 'Payments',
      paragraphs: [
        'Modula does not take payments or pay creators today. If that changes, these terms will be updated before any charge or payout happens.',
      ],
    },
    {
      heading: 'Safety and enforcement',
      paragraphs: [
        'You can report posts and profiles from their menu. We may remove content or restrict accounts that break these terms, and we’ll tell you when we do unless the law or safety prevents it.',
      ],
    },
    {
      heading: 'Contact',
      paragraphs: [`Questions about these terms: ${LEGAL_CONTACT.support}.`],
    },
  ],
}

/**
 * Public policy changelog (Matei's idea Modula 24, 2026-12-12): rules are
 * versioned like features, so a change is a new immutable entry here, never
 * an edit to a version people have already seen.
 *
 * Honesty rules, enforced by validatePolicyRegistry and its tests:
 * - The only versions that exist today are the two 2026-10-03 drafts above.
 *   They are recorded as drafts, with no announced/effective date, because
 *   they have not been reviewed by counsel and are not in effect. Nothing
 *   in this file may present a draft as in force.
 * - A version may only be marked announced/effective/superseded with the
 *   real dates for that state, and a declared notice period must actually
 *   fit between announcement and effect.
 * - At most one version of a document is effective at a time.
 * Adding a real version is a deliberate code change through review; there
 * is intentionally no admin endpoint that can rewrite policy history.
 */
export type PolicyVersionStatus = 'draft' | 'announced' | 'effective' | 'superseded'

export type PolicyDocumentVersion = {
  documentId: LegalDocument['id']
  /** Stable, never reused. Drafts are named as drafts, not as "v1". */
  version: string
  status: PolicyVersionStatus
  /** Date the text was last updated (YYYY-MM-DD). */
  updatedAt: string
  announcedAt: string | null
  effectiveAt: string | null
  supersededAt: string | null
  /** Notice promised before this version takes effect, if any was promised. */
  noticeDays: number | null
  /** Plain-language summary of what changed, written when the version is added. */
  changeSummary: string
  document: LegalDocument
}

const draftEntry = (document: LegalDocument): PolicyDocumentVersion => ({
  documentId: document.id,
  version: `draft-${document.lastUpdated}`,
  status: 'draft',
  updatedAt: document.lastUpdated,
  announcedAt: null,
  effectiveAt: null,
  supersededAt: null,
  noticeDays: null,
  changeSummary:
    'First version recorded in the public policy changelog. It is a draft: not reviewed by counsel and not in effect.',
  document,
})

export const POLICY_VERSIONS: readonly PolicyDocumentVersion[] = [
  draftEntry(PRIVACY_DRAFT),
  draftEntry(TERMS_DRAFT),
]

const DAY_MS = 24 * 60 * 60 * 1000

function parseDay(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const time = Date.parse(`${value}T00:00:00.000Z`)
  // Reject impossible dates that Date.parse would roll over (2026-02-31).
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value) return null
  return time
}

/** Returns every problem found; an empty list means the registry is sound. */
export function validatePolicyRegistry(
  versions: readonly PolicyDocumentVersion[],
): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  const effectiveByDocument = new Map<string, number>()
  for (const entry of versions) {
    const key = `${entry.documentId}@${entry.version}`
    if (seen.has(key)) problems.push(`${key}: duplicate version`)
    seen.add(key)
    if (entry.document.id !== entry.documentId) {
      problems.push(`${key}: document id does not match the entry`)
    }
    if (!entry.changeSummary.trim()) problems.push(`${key}: change summary is empty`)
    if (entry.document.sections.length === 0) problems.push(`${key}: no sections`)
    const headings = entry.document.sections.map(section => section.heading)
    if (new Set(headings).size !== headings.length) {
      problems.push(`${key}: duplicate section heading`)
    }
    for (const section of entry.document.sections) {
      if (section.paragraphs.length === 0 || section.paragraphs.some(p => !p.trim())) {
        problems.push(`${key}: section "${section.heading}" has an empty paragraph`)
      }
    }
    const updated = parseDay(entry.updatedAt)
    if (updated === null) problems.push(`${key}: updatedAt is not a real YYYY-MM-DD date`)
    const announced = entry.announcedAt === null ? null : parseDay(entry.announcedAt)
    const effective = entry.effectiveAt === null ? null : parseDay(entry.effectiveAt)
    const superseded = entry.supersededAt === null ? null : parseDay(entry.supersededAt)
    if (entry.announcedAt !== null && announced === null) problems.push(`${key}: announcedAt is not a real date`)
    if (entry.effectiveAt !== null && effective === null) problems.push(`${key}: effectiveAt is not a real date`)
    if (entry.supersededAt !== null && superseded === null) problems.push(`${key}: supersededAt is not a real date`)

    if (entry.status === 'draft') {
      if (entry.announcedAt !== null || entry.effectiveAt !== null || entry.supersededAt !== null) {
        problems.push(`${key}: a draft cannot carry announced/effective/superseded dates`)
      }
      if (entry.document.status !== 'DRAFT') problems.push(`${key}: draft entry holds a non-draft document`)
    }
    if (entry.status !== 'draft' && entry.document.status === 'DRAFT') {
      problems.push(`${key}: a ${entry.status} entry cannot hold a draft document`)
    }
    if (entry.status === 'announced' && (announced === null || effective === null)) {
      problems.push(`${key}: an announced version needs announcedAt and effectiveAt`)
    }
    if ((entry.status === 'effective' || entry.status === 'superseded') && effective === null) {
      problems.push(`${key}: ${entry.status} version needs effectiveAt`)
    }
    if (entry.status === 'superseded' && superseded === null) {
      problems.push(`${key}: superseded version needs supersededAt`)
    }
    if (announced !== null && effective !== null && effective < announced) {
      problems.push(`${key}: effective before it was announced`)
    }
    if (effective !== null && superseded !== null && superseded < effective) {
      problems.push(`${key}: superseded before it took effect`)
    }
    if (entry.noticeDays !== null) {
      if (!Number.isInteger(entry.noticeDays) || entry.noticeDays < 0) {
        problems.push(`${key}: noticeDays must be a non-negative integer`)
      } else if (announced === null || effective === null) {
        problems.push(`${key}: a notice period needs announcedAt and effectiveAt`)
      } else if (effective - announced < entry.noticeDays * DAY_MS) {
        problems.push(`${key}: effective date does not honour the declared notice period`)
      }
    }
    if (entry.status === 'effective') {
      effectiveByDocument.set(entry.documentId, (effectiveByDocument.get(entry.documentId) ?? 0) + 1)
    }
  }
  for (const [documentId, count] of effectiveByDocument) {
    if (count > 1) problems.push(`${documentId}: ${count} versions marked effective at once`)
  }
  return problems
}

export type PolicySectionDiff = {
  heading: string
  change: 'added' | 'removed' | 'changed' | 'unchanged'
  before: string[] | null
  after: string[] | null
}

/**
 * Section-level diff between two versions of the same document, in the
 * newer document's order with removed sections last. Headings are the
 * identity of a section, which validatePolicyRegistry keeps unique.
 */
export function diffPolicyVersions(
  from: PolicyDocumentVersion,
  to: PolicyDocumentVersion,
): PolicySectionDiff[] {
  if (from.documentId !== to.documentId) {
    throw new Error('Cannot diff versions of different policy documents')
  }
  const before = new Map(from.document.sections.map(s => [s.heading, s.paragraphs]))
  const diffs: PolicySectionDiff[] = []
  for (const section of to.document.sections) {
    const previous = before.get(section.heading)
    if (!previous) {
      diffs.push({heading: section.heading, change: 'added', before: null, after: section.paragraphs})
    } else if (JSON.stringify(previous) === JSON.stringify(section.paragraphs)) {
      diffs.push({heading: section.heading, change: 'unchanged', before: previous, after: section.paragraphs})
    } else {
      diffs.push({heading: section.heading, change: 'changed', before: previous, after: section.paragraphs})
    }
    before.delete(section.heading)
  }
  for (const [heading, paragraphs] of before) {
    diffs.push({heading, change: 'removed', before: paragraphs, after: null})
  }
  return diffs
}
