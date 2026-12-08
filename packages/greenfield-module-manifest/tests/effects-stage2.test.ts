import {describe, expect, it} from 'vitest'
import {
  EFFECT_MODEL_MAX_BYTES,
  deriveEffectCapabilities,
  validateEffectSpec,
  validateGlbAsset,
} from '../src/effects.js'

// P9 Stage 2: spec v2 adds the tracking section (face / world anchors,
// segmentation, blendshape triggers). v2 is additive — every v1 spec
// must keep validating, and a v1 spec carrying tracking must fail.

const validFaceSpec = {
  version: 2,
  steps: [{op: 'saturation', value: 0.1}],
  tracking: {
    face: {landmarks: true, blendshapes: ['mouthOpen', 'eyeBlinkLeft']},
    anchors: [{id: 'glasses', attach: 'face', model: 'https://cdn.example.com/glasses.glb', sizeBytes: 1_200_000, scale: 1}],
    triggers: [{id: 'mouth-pop', blendshape: 'mouthOpen', threshold: 0.6, anchorId: 'glasses', mode: 'toggle'}],
  },
}

const validWorldSpec = {
  version: 2,
  steps: [],
  tracking: {
    world: {planes: ['horizontal'], occlusion: 'depth-if-available'},
    anchors: [{id: 'plant', attach: 'world', model: 'https://cdn.example.com/plant.glb', sizeBytes: 2_000_000}],
  },
}

/** Build a minimal self-contained GLB: header + JSON chunk + BIN chunk. */
function buildGlb(json: unknown, extraBytes = 0): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const paddedJson = Math.ceil(jsonBytes.length / 4) * 4
  const binLength = extraBytes
  const total = 12 + 8 + paddedJson + (binLength > 0 ? 8 + binLength : 0)
  const bytes = new Uint8Array(total)
  const view = new DataView(bytes.buffer)
  bytes.set([0x67, 0x6c, 0x54, 0x46], 0) // 'glTF'
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, paddedJson, true)
  bytes.set([0x4a, 0x53, 0x4f, 0x4e], 16) // 'JSON'
  bytes.set(jsonBytes, 20)
  for (let i = 20 + jsonBytes.length; i < 20 + paddedJson; i += 1) bytes[i] = 0x20
  if (binLength > 0) {
    const at = 20 + paddedJson
    view.setUint32(at, binLength, true)
    bytes.set([0x42, 0x49, 0x4e, 0x00], at + 4) // 'BIN\0'
  }
  return bytes
}

const minimalGltf = {
  asset: {version: '2.0'},
  scene: 0,
  scenes: [{nodes: [0]}],
  nodes: [{}],
  meshes: [{primitives: [{attributes: {POSITION: 0}}]}],
  buffers: [{byteLength: 12}],
  bufferViews: [{buffer: 0, byteOffset: 0, byteLength: 12}],
  accessors: [{bufferView: 0, componentType: 5126, count: 1, type: 'VEC3', max: [0, 0, 0], min: [0, 0, 0]}],
}

describe('validateEffectSpec v2 (Stage 2 tracking)', () => {
  it('accepts a valid face-tracking spec and derives the face capability', () => {
    expect(validateEffectSpec(validFaceSpec)).toEqual([])
    expect(deriveEffectCapabilities(validFaceSpec as never)).toEqual(['face'])
  })

  it('accepts a valid world spec with zero colour steps', () => {
    expect(validateEffectSpec(validWorldSpec)).toEqual([])
    expect(deriveEffectCapabilities(validWorldSpec as never)).toEqual(['world'])
  })

  it('rejects anchors combined with segmentation (segmentation never reaches AR-path output)', () => {
    const spec = structuredClone(validWorldSpec) as any
    spec.tracking.segmentation = {background: 'replace', assetUrl: 'https://cdn.example.com/beach.png', assetSizeBytes: 900_000}
    expect(validateEffectSpec(spec).join(' ')).toMatch(/segmentation cannot be combined with anchors/)
    const faceAnchors = structuredClone(validFaceSpec) as any
    faceAnchors.tracking.segmentation = {background: 'blur'}
    expect(validateEffectSpec(faceAnchors).join(' ')).toMatch(/segmentation cannot be combined with anchors/)
  })

  it('rejects a trigger whose anchorId references a non-face (world) anchor', () => {
    const spec = structuredClone(validWorldSpec) as any
    spec.tracking.triggers = [{id: 'plant-pop', blendshape: 'mouthOpen', threshold: 0.5, anchorId: 'plant', mode: 'show'}]
    expect(validateEffectSpec(spec).join(' ')).toMatch(/must reference a face anchor/)
  })

  it('accepts a segmentation-only blur spec', () => {
    const spec = {version: 2, steps: [], tracking: {segmentation: {background: 'blur'}}}
    expect(validateEffectSpec(spec)).toEqual([])
    expect(deriveEffectCapabilities(spec as never)).toEqual(['segmentation'])
  })

  it('keeps v1 specs valid and capability-free (regression)', () => {
    const v1 = {version: 1, steps: [{op: 'temperature', value: 0.35}]}
    expect(validateEffectSpec(v1)).toEqual([])
    expect(deriveEffectCapabilities(v1 as never)).toEqual([])
  })

  it('rejects tracking on a v1 spec and unknown spec versions', () => {
    expect(validateEffectSpec({version: 1, steps: [{op: 'fade', value: 0.1}], tracking: {segmentation: {background: 'blur'}}}).join(' ')).toMatch(/tracking requires effect spec version 2/)
    expect(validateEffectSpec({version: 3, steps: []}).join(' ')).toMatch(/version must be 1 or 2/)
  })

  it('rejects a v2 spec with no steps and no tracking', () => {
    expect(validateEffectSpec({version: 2, steps: []}).join(' ')).toMatch(/steps must contain 1\.\.12/)
  })

  it('rejects non-https and non-.glb model URLs', () => {
    const http = structuredClone(validFaceSpec) as any
    http.tracking.anchors[0].model = 'http://cdn.example.com/glasses.glb'
    expect(validateEffectSpec(http).join(' ')).toMatch(/https URL of a \.glb/)
    const gltf = structuredClone(validFaceSpec) as any
    gltf.tracking.anchors[0].model = 'https://cdn.example.com/glasses.gltf'
    expect(validateEffectSpec(gltf).join(' ')).toMatch(/https URL of a \.glb/)
  })

  it('rejects an oversized model and an over-cap effect total', () => {
    const big = structuredClone(validFaceSpec) as any
    big.tracking.anchors[0].sizeBytes = EFFECT_MODEL_MAX_BYTES + 1
    expect(validateEffectSpec(big).join(' ')).toMatch(/5 MiB per-asset cap/)
    const total = {
      version: 2,
      steps: [],
      tracking: {
        anchors: [
          {id: 'a-one', attach: 'world', model: 'https://cdn.example.com/a.glb', sizeBytes: EFFECT_MODEL_MAX_BYTES},
          {id: 'a-two', attach: 'world', model: 'https://cdn.example.com/b.glb', sizeBytes: EFFECT_MODEL_MAX_BYTES},
          {id: 'a-three', attach: 'world', model: 'https://cdn.example.com/c.glb', sizeBytes: EFFECT_MODEL_MAX_BYTES},
          {id: 'a-four', attach: 'world', model: 'https://cdn.example.com/d.glb', sizeBytes: 1},
        ],
      },
    }
    expect(validateEffectSpec(total).join(' ')).toMatch(/15 MiB\) per-effect cap/)
  })

  it('rejects unknown blendshapes, dangling triggers and bad trigger thresholds', () => {
    const badShape = structuredClone(validFaceSpec) as any
    badShape.tracking.face.blendshapes = ['wink']
    expect(validateEffectSpec(badShape).join(' ')).toMatch(/unknown blendshape wink/)
    const dangling = structuredClone(validFaceSpec) as any
    dangling.tracking.triggers[0].anchorId = 'nope'
    expect(validateEffectSpec(dangling).join(' ')).toMatch(/must reference a declared anchor/)
    const badThreshold = structuredClone(validFaceSpec) as any
    badThreshold.tracking.triggers[0].threshold = 0
    expect(validateEffectSpec(badThreshold).join(' ')).toMatch(/threshold/)
  })

  it('rejects a replace background without an asset and a blur background with one', () => {
    const noAsset = {version: 2, steps: [], tracking: {segmentation: {background: 'replace'}}}
    expect(validateEffectSpec(noAsset).join(' ')).toMatch(/assetUrl/)
    const blurWithAsset = {
      version: 2,
      steps: [],
      tracking: {segmentation: {background: 'blur', assetUrl: 'https://cdn.example.com/x.png', assetSizeBytes: 10}},
    }
    expect(validateEffectSpec(blurWithAsset).join(' ')).toMatch(/takes no assetUrl/)
  })

  it('rejects unknown tracking fields (closed set)', () => {
    const spec = structuredClone(validFaceSpec) as any
    spec.tracking.faceDataExport = true
    expect(validateEffectSpec(spec).join(' ')).toMatch(/unknown tracking field faceDataExport/)
  })
})

describe('validateGlbAsset (Stage 2 model bytes)', () => {
  it('accepts a minimal self-contained GLB', () => {
    expect(validateGlbAsset(buildGlb(minimalGltf, 12))).toEqual([])
  })

  it('rejects a model with an external image reference', () => {
    const withUri = {...minimalGltf, images: [{uri: 'https://evil.example.com/texture.png'}]}
    expect(validateGlbAsset(buildGlb(withUri, 12)).join(' ')).toMatch(/self-contained/)
  })

  it('rejects a model with an embedded data URI', () => {
    const withDataUri = {...minimalGltf, buffers: [{byteLength: 12, uri: 'data:application/octet-stream;base64,AAAA'}]}
    expect(validateGlbAsset(buildGlb(withDataUri, 12)).join(' ')).toMatch(/self-contained/)
  })

  it('rejects script content inside the model JSON', () => {
    const scripted = {...minimalGltf, extras: {onclick: '<script>alert(1)</script>'}}
    expect(validateGlbAsset(buildGlb(scripted, 12)).join(' ')).toMatch(/script content/)
  })

  it('rejects an uppercase SCRIPT tag in nested extras (case-insensitive scan)', () => {
    const scripted = {...minimalGltf, extras: {note: '<SCRIPT>alert(1)</SCRIPT>'}}
    expect(validateGlbAsset(buildGlb(scripted, 12)).join(' ')).toMatch(/script content/)
  })

  it('rejects a mixed-case javascript: string in nested extras (case-insensitive scan)', () => {
    const scripted = {...minimalGltf, extras: {link: 'JaVaScRiPt:alert(1)'}}
    expect(validateGlbAsset(buildGlb(scripted, 12)).join(' ')).toMatch(/script content/)
  })

  it('rejects a script tag nested inside an array in extras', () => {
    const scripted = {...minimalGltf, extras: {tags: ['ok', '<script>alert(1)</script>']}}
    expect(validateGlbAsset(buildGlb(scripted, 12)).join(' ')).toMatch(/script content/)
  })

  it('rejects a javascript: string nested inside an array in extras', () => {
    const scripted = {...minimalGltf, extras: {links: [['javascript:alert(1)']]}}
    expect(validateGlbAsset(buildGlb(scripted, 12)).join(' ')).toMatch(/script content/)
  })

  it('rejects non-GLB bytes and an oversized model', () => {
    expect(validateGlbAsset(new Uint8Array([1, 2, 3])).join(' ')).toMatch(/too small/)
    expect(validateGlbAsset(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])).join(' ')).toMatch(/not a glTF/)
    const oversized = new Uint8Array(EFFECT_MODEL_MAX_BYTES + 1)
    oversized.set(buildGlb(minimalGltf, 12).subarray(0, 64), 0)
    expect(validateGlbAsset(oversized).join(' ')).toMatch(/per-asset cap/)
  })
})
