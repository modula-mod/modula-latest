/**
 * Effect definition validation for the registry (P9 Stage 1).
 *
 * The spec format itself lives in @modula/greenfield-module-manifest
 * (effects.ts) — this module validates the full registry entry a builder
 * submits (Forge draft `effects` section or a seeded Modula effect) and
 * canonicalises it for the review binding: the approval decision binds
 * the exact spec hash, so a changed spec needs a fresh review.
 */
import {createHash} from 'node:crypto'
import {
  EFFECT_CATEGORIES,
  EFFECT_MAX_ASSET_URL_LENGTH,
  EFFECT_MAX_DESCRIPTION_LENGTH,
  EFFECT_MAX_TITLE_LENGTH,
  EFFECT_SLUG_PATTERN,
  EFFECT_SURFACES,
  deriveEffectCapabilities,
  deriveEffectKind,
  validateEffectSpec,
  validateGlbAsset,
  type EffectCapability,
  type EffectCategory,
  type EffectKind,
  type EffectSpec,
  type EffectSurface,
} from '@modula/greenfield-module-manifest'

export {deriveEffectCapabilities, deriveEffectKind, validateEffectSpec, validateGlbAsset}
export type {EffectCapability, EffectCategory, EffectKind, EffectSpec, EffectSurface}

export type EffectDefinitionInput = {
  effectId: string
  title: string
  description: string
  category: string
  spec: unknown
  previewAssetUrl?: string
  surfaces?: string[]
}

export type ValidatedEffectDefinition = {
  effectId: string
  title: string
  description: string
  category: EffectCategory
  kind: EffectKind
  spec: EffectSpec
  /** Spec format version (1 or 2), stored on the registry row. */
  specVersion: number
  /** Device capabilities the spec requires, derived from the tracking section. */
  capabilities: EffectCapability[]
  previewAssetUrl: string | null
  surfaces: EffectSurface[]
  specSha256: string
}

/** Canonical JSON: sorted keys, no whitespace — the review-binding hash input. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`
}

export function effectSpecSha256(spec: EffectSpec): string {
  return createHash('sha256').update(canonicalJson(spec), 'utf8').digest('hex')
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > EFFECT_MAX_ASSET_URL_LENGTH) return false
  if (/\s/.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && parsed.hostname.length > 0
  } catch {
    return false
  }
}

/**
 * Validate a full effect definition. Returns the validated form, or throws
 * an Error whose message lists every issue (callers map it to
 * VALIDATION_FAILED / FORGE_UNGENERATABLE).
 */
export function validateEffectDefinition(input: unknown): ValidatedEffectDefinition {
  const issues: string[] = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Effect must be a JSON object')
  }
  const entry = input as Record<string, unknown>
  for (const key of Object.keys(entry)) {
    if (!['effectId', 'title', 'description', 'category', 'spec', 'previewAssetUrl', 'surfaces'].includes(key)) {
      issues.push(`Unknown effect field: ${key}`)
    }
  }
  const effectId = entry.effectId
  if (typeof effectId !== 'string' || !EFFECT_SLUG_PATTERN.test(effectId)) {
    issues.push('effectId must be a lowercase slug (a-z, 0-9, hyphens), 3..80 characters')
  }
  const title = entry.title
  if (typeof title !== 'string' || title.length < 1 || title.length > EFFECT_MAX_TITLE_LENGTH) {
    issues.push(`title must be 1..${EFFECT_MAX_TITLE_LENGTH} characters`)
  }
  const description = entry.description
  if (typeof description !== 'string' || description.length < 1 || description.length > EFFECT_MAX_DESCRIPTION_LENGTH) {
    issues.push(`description must be 1..${EFFECT_MAX_DESCRIPTION_LENGTH} characters`)
  }
  const category = entry.category
  if (typeof category !== 'string' || !(EFFECT_CATEGORIES as readonly string[]).includes(category)) {
    issues.push(`category must be one of ${EFFECT_CATEGORIES.join(', ')}`)
  }
  let spec: EffectSpec | null = null
  if (entry.spec === undefined) {
    issues.push('spec is required')
  } else {
    const specIssues = validateEffectSpec(entry.spec, 'spec')
    issues.push(...specIssues)
    if (specIssues.length === 0) spec = entry.spec as EffectSpec
  }
  let previewAssetUrl: string | null = null
  if (entry.previewAssetUrl !== undefined) {
    if (!isHttpsUrl(entry.previewAssetUrl)) {
      issues.push(`previewAssetUrl must be an https URL, at most ${EFFECT_MAX_ASSET_URL_LENGTH} characters`)
    } else {
      previewAssetUrl = entry.previewAssetUrl as string
    }
  }
  let surfaces: EffectSurface[] = [...EFFECT_SURFACES]
  if (entry.surfaces !== undefined) {
    if (!Array.isArray(entry.surfaces) || entry.surfaces.length < 1 || entry.surfaces.length > EFFECT_SURFACES.length) {
      issues.push(`surfaces must be 1..${EFFECT_SURFACES.length} of ${EFFECT_SURFACES.join(', ')}`)
    } else {
      const seen = new Set<string>()
      for (const surface of entry.surfaces) {
        if (typeof surface !== 'string' || !(EFFECT_SURFACES as readonly string[]).includes(surface)) {
          issues.push(`Unknown surface ${String(surface)}`)
        } else if (seen.has(surface)) {
          issues.push(`Duplicate surface ${surface}`)
        }
        seen.add(String(surface))
      }
      if (issues.length === 0) surfaces = [...(entry.surfaces as EffectSurface[])]
    }
  }
  if (issues.length > 0) {
    throw new Error(issues.join('; '))
  }
  const validSpec = spec as EffectSpec
  return {
    effectId: effectId as string,
    title: title as string,
    description: description as string,
    category: category as EffectCategory,
    kind: deriveEffectKind(validSpec),
    spec: validSpec,
    specVersion: validSpec.version,
    capabilities: deriveEffectCapabilities(validSpec),
    previewAssetUrl,
    surfaces,
    specSha256: effectSpecSha256(validSpec),
  }
}
