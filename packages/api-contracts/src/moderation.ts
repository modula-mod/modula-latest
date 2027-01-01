import type {ModulaProfileDto} from './profiles.js'

export type BlockDto = {
  id: string
  blocked: ModulaProfileDto
  createdAt: string
}

export type MuteDto = {
  id: string
  muted: ModulaProfileDto
  createdAt: string
}

export type ReportTargetType = 'profile' | 'post' | 'comment' | 'story' | 'message' | 'module_review' | 'live-stream' | 'profile_media' | 'thought' | 'other'

export type ReportCategory = 'spam' | 'harassment' | 'impersonation' | 'illegal-content' | 'privacy' | 'other'

export type ReportStatus = 'open' | 'reviewing' | 'resolved' | 'dismissed'

export type ReportFormFieldDto = {
  id: string
  label: string
  guidance: string
  type: 'choice' | 'boolean' | 'text'
  required: boolean
  choices?: {value: string; label: string}[]
  maxLength?: number
}

/** Find 837: the server-owned, versioned typed form for one report category. */
export type ReportFormDto = {
  category: ReportCategory
  version: number
  title: string
  guidance: string
  fields: ReportFormFieldDto[]
}

export type ReportFormSubmission = {
  version: number
  answers: Record<string, string | boolean>
}

export type CreateReportInput = {
  targetType: ReportTargetType
  targetId: string
  category: ReportCategory
  details?: string
  evidenceRefs?: ReportEvidenceReference[]
  /**
   * P17 reporting on behalf: the actor this report is filed for. Only a
   * linked parent may set this, and only to one of their linked teens
   * (enforced by the route, not the repository). The reporter stays the
   * caller; the report is attributed to the teen for the parent summary.
   */
  onBehalfOfActorId?: string
  /** Find 837: optional typed answers, validated against the category form. */
  form?: ReportFormSubmission
}

export type ReportEvidenceReference = {
  kind: 'asset' | 'record' | 'url'
  reference: string
}

export type ReportDto = {
  id: string
  targetType: ReportTargetType
  targetId: string
  category: ReportCategory
  details: string
  status: ReportStatus
  evidenceRefs?: ReportEvidenceReference[]
  reviewedByActorId?: string | null
  reviewedAt?: string | null
  resolution?: string | null
  version?: number
  createdAt: string
  /** P17: the teen this report was filed on behalf of (null for own reports). */
  onBehalfOfActorId?: string | null
  /** Find 837: the typed answers filed with the report, or null. */
  form?: ReportFormSubmission | null
}

export type ModerationActionType = 'warning_recorded' | 'content_removed' | 'no_action'
