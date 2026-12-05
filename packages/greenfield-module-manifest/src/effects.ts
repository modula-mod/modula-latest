/**
 * Effect declarations (P9 Stage 1, Standard 2.1).
 *
 * An effect is declarative DATA, never executable code: a JSON pipeline of
 * colour adjustments plus optional LUT / overlay / frame asset references
 * (https URLs only). The native camera renders the pipeline; the server
 * stores, validates, reviews and serves it. That data-only shape is why
 * Stage 1 needs no signing ceremony: nothing here executes on a device.
 *
 * This module is the single source of truth for the effect spec format.
 * The live registry validator (services/greenfield-api/src/domains/
 * effects/spec.ts), the Forge draft parser (services/greenfield-api/src/
 * forge/codegen.ts) and the manifest validator (validation.ts) all delegate
 * to `validateEffectSpec` / `validateEffectContributionEntry` instead of
 * re-implementing the rules — the same arrangement as browser.ts.
 *
 * Safety invariants: no script, no expression language, no remote code.
 * Steps are a closed set of named ops with bounded numeric values (or a
 * reference to a declared parameter); asset steps carry an https URL the
 * human reviewer checks at approval time. Anything outside the closed set
 * fails closed here, before it can reach a registry row.
 */

export const EFFECT_CATEGORIES = [
  'colour',
  'light',
  'vintage',
  'mono',
  'mood',
  'portrait',
  'seasonal',
  'fun',
] as const

export type EffectCategory = (typeof EFFECT_CATEGORIES)[number]

export type EffectKind = 'filter' | 'lut' | 'overlay' | 'frame'

export type EffectSurface = 'stories' | 'reels' | 'camera'

export const EFFECT_SURFACES: readonly EffectSurface[] = ['stories', 'reels', 'camera']

/** Colour-adjustment ops and their allowed value ranges (inclusive). */
export const EFFECT_ADJUSTMENT_OP_RANGES: Record<string, readonly [number, number]> = {
  brightness: [-1, 1],
  contrast: [-1, 1],
  saturation: [-1, 1],
  exposure: [-1, 1],
  temperature: [-1, 1],
  tint: [-1, 1],
  highlights: [-1, 1],
  shadows: [-1, 1],
  fade: [0, 1],
  vignette: [0, 1],
  grain: [0, 1],
  sharpen: [0, 1],
  blur: [0, 20],
}

export const EFFECT_ADJUSTMENT_OPS = Object.keys(EFFECT_ADJUSTMENT_OP_RANGES)

export type EffectAdjustmentOp = keyof typeof EFFECT_ADJUSTMENT_OP_RANGES

/** A numeric step value: a literal, or a reference to a declared parameter. */
export type EffectStepValue = number | {$param: string}

export type EffectAdjustmentStep = {
  op: EffectAdjustmentOp
  value: EffectStepValue
}

export type EffectLutStep = {
  op: 'lut'
  assetUrl: string
  intensity?: EffectStepValue
}

export type EffectOverlayBlend = 'normal' | 'multiply' | 'screen' | 'overlay'

export type EffectOverlayStep = {
  op: 'overlay'
  assetUrl: string
  blend?: EffectOverlayBlend
  opacity?: EffectStepValue
}

export type EffectFrameStep = {
  op: 'frame'
  assetUrl: string
}

export type EffectSpecStep = EffectAdjustmentStep | EffectLutStep | EffectOverlayStep | EffectFrameStep

export type EffectSpecParameter = {
  id: string
  label: string
  min: number
  max: number
  default: number
  step?: number
}

export type EffectSpec = {
  version: 1
  steps: EffectSpecStep[]
  parameters?: EffectSpecParameter[]
}

/** Server-side limits (P9 Stage 1). */
export const EFFECT_SPEC_MAX_STEPS = 12
export const EFFECT_SPEC_MAX_PARAMETERS = 8
export const EFFECT_SPEC_MAX_ASSET_STEPS = 6
export const EFFECT_SPEC_MAX_LUT_STEPS = 1
export const EFFECT_SPEC_MAX_FRAME_STEPS = 1
export const EFFECT_SPEC_MAX_OVERLAY_STEPS = 4
export const EFFECT_MAX_TITLE_LENGTH = 80
export const EFFECT_MAX_DESCRIPTION_LENGTH = 500
export const EFFECT_MAX_ASSET_URL_LENGTH = 2000
export const EFFECT_MAX_EFFECTS_PER_MODULE = 10

export const EFFECT_SLUG_PATTERN = /^[a-z][a-z0-9-]{2,79}$/
export const EFFECT_PARAMETER_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * Fields of an `effects` contribution entry: the base contribution fields
 * (id/title/description/platforms/enabledByDefault) plus the effect
 * identity, category, spec, preview and surfaces.
 */
export const EFFECT_CONTRIBUTION_FIELDS = [
  'id',
  'title',
  'description',
  'platforms',
  'enabledByDefault',
  'effectId',
  'category',
  'spec',
  'previewAssetUrl',
  'surfaces',
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isHttpsUrl(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return false
  if (/\s/.test(value)) return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return parsed.protocol === 'https:' && parsed.hostname.length > 0
}

/**
 * Validate an effect spec. Returns the list of issues; empty means valid.
 * `path` prefixes every issue (e.g. `$.contributions.effects[0].spec`).
 */
export function validateEffectSpec(spec: unknown, path = '$.spec'): string[] {
  const issues: string[] = []
  if (!isPlainObject(spec)) {
    issues.push(`${path}: effect spec must be an object`)
    return issues
  }
  for (const key of Object.keys(spec)) {
    if (!['version', 'steps', 'parameters'].includes(key)) {
      issues.push(`${path}.${key}: unknown effect spec field ${key}`)
    }
  }
  if (spec.version !== 1) {
    issues.push(`${path}.version: effect spec version must be 1`)
  }
  const parameters = spec.parameters
  const declaredParams = new Map<string, EffectSpecParameter>()
  if (parameters !== undefined) {
    if (!Array.isArray(parameters)) {
      issues.push(`${path}.parameters: parameters must be an array`)
    } else {
      if (parameters.length > EFFECT_SPEC_MAX_PARAMETERS) {
        issues.push(`${path}.parameters: at most ${EFFECT_SPEC_MAX_PARAMETERS} parameters`)
      }
      parameters.forEach((entry, index) => {
        const entryPath = `${path}.parameters[${index}]`
        if (!isPlainObject(entry)) {
          issues.push(`${entryPath}: parameter must be an object`)
          return
        }
        for (const key of Object.keys(entry)) {
          if (!['id', 'label', 'min', 'max', 'default', 'step'].includes(key)) {
            issues.push(`${entryPath}.${key}: unknown parameter field ${key}`)
          }
        }
        if (typeof entry.id !== 'string' || !EFFECT_PARAMETER_ID_PATTERN.test(entry.id) || entry.id.length > 40) {
          issues.push(`${entryPath}.id: parameter id must be a lowercase slug (a-z, 0-9, hyphens), at most 40 characters`)
        } else if (declaredParams.has(entry.id)) {
          issues.push(`${entryPath}.id: duplicate parameter id ${entry.id}`)
        } else {
          declaredParams.set(entry.id, entry as unknown as EffectSpecParameter)
        }
        if (typeof entry.label !== 'string' || entry.label.length < 1 || entry.label.length > 40) {
          issues.push(`${entryPath}.label: parameter label must be 1..40 characters`)
        }
        if (typeof entry.min !== 'number' || !Number.isFinite(entry.min) || typeof entry.max !== 'number' || !Number.isFinite(entry.max)) {
          issues.push(`${entryPath}: parameter min and max must be finite numbers`)
        } else if (!(entry.min < entry.max)) {
          issues.push(`${entryPath}: parameter min must be less than max`)
        }
        if (typeof entry.default !== 'number' || !Number.isFinite(entry.default)) {
          issues.push(`${entryPath}.default: parameter default must be a finite number`)
        } else if (typeof entry.min === 'number' && typeof entry.max === 'number' && (entry.default < entry.min || entry.default > entry.max)) {
          issues.push(`${entryPath}.default: parameter default must be within min..max`)
        }
        if (entry.step !== undefined && (typeof entry.step !== 'number' || !Number.isFinite(entry.step) || entry.step <= 0)) {
          issues.push(`${entryPath}.step: parameter step must be a positive finite number`)
        }
      })
    }
  }
  if (!Array.isArray(spec.steps)) {
    issues.push(`${path}.steps: steps must be an array`)
    return issues
  }
  if (spec.steps.length < 1 || spec.steps.length > EFFECT_SPEC_MAX_STEPS) {
    issues.push(`${path}.steps: steps must contain 1..${EFFECT_SPEC_MAX_STEPS} entries`)
  }
  const referencedParams = new Set<string>()
  let assetSteps = 0
  let lutSteps = 0
  let frameSteps = 0
  let overlaySteps = 0
  const checkValue = (value: unknown, stepPath: string, range: readonly [number, number]) => {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < range[0] || value > range[1]) {
        issues.push(`${stepPath}: value must be a finite number in ${range[0]}..${range[1]}`)
      }
      return
    }
    if (isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$param === 'string') {
      if (!declaredParams.has(value.$param)) {
        issues.push(`${stepPath}: references undeclared parameter ${value.$param}`)
        return
      }
      referencedParams.add(value.$param)
      const param = declaredParams.get(value.$param)
      if (param && (param.min < range[0] || param.max > range[1])) {
        issues.push(`${stepPath}: parameter ${value.$param} range ${param.min}..${param.max} exceeds the step range ${range[0]}..${range[1]}`)
      }
      return
    }
    issues.push(`${stepPath}: value must be a number or {$param: "<id>"}`)
  }
  spec.steps.forEach((entry, index) => {
    const stepPath = `${path}.steps[${index}]`
    if (!isPlainObject(entry)) {
      issues.push(`${stepPath}: step must be an object`)
      return
    }
    const op = entry.op
    if (typeof op !== 'string') {
      issues.push(`${stepPath}.op: step op must be a string`)
      return
    }
    // Own-property check, not `in`: `in` walks the prototype chain, so
    // Object.prototype member names (toString, constructor, __proto__ ...)
    // would pass as ops. The op set is closed and fails closed.
    if (Object.prototype.hasOwnProperty.call(EFFECT_ADJUSTMENT_OP_RANGES, op)) {
      for (const key of Object.keys(entry)) {
        if (!['op', 'value'].includes(key)) {
          issues.push(`${stepPath}.${key}: unknown adjustment step field ${key}`)
        }
      }
      if (!('value' in entry)) {
        issues.push(`${stepPath}.value: adjustment step requires a value`)
      } else {
        checkValue(entry.value, `${stepPath}.value`, EFFECT_ADJUSTMENT_OP_RANGES[op] as readonly [number, number])
      }
      return
    }
    if (op === 'lut' || op === 'overlay' || op === 'frame') {
      assetSteps += 1
      if (op === 'lut') lutSteps += 1
      if (op === 'overlay') overlaySteps += 1
      if (op === 'frame') frameSteps += 1
      const allowed = op === 'lut' ? ['op', 'assetUrl', 'intensity'] : op === 'overlay' ? ['op', 'assetUrl', 'blend', 'opacity'] : ['op', 'assetUrl']
      for (const key of Object.keys(entry)) {
        if (!allowed.includes(key)) {
          issues.push(`${stepPath}.${key}: unknown ${op} step field ${key}`)
        }
      }
      if (!isHttpsUrl(entry.assetUrl, EFFECT_MAX_ASSET_URL_LENGTH)) {
        issues.push(`${stepPath}.assetUrl: asset URL must be an https URL, at most ${EFFECT_MAX_ASSET_URL_LENGTH} characters`)
      }
      if (op === 'lut' && entry.intensity !== undefined) {
        checkValue(entry.intensity, `${stepPath}.intensity`, [0, 1])
      }
      if (op === 'overlay') {
        if (entry.blend !== undefined && !['normal', 'multiply', 'screen', 'overlay'].includes(entry.blend as string)) {
          issues.push(`${stepPath}.blend: overlay blend must be normal, multiply, screen or overlay`)
        }
        if (entry.opacity !== undefined) {
          checkValue(entry.opacity, `${stepPath}.opacity`, [0, 1])
        }
      }
      return
    }
    issues.push(`${stepPath}.op: unknown effect op ${op}`)
  })
  if (assetSteps > EFFECT_SPEC_MAX_ASSET_STEPS) {
    issues.push(`${path}.steps: at most ${EFFECT_SPEC_MAX_ASSET_STEPS} asset steps (lut / overlay / frame)`)
  }
  if (lutSteps > EFFECT_SPEC_MAX_LUT_STEPS) {
    issues.push(`${path}.steps: at most ${EFFECT_SPEC_MAX_LUT_STEPS} lut step`)
  }
  if (frameSteps > EFFECT_SPEC_MAX_FRAME_STEPS) {
    issues.push(`${path}.steps: at most ${EFFECT_SPEC_MAX_FRAME_STEPS} frame step`)
  }
  if (overlaySteps > EFFECT_SPEC_MAX_OVERLAY_STEPS) {
    issues.push(`${path}.steps: at most ${EFFECT_SPEC_MAX_OVERLAY_STEPS} overlay steps`)
  }
  for (const id of declaredParams.keys()) {
    if (!referencedParams.has(id)) {
      issues.push(`${path}.parameters: parameter ${id} is declared but never referenced by a step`)
    }
  }
  return issues
}

/** The kind an effect renders as, derived from its steps (single source of truth). */
export function deriveEffectKind(spec: EffectSpec): EffectKind {
  const ops = new Set(spec.steps.map(step => step.op))
  if (ops.has('frame')) return 'frame'
  if (ops.has('overlay')) return 'overlay'
  if (ops.has('lut')) return 'lut'
  return 'filter'
}

/**
 * Validate one `effects` contribution entry. Returns the list of issues;
 * empty means valid. `moduleId` binds the derived contribution id, the way
 * the browser-extension validator binds its entries.
 */
export function validateEffectContributionEntry(entry: unknown, path: string, moduleId: string): string[] {
  const issues: string[] = []
  if (!isPlainObject(entry)) {
    issues.push(`${path}: effect contribution must be an object`)
    return issues
  }
  for (const key of Object.keys(entry)) {
    if (!(EFFECT_CONTRIBUTION_FIELDS as readonly string[]).includes(key)) {
      issues.push(`${path}.${key}: unknown effect field ${key}`)
    }
  }
  const effectId = entry.effectId
  if (typeof effectId !== 'string' || !EFFECT_SLUG_PATTERN.test(effectId)) {
    issues.push(`${path}.effectId: effectId must be a lowercase slug (a-z, 0-9, hyphens), 3..80 characters`)
  }
  const derivedId = typeof effectId === 'string' ? `${moduleId}.effect.${effectId}` : ''
  if (typeof entry.id !== 'string' || entry.id.length === 0) {
    issues.push(`${path}.id: effect contribution id is required`)
  } else if (derivedId && entry.id !== derivedId) {
    issues.push(`${path}.id: effect contribution id must be ${derivedId}`)
  }
  if (typeof entry.title !== 'string' || entry.title.length < 1 || entry.title.length > EFFECT_MAX_TITLE_LENGTH) {
    issues.push(`${path}.title: title must be 1..${EFFECT_MAX_TITLE_LENGTH} characters`)
  }
  if (typeof entry.description !== 'string' || entry.description.length < 1 || entry.description.length > EFFECT_MAX_DESCRIPTION_LENGTH) {
    issues.push(`${path}.description: description must be 1..${EFFECT_MAX_DESCRIPTION_LENGTH} characters`)
  }
  if (typeof entry.category !== 'string' || !(EFFECT_CATEGORIES as readonly string[]).includes(entry.category)) {
    issues.push(`${path}.category: category must be one of ${EFFECT_CATEGORIES.join(', ')}`)
  }
  if (entry.previewAssetUrl !== undefined && !isHttpsUrl(entry.previewAssetUrl, EFFECT_MAX_ASSET_URL_LENGTH)) {
    issues.push(`${path}.previewAssetUrl: preview asset URL must be an https URL, at most ${EFFECT_MAX_ASSET_URL_LENGTH} characters`)
  }
  if (entry.surfaces !== undefined) {
    if (!Array.isArray(entry.surfaces) || entry.surfaces.length < 1 || entry.surfaces.length > EFFECT_SURFACES.length) {
      issues.push(`${path}.surfaces: surfaces must be 1..${EFFECT_SURFACES.length} of ${EFFECT_SURFACES.join(', ')}`)
    } else {
      const seen = new Set<string>()
      for (const surface of entry.surfaces) {
        if (typeof surface !== 'string' || !(EFFECT_SURFACES as readonly string[]).includes(surface)) {
          issues.push(`${path}.surfaces: unknown surface ${String(surface)}`)
        } else if (seen.has(surface)) {
          issues.push(`${path}.surfaces: duplicate surface ${surface}`)
        }
        seen.add(String(surface))
      }
    }
  }
  if (entry.spec === undefined) {
    issues.push(`${path}.spec: effect spec is required`)
  } else {
    issues.push(...validateEffectSpec(entry.spec, `${path}.spec`))
  }
  return issues
}
