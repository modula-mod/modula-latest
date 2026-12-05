/**
 * Effect browser contracts (P9 Stage 1).
 *
 * An effect is declarative data: a JSON pipeline of colour adjustments
 * plus optional LUT / overlay / frame asset references. The native camera
 * renders the spec; the server stores, validates, reviews and serves it.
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

export type EffectSpec = {
  version: 1
  steps: EffectSpecStep[]
  parameters?: EffectSpecParameter[]
}

export type EffectDto = {
  effectId: string
  slug: string
  title: string
  description: string
  category: EffectCategory
  kind: EffectKind
  spec: EffectSpec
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
