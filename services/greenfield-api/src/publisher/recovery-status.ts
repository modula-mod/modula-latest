import {constants} from 'node:fs'
import {open} from 'node:fs/promises'
import {z} from 'zod'

// One-way, advisory telemetry only. No signing decision consumes this file.
export const snapshotPath = '/run/modula-signing-health/status.json'
const sample = z.object({
  observedAt: z.number().int().positive(),
  vault: z.enum(['active', 'sealed', 'standby', 'uninitialized', 'unknown']),
  credential: z.enum(['present', 'unavailable']),
}).strict()
export type RecoverySample = z.infer<typeof sample>

export async function readRecoveryStatus(path = snapshotPath, now = Date.now()) {
  const unknown = {observedAt: null, vault: 'unknown', credential: 'unknown'} as const
  try {
    // Treat any data supplied by the runner as untrusted. Never follow a link,
    // wait on a pipe, return raw errors, or relay additional fields.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await file.stat()).isFile()) return unknown
      const buffer = Buffer.alloc(513)
      const {bytesRead} = await file.read(buffer)
      if (bytesRead > 512) return unknown
      const value = sample.parse(JSON.parse(buffer.toString('utf8', 0, bytesRead)))
      const age = now - value.observedAt
      if (age < 0 || age > 90_000) return unknown
      return value
    } finally { await file.close() }
  } catch { return unknown }
}
