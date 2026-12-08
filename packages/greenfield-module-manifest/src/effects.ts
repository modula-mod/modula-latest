/**
 * Effect declarations (P9 Stage 1, Standard 2.1; Stage 2 spec v2).
 *
 * An effect is declarative DATA, never executable code: a JSON pipeline of
 * colour adjustments plus optional LUT / overlay / frame asset references
 * (https URLs only). The native camera renders the pipeline; the server
 * stores, validates, reviews and serves it. That data-only shape is why
 * Stage 1 needs no signing ceremony: nothing here executes on a device.
 *
 * Spec version 2 (P9 Stage 2, true AR) is additive: a v2 spec may carry a
 * `tracking` section declaring face anchors, world anchors, person
 * segmentation and blendshape triggers, plus the capabilities the effect
 * needs. Version 1 specs are unchanged and keep validating exactly as
 * before. The engine on iOS is ARKit (face anchors, world anchors, light
 * estimation) plus Vision person segmentation; tracking data is computed
 * on-device per frame and discarded (see EFFECT_REVIEW_POLICY).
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
 * human reviewer checks at approval time. 3D assets are glTF binary
 * (.glb) only, self-contained (no uri references inside the model, no
 * scripts), with size caps enforced here on the declared byte counts and
 * again on the real bytes by `validateGlbAsset` wherever the bytes are
 * available (Forge review tooling, the native asset loader). Anything
 * outside the closed set fails closed here, before it can reach a
 * registry row.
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
  version: 1 | 2
  steps: EffectSpecStep[]
  parameters?: EffectSpecParameter[]
  tracking?: EffectTracking
}

/** Capabilities a Stage 2 effect can require of the device (P9 Stage 2). */
export const EFFECT_CAPABILITIES = ['face', 'world', 'segmentation'] as const

export type EffectCapability = (typeof EFFECT_CAPABILITIES)[number]

/**
 * The closed blendshape set a tracking effect may read or trigger on.
 * Names follow the effect-format vocabulary; the iOS client maps them
 * onto ARKit blend shapes (mouthOpen reads jawOpen, smile averages the
 * two mouth-smile shapes). Values are computed on-device per frame and
 * discarded — they are never stored, sent or logged.
 */
export const EFFECT_BLENDSHAPES = [
  'mouthOpen',
  'eyeBlinkLeft',
  'eyeBlinkRight',
  'smile',
  'browInnerUp',
  'cheekPuff',
  'tongueOut',
] as const

export type EffectBlendshape = (typeof EFFECT_BLENDSHAPES)[number]

export type EffectTrackingAnchor = {
  id: string
  attach: 'face' | 'world'
  /** https URL of a self-contained glTF binary (.glb) model. */
  model: string
  /** Declared byte size of the model; capped by EFFECT_MODEL_MAX_BYTES. */
  sizeBytes: number
  scale?: number
}

export type EffectTrackingTrigger = {
  id: string
  blendshape: EffectBlendshape
  threshold: number
  anchorId: string
  mode: 'show' | 'hide' | 'toggle'
}

export type EffectTracking = {
  face?: {
    landmarks?: boolean
    blendshapes?: EffectBlendshape[]
  }
  anchors?: EffectTrackingAnchor[]
  world?: {
    planes?: Array<'horizontal' | 'vertical'>
    occlusion?: 'none' | 'depth-if-available'
  }
  segmentation?: {
    background: 'blur' | 'replace'
    assetUrl?: string
    assetSizeBytes?: number
  }
  triggers?: EffectTrackingTrigger[]
}

/** Stage 2 asset caps (P9 Stage 2 design D3): 5 MiB per asset, 15 MiB per effect. */
export const EFFECT_MODEL_MAX_BYTES = 5 * 1024 * 1024
export const EFFECT_TRACKING_MAX_TOTAL_BYTES = 15 * 1024 * 1024
export const EFFECT_SPEC_MAX_ANCHORS = 4
export const EFFECT_SPEC_MAX_TRIGGERS = 4
export const EFFECT_SPEC_MAX_BLENDSHAPES = EFFECT_BLENDSHAPES.length
export const EFFECT_ANCHOR_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * Review policy for effects (P9 Stage 1 + Stage 2). This is data, not
 * prose in a wiki: the Forge review surface and the admin tooling read
 * these rules, and the validators in this module enforce the machine-
 * checkable ones. The face-data rule is a platform promise — a reviewer
 * must refuse any effect (or client change) that would break it.
 */
export const EFFECT_REVIEW_POLICY = {
  faceData:
    'Face landmarks, face anchors and blendshape values are computed on-device per frame and discarded. They are never stored, never sent to a server and never logged. No face templates are created and no identification is performed.',
  modelAssets:
    '3D assets are glTF binary (.glb) only, fetched over https, at most 5 MiB per asset and 15 MiB per effect in total. A model must be self-contained: no scripts, and no uri references inside the model (neither external files nor data URIs); geometry and textures travel as buffer views inside the .glb.',
  reviewPreview:
    'A reviewer must preview every 3D model and texture before approval: a model can hide geometry and a texture can hide imagery that the spec text does not show.',
  dataOnly:
    'An effect is declarative data only: no scripts, no downloaded code, no custom kernels, no expression language. Anything outside the closed spec format fails validation and must not be approved around.',
} as const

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

function isGlbHttpsUrl(value: unknown): value is string {
  if (!isHttpsUrl(value, EFFECT_MAX_ASSET_URL_LENGTH)) return false
  try {
    return new URL(value as string).pathname.toLowerCase().endsWith('.glb')
  } catch {
    return false
  }
}

function isDeclaredSizeBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= EFFECT_MODEL_MAX_BYTES
}

/**
 * Validate the Stage 2 `tracking` section. Closed sets throughout, like
 * the step list: unknown fields, unknown blendshapes, non-https or
 * non-.glb models, oversized assets and dangling trigger references all
 * fail closed. Face data itself never appears here — the section only
 * declares which on-device signals the effect reads.
 */
export function validateEffectTracking(tracking: unknown, path: string): string[] {
  const issues: string[] = []
  if (!isPlainObject(tracking)) {
    issues.push(`${path}: tracking must be an object`)
    return issues
  }
  for (const key of Object.keys(tracking)) {
    if (!['face', 'anchors', 'world', 'segmentation', 'triggers'].includes(key)) {
      issues.push(`${path}.${key}: unknown tracking field ${key}`)
    }
  }
  if (
    tracking.face === undefined &&
    tracking.anchors === undefined &&
    tracking.world === undefined &&
    tracking.segmentation === undefined
  ) {
    issues.push(`${path}: tracking must declare at least one of face, anchors, world, segmentation`)
  }
  let totalBytes = 0
  const anchorIds = new Set<string>()
  const anchorAttach = new Map<string, unknown>()
  if (tracking.face !== undefined) {
    const facePath = `${path}.face`
    if (!isPlainObject(tracking.face)) {
      issues.push(`${facePath}: face must be an object`)
    } else {
      for (const key of Object.keys(tracking.face)) {
        if (!['landmarks', 'blendshapes'].includes(key)) {
          issues.push(`${facePath}.${key}: unknown face field ${key}`)
        }
      }
      if (tracking.face.landmarks !== undefined && typeof tracking.face.landmarks !== 'boolean') {
        issues.push(`${facePath}.landmarks: landmarks must be a boolean`)
      }
      if (tracking.face.blendshapes !== undefined) {
        if (!Array.isArray(tracking.face.blendshapes) || tracking.face.blendshapes.length > EFFECT_SPEC_MAX_BLENDSHAPES) {
          issues.push(`${facePath}.blendshapes: blendshapes must be an array of at most ${EFFECT_SPEC_MAX_BLENDSHAPES} entries`)
        } else {
          const seen = new Set<string>()
          for (const shape of tracking.face.blendshapes) {
            if (typeof shape !== 'string' || !(EFFECT_BLENDSHAPES as readonly string[]).includes(shape)) {
              issues.push(`${facePath}.blendshapes: unknown blendshape ${String(shape)}`)
            } else if (seen.has(shape)) {
              issues.push(`${facePath}.blendshapes: duplicate blendshape ${shape}`)
            }
            seen.add(String(shape))
          }
        }
      }
    }
  }
  if (tracking.anchors !== undefined) {
    if (!Array.isArray(tracking.anchors) || tracking.anchors.length < 1 || tracking.anchors.length > EFFECT_SPEC_MAX_ANCHORS) {
      issues.push(`${path}.anchors: anchors must contain 1..${EFFECT_SPEC_MAX_ANCHORS} entries`)
    } else {
      tracking.anchors.forEach((entry, index) => {
        const anchorPath = `${path}.anchors[${index}]`
        if (!isPlainObject(entry)) {
          issues.push(`${anchorPath}: anchor must be an object`)
          return
        }
        for (const key of Object.keys(entry)) {
          if (!['id', 'attach', 'model', 'sizeBytes', 'scale'].includes(key)) {
            issues.push(`${anchorPath}.${key}: unknown anchor field ${key}`)
          }
        }
        if (typeof entry.id !== 'string' || !EFFECT_ANCHOR_ID_PATTERN.test(entry.id) || entry.id.length > 40) {
          issues.push(`${anchorPath}.id: anchor id must be a lowercase slug (a-z, 0-9, hyphens), at most 40 characters`)
        } else if (anchorIds.has(entry.id)) {
          issues.push(`${anchorPath}.id: duplicate anchor id ${entry.id}`)
        } else {
          anchorIds.add(entry.id)
          anchorAttach.set(entry.id, entry.attach)
        }
        if (entry.attach !== 'face' && entry.attach !== 'world') {
          issues.push(`${anchorPath}.attach: attach must be face or world`)
        }
        if (!isGlbHttpsUrl(entry.model)) {
          issues.push(`${anchorPath}.model: model must be an https URL of a .glb file, at most ${EFFECT_MAX_ASSET_URL_LENGTH} characters`)
        }
        if (!isDeclaredSizeBytes(entry.sizeBytes)) {
          issues.push(`${anchorPath}.sizeBytes: sizeBytes must be an integer in 1..${EFFECT_MODEL_MAX_BYTES} (the 5 MiB per-asset cap)`)
        } else {
          totalBytes += entry.sizeBytes
        }
        if (entry.scale !== undefined && (typeof entry.scale !== 'number' || !Number.isFinite(entry.scale) || entry.scale < 0.01 || entry.scale > 10)) {
          issues.push(`${anchorPath}.scale: scale must be a finite number in 0.01..10`)
        }
      })
    }
  }
  if (tracking.world !== undefined) {
    const worldPath = `${path}.world`
    if (!isPlainObject(tracking.world)) {
      issues.push(`${worldPath}: world must be an object`)
    } else {
      for (const key of Object.keys(tracking.world)) {
        if (!['planes', 'occlusion'].includes(key)) {
          issues.push(`${worldPath}.${key}: unknown world field ${key}`)
        }
      }
      if (tracking.world.planes !== undefined) {
        if (!Array.isArray(tracking.world.planes) || tracking.world.planes.length < 1 || tracking.world.planes.length > 2) {
          issues.push(`${worldPath}.planes: planes must contain 1..2 entries`)
        } else {
          const seen = new Set<string>()
          for (const plane of tracking.world.planes) {
            if (plane !== 'horizontal' && plane !== 'vertical') {
              issues.push(`${worldPath}.planes: unknown plane ${String(plane)}`)
            } else if (seen.has(plane)) {
              issues.push(`${worldPath}.planes: duplicate plane ${plane}`)
            }
            seen.add(String(plane))
          }
        }
      }
      if (tracking.world.occlusion !== undefined && tracking.world.occlusion !== 'none' && tracking.world.occlusion !== 'depth-if-available') {
        issues.push(`${worldPath}.occlusion: occlusion must be none or depth-if-available`)
      }
    }
  }
  if (tracking.segmentation !== undefined) {
    const segPath = `${path}.segmentation`
    if (!isPlainObject(tracking.segmentation)) {
      issues.push(`${segPath}: segmentation must be an object`)
    } else {
      for (const key of Object.keys(tracking.segmentation)) {
        if (!['background', 'assetUrl', 'assetSizeBytes'].includes(key)) {
          issues.push(`${segPath}.${key}: unknown segmentation field ${key}`)
        }
      }
      if (tracking.segmentation.background !== 'blur' && tracking.segmentation.background !== 'replace') {
        issues.push(`${segPath}.background: background must be blur or replace`)
      } else if (tracking.segmentation.background === 'replace') {
        if (!isHttpsUrl(tracking.segmentation.assetUrl, EFFECT_MAX_ASSET_URL_LENGTH)) {
          issues.push(`${segPath}.assetUrl: a replace background requires an https asset URL, at most ${EFFECT_MAX_ASSET_URL_LENGTH} characters`)
        }
        if (!isDeclaredSizeBytes(tracking.segmentation.assetSizeBytes)) {
          issues.push(`${segPath}.assetSizeBytes: assetSizeBytes must be an integer in 1..${EFFECT_MODEL_MAX_BYTES} (the 5 MiB per-asset cap)`)
        } else {
          totalBytes += tracking.segmentation.assetSizeBytes
        }
      } else {
        if (tracking.segmentation.assetUrl !== undefined || tracking.segmentation.assetSizeBytes !== undefined) {
          issues.push(`${segPath}: a blur background takes no assetUrl or assetSizeBytes`)
        }
      }
    }
  }
  // Anchors and segmentation cannot run together: an anchor effect runs
  // in the AR session (its photo is the AR view snapshot), while
  // segmentation runs only in the capture pipeline, so a spec combining
  // them would silently drop the segmentation. Mirrors the client
  // validator in modula-native PR #519.
  if (Array.isArray(tracking.anchors) && tracking.anchors.length > 0 && tracking.segmentation !== undefined) {
    issues.push(`${path}.segmentation: segmentation cannot be combined with anchors: anchor effects run in the AR session, which does not apply segmentation`)
  }
  if (tracking.triggers !== undefined) {
    if (!Array.isArray(tracking.triggers) || tracking.triggers.length > EFFECT_SPEC_MAX_TRIGGERS) {
      issues.push(`${path}.triggers: triggers must be an array of at most ${EFFECT_SPEC_MAX_TRIGGERS} entries`)
    } else {
      const triggerIds = new Set<string>()
      tracking.triggers.forEach((entry, index) => {
        const triggerPath = `${path}.triggers[${index}]`
        if (!isPlainObject(entry)) {
          issues.push(`${triggerPath}: trigger must be an object`)
          return
        }
        for (const key of Object.keys(entry)) {
          if (!['id', 'blendshape', 'threshold', 'anchorId', 'mode'].includes(key)) {
            issues.push(`${triggerPath}.${key}: unknown trigger field ${key}`)
          }
        }
        if (typeof entry.id !== 'string' || !EFFECT_ANCHOR_ID_PATTERN.test(entry.id) || entry.id.length > 40) {
          issues.push(`${triggerPath}.id: trigger id must be a lowercase slug (a-z, 0-9, hyphens), at most 40 characters`)
        } else if (triggerIds.has(entry.id)) {
          issues.push(`${triggerPath}.id: duplicate trigger id ${entry.id}`)
        } else {
          triggerIds.add(entry.id)
        }
        if (typeof entry.blendshape !== 'string' || !(EFFECT_BLENDSHAPES as readonly string[]).includes(entry.blendshape)) {
          issues.push(`${triggerPath}.blendshape: unknown blendshape ${String(entry.blendshape)}`)
        }
        if (typeof entry.threshold !== 'number' || !Number.isFinite(entry.threshold) || entry.threshold <= 0 || entry.threshold > 1) {
          issues.push(`${triggerPath}.threshold: threshold must be a finite number in (0, 1]`)
        }
        if (typeof entry.anchorId !== 'string' || !anchorIds.has(entry.anchorId)) {
          issues.push(`${triggerPath}.anchorId: anchorId must reference a declared anchor`)
        } else if (anchorAttach.get(entry.anchorId) !== 'face') {
          // Triggers are evaluated only from face tracking, so a trigger
          // on a world anchor could never fire. Mirrors the client
          // validator in modula-native PR #519.
          issues.push(`${triggerPath}.anchorId: anchorId must reference a face anchor: triggers are evaluated from face tracking only, so a world anchor can never fire`)
        }
        if (entry.mode !== 'show' && entry.mode !== 'hide' && entry.mode !== 'toggle') {
          issues.push(`${triggerPath}.mode: mode must be show, hide or toggle`)
        }
      })
    }
  }
  if (totalBytes > EFFECT_TRACKING_MAX_TOTAL_BYTES) {
    issues.push(`${path}: tracking assets total ${totalBytes} bytes, over the ${EFFECT_TRACKING_MAX_TOTAL_BYTES} byte (15 MiB) per-effect cap`)
  }
  return issues
}

/**
 * Validate the real bytes of a .glb model (Stage 2). The spec validator
 * can only check the declared size and URL; wherever the bytes are in
 * hand (Forge review tooling, the native loader) this checks the rest
 * of the model rules: glTF binary v2 container, within the per-asset
 * cap, self-contained (no uri references anywhere in the JSON chunk —
 * neither external files nor data URIs), and no script content.
 */
export function validateGlbAsset(bytes: Uint8Array): string[] {
  const issues: string[] = []
  if (bytes.length > EFFECT_MODEL_MAX_BYTES) {
    issues.push(`model is ${bytes.length} bytes, over the ${EFFECT_MODEL_MAX_BYTES} byte (5 MiB) per-asset cap`)
  }
  if (bytes.length < 20) {
    issues.push('model is too small to be a glTF binary (.glb) file')
    return issues
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0)
  if (magic !== 'glTF') {
    issues.push('model is not a glTF binary (.glb) file (bad magic)')
    return issues
  }
  if (view.getUint32(4, true) !== 2) {
    issues.push('glTF binary version must be 2')
  }
  if (view.getUint32(8, true) !== bytes.length) {
    issues.push('glTF binary length header does not match the file size')
  }
  const jsonLength = view.getUint32(12, true)
  const jsonType = String.fromCharCode(bytes[16] ?? 0, bytes[17] ?? 0, bytes[18] ?? 0, bytes[19] ?? 0)
  if (jsonType !== 'JSON' || 20 + jsonLength > bytes.length) {
    issues.push('glTF binary has no valid JSON chunk')
    return issues
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)))
  } catch {
    issues.push('glTF JSON chunk does not parse')
    return issues
  }
  const walk = (value: unknown, at: string) => {
    if (typeof value === 'string') {
      const lowered = value.toLowerCase()
      if (lowered.includes('javascript:') || lowered.includes('<script')) {
        issues.push(`${at}: script content is not allowed in a model`)
      }
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${at}[${index}]`))
      return
    }
    if (isPlainObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'uri') {
          issues.push(`${at}.uri: models must be self-contained; uri references (external or data) are not allowed`)
        }
        walk(child, `${at}.${key}`)
      }
    }
  }
  walk(parsed, 'gltf')
  return issues
}

/** The capabilities an effect requires, derived from its spec (single source of truth). */
export function deriveEffectCapabilities(spec: EffectSpec): EffectCapability[] {
  const capabilities = new Set<EffectCapability>()
  if (spec.version === 2 && spec.tracking) {
    const tracking = spec.tracking
    if (tracking.face) capabilities.add('face')
    if (tracking.world) capabilities.add('world')
    if (tracking.segmentation) capabilities.add('segmentation')
    for (const anchor of tracking.anchors ?? []) {
      capabilities.add(anchor.attach === 'face' ? 'face' : 'world')
    }
  }
  return EFFECT_CAPABILITIES.filter(capability => capabilities.has(capability))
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
    if (!['version', 'steps', 'parameters', 'tracking'].includes(key)) {
      issues.push(`${path}.${key}: unknown effect spec field ${key}`)
    }
  }
  if (spec.version !== 1 && spec.version !== 2) {
    issues.push(`${path}.version: effect spec version must be 1 or 2`)
  }
  if (spec.tracking !== undefined) {
    if (spec.version !== 2) {
      issues.push(`${path}.tracking: tracking requires effect spec version 2`)
    } else {
      issues.push(...validateEffectTracking(spec.tracking, `${path}.tracking`))
    }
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
  // A v2 spec whose tracking section does the work (anchors, segmentation)
  // may declare zero colour steps; every other spec needs at least one.
  const minSteps = spec.version === 2 && isPlainObject(spec.tracking) ? 0 : 1
  if (spec.steps.length < minSteps || spec.steps.length > EFFECT_SPEC_MAX_STEPS) {
    issues.push(`${path}.steps: steps must contain ${minSteps}..${EFFECT_SPEC_MAX_STEPS} entries`)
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
