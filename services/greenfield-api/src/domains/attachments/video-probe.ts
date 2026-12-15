import {execFile} from 'node:child_process'

/**
 * Canonical video metadata from the stored bytes, never from client hints.
 *
 * A bounded `ffprobe` (shipped with the `ffmpeg` package the API image
 * already installs for poster frames — see `ops/docker/greenfield-api.Dockerfile`)
 * reads the container duration and the first real video stream's display
 * dimensions: sample-aspect-ratio applied, then rotation (stream side data
 * or the legacy `rotate` tag) so a portrait phone clip stored as landscape
 * pixels with a 90-degree matrix reports portrait dimensions.
 *
 * Probing is best-effort by design, exactly like derivatives: a missing
 * binary, a timeout or an undecodable container must never fail an upload
 * whose bytes already passed signature and size policy. Callers get a
 * machine-readable failure reason and log it deliberately instead of
 * swallowing it, and the canonical columns simply stay null until the
 * backfill script can fill them.
 */

export type VideoMetadata = {durationSeconds: number; width: number; height: number}

export type VideoProbeResult =
  | {ok: true; metadata: VideoMetadata}
  | {ok: false; reason: VideoProbeFailure}

export type VideoProbeFailure =
  | 'ffprobe_unavailable'
  | 'ffprobe_timeout'
  | 'ffprobe_failed'
  | 'invalid_output'
  | 'no_video_stream'
  | 'invalid_metadata'

/** Container metadata only; ffprobe never decodes frames here. */
export const FFPROBE_TIMEOUT_MS = 10_000
const FFPROBE_MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_DURATION_SECONDS = 7 * 24 * 60 * 60
const MAX_DIMENSION_PX = 100_000

export async function probeVideoMetadata(
  sourcePath: string,
  options: {ffprobePath?: string; timeoutMs?: number} = {},
): Promise<VideoProbeResult> {
  let stdout: string
  try {
    stdout = await runFfprobe(options.ffprobePath ?? 'ffprobe', sourcePath, options.timeoutMs ?? FFPROBE_TIMEOUT_MS)
  } catch (error) {
    const code = (error as {code?: unknown; killed?: unknown; signal?: unknown})?.code
    if (code === 'ENOENT') return {ok: false, reason: 'ffprobe_unavailable'}
    if ((error as {killed?: unknown})?.killed === true) return {ok: false, reason: 'ffprobe_timeout'}
    return {ok: false, reason: 'ffprobe_failed'}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return {ok: false, reason: 'invalid_output'}
  }
  return parseFfprobeOutput(parsed)
}

function runFfprobe(command: string, sourcePath: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [
        '-v', 'error',
        // The path is server-generated, but a hostile container must not be
        // able to talk ffprobe into opening a network or pipe protocol.
        '-protocol_whitelist', 'file',
        '-show_entries',
        'stream=codec_type,width,height,duration,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation:stream_disposition=attached_pic:format=duration',
        '-of', 'json',
        sourcePath,
      ],
      {timeout: timeoutMs, maxBuffer: FFPROBE_MAX_OUTPUT_BYTES, killSignal: 'SIGKILL'},
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}

/** Pure ffprobe-JSON reader, exported so rotation/SAR rules are unit-tested. */
export function parseFfprobeOutput(value: unknown): VideoProbeResult {
  if (!value || typeof value !== 'object') return {ok: false, reason: 'invalid_output'}
  const root = value as {streams?: unknown; format?: unknown}
  if (!Array.isArray(root.streams)) return {ok: false, reason: 'invalid_output'}
  // An attached picture (cover art) is a video stream to ffprobe; it is not
  // the clip, and its dimensions must never become the canonical ones.
  const stream = root.streams.find((item): item is Record<string, unknown> =>
    Boolean(item) && typeof item === 'object'
    && (item as Record<string, unknown>).codec_type === 'video'
    && (item as {disposition?: {attached_pic?: unknown}}).disposition?.attached_pic !== 1)
  if (!stream) return {ok: false, reason: 'no_video_stream'}

  const format = root.format && typeof root.format === 'object' ? root.format as Record<string, unknown> : {}
  const durationSeconds = validDuration(format.duration) ?? validDuration(stream.duration)
  const dimensions = displayDimensions(stream)
  if (durationSeconds === null || !dimensions) return {ok: false, reason: 'invalid_metadata'}
  return {ok: true, metadata: {durationSeconds, ...dimensions}}
}

function validDuration(value: unknown): number | null {
  const seconds = typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN
  return Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_DURATION_SECONDS ? seconds : null
}

function displayDimensions(stream: Record<string, unknown>): {width: number; height: number} | null {
  const codedWidth = positiveInteger(stream.width)
  const codedHeight = positiveInteger(stream.height)
  if (codedWidth === null || codedHeight === null) return null
  // Non-square pixels: the display width is the coded width scaled by the
  // sample aspect ratio. Phone video is 1:1, so this is normally a no-op.
  let width = codedWidth
  const sar = typeof stream.sample_aspect_ratio === 'string'
    ? /^(\d+):(\d+)$/.exec(stream.sample_aspect_ratio)
    : null
  if (sar) {
    const numerator = Number(sar[1])
    const denominator = Number(sar[2])
    if (numerator > 0 && denominator > 0) width = Math.round((codedWidth * numerator) / denominator)
  }
  const height = codedHeight
  const rotation = normalizedRotation(stream)
  const display = rotation === 90 || rotation === 270 ? {width: height, height: width} : {width, height}
  return display.width > 0 && display.height > 0
    && display.width <= MAX_DIMENSION_PX && display.height <= MAX_DIMENSION_PX
    ? display
    : null
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Display rotation in [0, 360). Modern containers carry it as stream side
 * data (ffprobe reports a portrait iPhone clip as -90); older ones use the
 * `rotate` tag. Either sign swaps the axes for a quarter turn, which is all
 * canonical dimensions need.
 */
function normalizedRotation(stream: Record<string, unknown>): number {
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : []
  let raw: number | null = null
  for (const item of sideData) {
    const rotation = item && typeof item === 'object' ? (item as Record<string, unknown>).rotation : undefined
    if (typeof rotation === 'number' && Number.isFinite(rotation)) { raw = rotation; break }
  }
  if (raw === null) {
    const tags = stream.tags && typeof stream.tags === 'object' ? stream.tags as Record<string, unknown> : {}
    const rotate = typeof tags.rotate === 'string' || typeof tags.rotate === 'number' ? Number(tags.rotate) : Number.NaN
    if (Number.isFinite(rotate)) raw = rotate
  }
  if (raw === null) return 0
  return ((Math.round(raw) % 360) + 360) % 360
}
