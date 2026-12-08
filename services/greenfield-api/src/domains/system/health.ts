import {constants as fsConstants} from 'node:fs'
import {access, statfs} from 'node:fs/promises'
import type {ModulaDb} from '../../database/client.js'
import type {AppConfig} from '../../config/index.js'
import {migrateStatus} from '../../database/migrate.js'

export async function checkReadiness(db: ModulaDb, config: AppConfig) {
  await db.selectFrom('schema_metadata').select('key').limit(1).execute()
  const status = await migrateStatus(config.migratorDatabaseUrl)
  // The schema being behind the code is a hard failure: migrations the code
  // expects have not run, so the code cannot serve. The schema being ahead
  // of the code is the rollback case and must not fail readiness: the deploy
  // gates proved old code serves every exercised path on a newer schema, and
  // the rollback procedure waits on this endpoint. Unknown (newer)
  // migrations are therefore tolerated.
  if (status.pending.length > 0) {
    return {ok: false as const, reason: 'pending migrations'}
  }
  if ((status.tampered ?? []).length > 0) {
    return {ok: false as const, reason: 'migration checksum mismatch'}
  }
  const currentMigration = status.applied.at(-1) ?? null
  // The expected-migration pin only binds when the applied tip is a
  // migration this code knows. When the tip is newer than the code, the pin
  // names the code's own tip and the schema has legitimately moved past it.
  const tipIsAheadOfCode = currentMigration !== null && status.unknown.includes(currentMigration)
  if (
    config.expectedMigration &&
    !tipIsAheadOfCode &&
    currentMigration !== config.expectedMigration
  ) {
    return {ok: false as const, reason: 'migration mismatch'}
  }
  const seed = await db
    .selectFrom('schema_metadata')
    .select('value')
    .where('key', '=', 'seed_version')
    .executeTakeFirst()
  if (!seed || seed.value === 'none') {
    return {ok: false as const, reason: 'seed missing'}
  }
  try {
    await access(config.mediaRoot, fsConstants.R_OK | fsConstants.W_OK)
    const filesystem = await statfs(config.mediaRoot)
    const freeBytes = Number(filesystem.bavail) * Number(filesystem.bsize)
    if (!Number.isSafeInteger(freeBytes) || freeBytes < config.minStorageFreeBytes) {
      return {ok: false as const, reason: 'critical storage pressure'}
    }
  } catch {
    return {ok: false as const, reason: 'critical storage unavailable'}
  }
  return {ok: true as const}
}
