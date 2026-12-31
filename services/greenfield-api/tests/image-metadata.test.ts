import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {describe, expect, it} from 'vitest'
import sharp from 'sharp'
import {
  displayDimensionsFromMetadata,
  probeImageDisplayDimensions,
} from '../src/domains/attachments/image-metadata.js'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

describe('image display dimensions (pure)', () => {
  it('applies every EXIF quarter turn and no other orientation', () => {
    for (const orientation of [undefined, 1, 2, 3, 4]) {
      expect(displayDimensionsFromMetadata({width: 120, height: 80, orientation}))
        .toEqual({width: 120, height: 80})
    }
    for (const orientation of [5, 6, 7, 8]) {
      expect(displayDimensionsFromMetadata({width: 120, height: 80, orientation}))
        .toEqual({width: 80, height: 120})
    }
  })

  it('prefers sharp autoOrient for a still', () => {
    expect(displayDimensionsFromMetadata({
      width: 120, height: 80, orientation: 1, autoOrient: {width: 80, height: 120},
    })).toEqual({width: 80, height: 120})
  })

  it('uses one frame, not the stacked height, for an animation', () => {
    expect(displayDimensionsFromMetadata({
      width: 320, height: 720, pages: 3, pageHeight: 240,
      autoOrient: {width: 320, height: 720},
    })).toEqual({width: 320, height: 240})
  })

  it('refuses missing, fractional and out-of-policy sizes', () => {
    expect(displayDimensionsFromMetadata({})).toBeNull()
    expect(displayDimensionsFromMetadata({width: 0, height: 80})).toBeNull()
    expect(displayDimensionsFromMetadata({width: 120.5, height: 80})).toBeNull()
    expect(displayDimensionsFromMetadata({width: 100_001, height: 80})).toBeNull()
    expect(displayDimensionsFromMetadata({width: 120, height: 80, autoOrient: {width: -1, height: 80}})).toBeNull()
  })
})

describe('image display dimensions (stored bytes)', () => {
  it('reads HEIC dimensions from metadata, with no pixel decoder', async () => {
    await expect(probeImageDisplayDimensions(join(fixturesDir, 'sample.heic'), 'image/heic'))
      .resolves.toEqual({width: 640, height: 420})
  })

  it('reports a portrait EXIF JPEG as portrait, and refuses a format mismatch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'modula-image-metadata-'))
    try {
      const jpeg = await sharp({create: {width: 1200, height: 800, channels: 3, background: {r: 9, g: 8, b: 7}}})
        .withMetadata({orientation: 6}).jpeg().toBuffer()
      const path = join(root, 'portrait.jpg')
      await writeFile(path, jpeg)
      await expect(probeImageDisplayDimensions(path, 'image/jpeg'))
        .resolves.toEqual({width: 800, height: 1200})
      // Signature verification runs first in the service; the probe still
      // refuses to take dimensions from a format other than the declared one.
      await expect(probeImageDisplayDimensions(path, 'image/png')).resolves.toBeNull()
      await expect(probeImageDisplayDimensions(path, 'video/mp4')).resolves.toBeNull()
      const broken = join(root, 'broken.jpg')
      await writeFile(broken, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
      await expect(probeImageDisplayDimensions(broken, 'image/jpeg')).resolves.toBeNull()
      await expect(probeImageDisplayDimensions(join(root, 'absent.jpg'), 'image/jpeg')).resolves.toBeNull()
    } finally {
      await rm(root, {recursive: true, force: true})
    }
  })
})
