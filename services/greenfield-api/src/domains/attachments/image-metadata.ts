import sharp from 'sharp'

/**
 * Canonical display dimensions for a newly stored image, read from the
 * stored bytes and never from client hints.
 *
 * The header parser in service.ts stays the upload gate for JPEG/PNG/WebP:
 * it proves a plausible coded size from a bounded prefix before anything
 * is renamed into place. It cannot see two things clients need to lay
 * media out without a jump or a wrong aspect:
 *
 * - HEIC has no dimensions in that parser, so every HEIC upload (the
 *   default iPhone still) was stored with null width/height even though
 *   the bundled sharp/libvips reads HEIF metadata fine. Only HEVC pixel
 *   decoding needs heif-convert; metadata does not.
 * - A portrait phone JPEG is usually landscape pixels plus an EXIF
 *   orientation. The derivatives already apply that orientation
 *   (sharp .rotate()), so storing the coded size made the canonical
 *   dimensions disagree with the thumbnail, preview and every viewer
 *   that honours EXIF.
 *
 * This probe therefore reads metadata only -- no pixel decode, no
 * external fetch, a server-generated path -- for images whose signature
 * already matched the declared type, and requires sharp's own format
 * verdict to agree with that type. It is best-effort exactly like the
 * video probe and the derivatives: any failure returns null and the
 * caller keeps the header dimensions (or null for HEIC) rather than
 * failing an upload whose bytes passed signature and size policy.
 *
 * Scope is new uploads only. Nothing here scans or rewrites existing
 * rows or files.
 */

export type ImageDisplayDimensions = {width: number; height: number}

/** Same per-axis ceiling the header parser enforces. */
const MAX_DIMENSION_PX = 100_000

const SHARP_FORMAT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heif',
}

export async function probeImageDisplayDimensions(
  sourcePath: string,
  mimeType: string,
): Promise<ImageDisplayDimensions | null> {
  const expectedFormat = SHARP_FORMAT_BY_MIME[mimeType]
  if (!expectedFormat) return null
  try {
    // limitInputPixels keeps sharp's own decompression-bomb ceiling in
    // force even though metadata() does not decode pixels.
    const metadata = await sharp(sourcePath, {limitInputPixels: true}).metadata()
    if (metadata.format !== expectedFormat) return null
    return displayDimensionsFromMetadata(metadata)
  } catch {
    return null
  }
}

type ImageMetadataLike = {
  width?: number
  height?: number
  orientation?: number
  pages?: number
  pageHeight?: number
  autoOrient?: {width: number; height: number}
}

/**
 * Pure metadata reader, exported so orientation and animation rules are
 * unit-tested without crafting a file per case.
 */
export function displayDimensionsFromMetadata(
  metadata: ImageMetadataLike,
): ImageDisplayDimensions | null {
  // An animated image reports the stacked height of every frame; one
  // frame is what a viewer lays out, so pageHeight wins and the
  // precomputed autoOrient (derived from the stacked size) is ignored.
  if ((metadata.pages ?? 1) > 1 && metadata.pageHeight !== undefined) {
    return oriented(metadata.width, metadata.pageHeight, metadata.orientation)
  }
  // autoOrient is sharp's own display size: EXIF orientation for JPEG,
  // the container rotation for HEIF. Prefer it so canonical dimensions
  // always agree with the .rotate() derivatives.
  if (metadata.autoOrient) {
    return valid(metadata.autoOrient.width, metadata.autoOrient.height)
  }
  return oriented(metadata.width, metadata.height, metadata.orientation)
}

function oriented(
  width: number | undefined,
  height: number | undefined,
  orientation: number | undefined,
): ImageDisplayDimensions | null {
  if (width === undefined || height === undefined) return null
  // EXIF orientations 5-8 are the quarter turns (with or without a
  // mirror); 1-4 keep the axes.
  const quarterTurn = orientation !== undefined && orientation >= 5 && orientation <= 8
  return quarterTurn ? valid(height, width) : valid(width, height)
}

function valid(width: number, height: number): ImageDisplayDimensions | null {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height)
    && width > 0 && height > 0 && width <= MAX_DIMENSION_PX && height <= MAX_DIMENSION_PX
    ? {width, height}
    : null
}
