import {randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {access, lstat, rename, unlink, writeFile} from 'node:fs/promises'
import {snapshotPath, type RecoverySample} from './recovery-status.js'

// Runs only inside the signing runner, after provider configuration succeeds.
// Vault documents the default HEAD codes at /vault/api-docs/system/health.
async function probeVault(address: string, request: typeof fetch): Promise<RecoverySample['vault']> {
  try {
    const url = new URL(address)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return 'unknown'
    url.pathname = url.pathname.replace(/\/$/, '') + '/v1/sys/health'
    const response = await request(url, {
      method: 'HEAD', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(4_000),
    })
    switch (response.status) {
      case 200: return 'active'
      case 503: return 'sealed'
      case 501: return 'uninitialized'
      case 429: return 'standby'
      default: return 'unknown'
    }
  } catch { return 'unknown' }
}

async function probeCredential(path: string): Promise<RecoverySample['credential']> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || !stat.size) return 'unavailable'
    await access(path, constants.R_OK)
    return 'present'
  } catch { return 'unavailable' }
}

export async function writeRecoveryStatus(address: string, tokenFile: string, path = snapshotPath, request = fetch) {
  const [vault, credential] = await Promise.all([probeVault(address, request), probeCredential(tokenFile)])
  const sample: RecoverySample = {observedAt: Date.now(), vault, credential}
  const temporary = path + '.' + randomUUID()
  await writeFile(temporary, JSON.stringify(sample), {mode: 0o640, flag: 'wx'})
  try { await rename(temporary, path) }
  catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

export function startRunnerHealth() {
  const {MODULA_SIGNING_HEALTH_ENABLED, MODULA_SIGNING_VAULT_ADDR, MODULA_SIGNING_VAULT_TOKEN_FILE} = process.env
  if (MODULA_SIGNING_HEALTH_ENABLED !== 'true') return () => {}
  let running = false
  let failed = false
  const report = async () => {
    if (running) return
    running = true
    try {
      await writeRecoveryStatus(MODULA_SIGNING_VAULT_ADDR?.trim() ?? '', MODULA_SIGNING_VAULT_TOKEN_FILE?.trim() ?? '')
      failed = false
    } catch {
      if (!failed) console.error('Signing health snapshot unavailable')
      failed = true
    } finally { running = false }
  }
  void report()
  const timer = setInterval(report, 30_000).unref()
  return () => clearInterval(timer)
}
