import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {access, readdir, rename, rm} from 'node:fs/promises'
import {join} from 'node:path'
import sharp from 'sharp'
import type {AttachmentPlaceholderDto} from '@modula/api-contracts'
import {generatePlaceholder} from './placeholder.js'

/**
 * Filesystem derivatives for attachments: a small thumbnail and a larger
 * preview still, both JPEG, stored next to the original under
 * `<mediaRoot>/attachments/` and advertised on the attachment DTO once their
 * keys are set (`thumbnail_key` / `preview_key`).
 *
 * Tools (all optional at runtime; a missing tool only means that derivative
 * is skipped, never a failed upload):
 * - `sharp` (bundled dep): resizes JPEG/PNG/WebP stills and the first
 *   frame of a GIF (sharp is not asked for an animated image, so both
 *   derivatives are still JPEGs -- what old clients get for an animated
 *   identity picture). It also reads HEIC
 *   metadata, but the prebuilt libvips ships libheif without an HEVC
 *   decoder, so HEIC pixels are decoded with `heif-convert` instead when
 *   that binary is present (Debian bookworm: `libheif-examples` plus
 *   `libde265-0`; the API image installs both — see
 *   `ops/docker/greenfield-api.Dockerfile`).
 * - `ffmpeg` (API image, `apt-get install ffmpeg`): extracts one poster
 *   frame from a video. No transcoding or HLS happens here; that is a
 *   separate, larger piece of work (see the media report).
 *
 * Every function in this module returns `null` on failure instead of
 * throwing, and leaves no partial files behind. Callers must treat a `null`
 * as "no derivatives yet" and keep the original upload `ready`.
 */

export const THUMBNAIL_LONG_EDGE_PX = 480
export const PREVIEW_LONG_EDGE_PX = 1280
export const DERIVATIVE_JPEG_QUALITY = 80

/** ffmpeg poster extraction budget; a single-frame seek is normally ~1s. */
const FFMPEG_TIMEOUT_MS = 60_000
const HEIF_CONVERT_TIMEOUT_MS = 30_000

export type DerivativeKind = 'thumbnail' | 'preview'

export function derivativeKey(attachmentId: string, kind: DerivativeKind): string {
  return kind === 'thumbnail' ? `${attachmentId}.thumb.jpg` : `${attachmentId}.preview.jpg`
}

export function derivativeUrl(publicApiUrl: string, attachmentId: string, kind: DerivativeKind): string {
  return `${publicApiUrl.replace(/\/+$/, '')}/v1/attachments/${attachmentId}/${kind}`
}

export type DerivativeResult = {thumbnailKey: string; previewKey: string; placeholder: AttachmentPlaceholderDto | null}

export type DerivativeInput = {
  /** Directory holding the originals, i.e. `<mediaRoot>/attachments`. */
  attachmentsDir: string
  attachmentId: string
  /** Absolute path of the stored original. */
  sourcePath: string
  mimeType: string
  /** Binary overrides (tests use a bogus path to prove the skip path). */
  ffmpegPath?: string
  heifConvertPath?: string
}

/**
 * Thumbnail + preview for a raster image. HEIC goes through `heif-convert`
 * first because sharp cannot decode HEVC pixels in this environment.
 */
export async function generateImageDerivatives(input: DerivativeInput): Promise<DerivativeResult | null> {
  const {attachmentsDir, attachmentId, sourcePath, mimeType} = input
  let stillPath = sourcePath
  let convertedHeic: string | null = null
  try {
    if (mimeType === 'image/heic') {
      convertedHeic = await convertHeicToJpeg(sourcePath, attachmentsDir, attachmentId, input.heifConvertPath ?? 'heif-convert')
      if (!convertedHeic) return null
      stillPath = convertedHeic
    }
    const thumbnailKey = derivativeKey(attachmentId, 'thumbnail')
    const previewKey = derivativeKey(attachmentId, 'preview')
    await writeResizedJpeg(stillPath, join(attachmentsDir, thumbnailKey), THUMBNAIL_LONG_EDGE_PX)
    await writeResizedJpeg(stillPath, join(attachmentsDir, previewKey), PREVIEW_LONG_EDGE_PX)
    return {thumbnailKey, previewKey, placeholder: await generatePlaceholder(stillPath)}
  } catch {
    await rm(join(attachmentsDir, derivativeKey(attachmentId, 'thumbnail')), {force: true})
    await rm(join(attachmentsDir, derivativeKey(attachmentId, 'preview')), {force: true})
    return null
  } finally {
    if (convertedHeic) await rm(convertedHeic, {force: true})
  }
}

/**
 * Thumbnail + preview for a video: one poster frame (1s in, or 0s for very
 * short clips), resized with sharp. Returns `null` when ffmpeg is absent.
 */
export async function generateVideoPoster(input: DerivativeInput): Promise<DerivativeResult | null> {
  const {attachmentsDir, attachmentId, sourcePath} = input
  const framePath = join(attachmentsDir, `${attachmentId}.poster-tmp.jpg`)
  try {
    const extracted = await extractVideoFrame(input.ffmpegPath ?? 'ffmpeg', sourcePath, framePath)
    if (!extracted) return null
    const thumbnailKey = derivativeKey(attachmentId, 'thumbnail')
    const previewKey = derivativeKey(attachmentId, 'preview')
    await writeResizedJpeg(framePath, join(attachmentsDir, thumbnailKey), THUMBNAIL_LONG_EDGE_PX)
    await writeResizedJpeg(framePath, join(attachmentsDir, previewKey), PREVIEW_LONG_EDGE_PX)
    return {thumbnailKey, previewKey, placeholder: await generatePlaceholder(framePath)}
  } catch {
    await rm(join(attachmentsDir, derivativeKey(attachmentId, 'thumbnail')), {force: true})
    await rm(join(attachmentsDir, derivativeKey(attachmentId, 'preview')), {force: true})
    return null
  } finally {
    await rm(framePath, {force: true})
  }
}

async function writeResizedJpeg(sourcePath: string, destPath: string, longEdgePx: number): Promise<void> {
  const tempPath = `${destPath}.${randomUUID()}.tmp`
  try {
    await sharp(sourcePath)
      .rotate()
      .resize(longEdgePx, longEdgePx, {fit: 'inside', withoutEnlargement: true})
      .jpeg({quality: DERIVATIVE_JPEG_QUALITY})
      .toFile(tempPath)
    await rename(tempPath, destPath)
  } catch (error) {
    await rm(tempPath, {force: true})
    throw error
  }
}

/**
 * Decode a HEIC file to a JPEG still with `heif-convert`.
 *
 * heif-convert writes one file per image in the container. A single-image
 * file lands exactly on the requested output path; a multi-image file is
 * written as `<output>-1.jpg`, `<output>-2.jpg`, … with the primary image
 * first. Either way the first candidate that exists is the still to use.
 * Sibling outputs are removed so a multi-image HEIC leaves nothing behind.
 */
async function convertHeicToJpeg(
  sourcePath: string,
  attachmentsDir: string,
  attachmentId: string,
  heifConvertPath: string,
): Promise<string | null> {
  const base = join(attachmentsDir, `${attachmentId}.heic-tmp.jpg`)
  const first = `${base.slice(0, -'.jpg'.length)}-1.jpg`
  try {
    await runCommand(heifConvertPath, [sourcePath, base], HEIF_CONVERT_TIMEOUT_MS)
    const candidates = [base, first]
    let chosen: string | null = null
    for (const candidate of candidates) {
      try {
        await access(candidate)
        chosen = candidate
        break
      } catch {
        // Try the next naming.
      }
    }
    if (!chosen) return null
    const prefix = `${attachmentId}.heic-tmp-`
    for (const name of await readdir(attachmentsDir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.jpg')) continue
      const path = join(attachmentsDir, name)
      if (path !== chosen) await rm(path, {force: true})
    }
    return chosen
  } catch {
    await rm(base, {force: true})
    await rm(first, {force: true})
    return null
  }
}

async function extractVideoFrame(ffmpegPath: string, sourcePath: string, framePath: string): Promise<boolean> {
  // Fast seek (`-ss` before `-i`). A clip shorter than the seek point yields
  // no frame, so retry from the start rather than failing the poster.
  for (const seek of ['1', '0']) {
    try {
      await runCommand(
        ffmpegPath,
        ['-v', 'error', '-ss', seek, '-i', sourcePath, '-frames:v', '1', '-q:v', '4', '-y', framePath],
        FFMPEG_TIMEOUT_MS,
      )
      await access(framePath)
      return true
    } catch {
      await rm(framePath, {force: true})
    }
  }
  return false
}

function runCommand(command: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, {timeout: timeoutMs}, error => {
      if (error) reject(error)
      else resolve()
    })
  })
}
