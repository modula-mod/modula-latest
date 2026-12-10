/**
 * Effect browser contracts (P9 Stage 1; Stage 2 spec v2).
 *
 * An effect is declarative data: a JSON pipeline of colour adjustments
 * plus optional LUT / overlay / frame asset references. Spec version 2
 * adds an optional tracking section (face / world anchors, person
 * segmentation, blendshape triggers) and the registry row carries the
 * derived capabilities list and spec version so the browser and clients
 * can filter by what a device can run. The native camera renders the
 * spec; the server stores, validates, reviews and serves it.
 */
export type EffectCategory =
  | 'colour'
  | 'light'
  | 'vintage'
  | 'mono'
  | 'mood'
  | 'portrait'
  | 'seasonal'
  | 'fun'

export type EffectKind = 'filter' | 'lut' | 'overlay' | 'frame'

export type EffectSurface = 'stories' | 'reels' | 'camera'

export type EffectStatus = 'approved' | 'withdrawn' | 'removed'

export type EffectCapability = 'face' | 'world' | 'segmentation'

export type EffectStepValue = number | {$param: string}

export type EffectSpecStep =
  | {op: 'brightness' | 'contrast' | 'saturation' | 'exposure' | 'temperature' | 'tint' | 'highlights' | 'shadows' | 'fade' | 'vignette' | 'grain' | 'sharpen' | 'blur'; value: EffectStepValue}
  | {op: 'lut'; assetUrl: string; intensity?: EffectStepValue}
  | {op: 'overlay'; assetUrl: string; blend?: 'normal' | 'multiply' | 'screen' | 'overlay'; opacity?: EffectStepValue}
  | {op: 'frame'; assetUrl: string}

export type EffectSpecParameter = {
  id: string
  label: string
  min: number
  max: number
  default: number
  step?: number
}

export type EffectBlendshape =
  | 'mouthOpen'
  | 'eyeBlinkLeft'
  | 'eyeBlinkRight'
  | 'smile'
  | 'browInnerUp'
  | 'cheekPuff'
  | 'tongueOut'

export type EffectTracking = {
  face?: {landmarks?: boolean; blendshapes?: EffectBlendshape[]}
  anchors?: Array<{id: string; attach: 'face' | 'world'; model: string; sizeBytes: number; scale?: number}>
  world?: {planes?: Array<'horizontal' | 'vertical'>; occlusion?: 'none' | 'depth-if-available'}
  segmentation?: {background: 'blur' | 'replace'; assetUrl?: string; assetSizeBytes?: number}
  triggers?: Array<{id: string; blendshape: EffectBlendshape; threshold: number; anchorId: string; mode: 'show' | 'hide' | 'toggle'}>
}

export type EffectSpec = {
  version: 1 | 2
  steps: EffectSpecStep[]
  parameters?: EffectSpecParameter[]
  tracking?: EffectTracking
}

export type EffectDto = {
  effectId: string
  slug: string
  title: string
  description: string
  category: EffectCategory
  kind: EffectKind
  spec: EffectSpec
  /** Stage 2: the spec format version of this effect (1 or 2). */
  specVersion: number
  /** Stage 2: device capabilities this effect requires (empty for v1). */
  capabilities: EffectCapability[]
  previewAssetUrl: string | null
  surfaces: EffectSurface[]
  authorHandle: string | null
  source: 'modula' | 'forge'
  sourceModuleId: string | null
  status: EffectStatus
  featured: boolean
  useCount: number
  favouriteCount: number
  favourited: boolean | null
  createdAt: string
  updatedAt: string
}

export type EffectCategoryDto = {
  category: EffectCategory
  count: number
}

export type EffectListDto = {
  items: EffectDto[]
  nextCursor: string | null
}

export type EffectApplyInput = {
  surface: EffectSurface
  subjectType?: 'story' | 'reel'
  subjectId?: string
}

export type EffectApplyDto = {
  effect: EffectDto
  useCount: number
}
