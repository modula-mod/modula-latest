import {CompiledQuery} from 'kysely'
import {
  DirectoryService,
  PostgresDirectoryStore,
  type SqlExecutor,
} from '@modula/greenfield-directory'
import type {ModulaDb} from '../database/client.js'

/**
 * Directory persistence for the API (GF-D06-01, Child A).
 *
 * The package's Postgres store runs on a minimal SqlExecutor, so the API
 * adapts its existing Kysely pool instead of opening a second one. Raw
 * SQL via CompiledQuery keeps this adapter free of the generated
 * Database type: the directory tables are proof DDL (D03-5 pattern) with
 * no production migration yet, so there is no Database entry to extend.
 * M2 adds the tables to the Database type when it adopts the migration.
 */
export function createKyselyDirectoryExecutor(db: ModulaDb): SqlExecutor {
  return {
    async query<T = Record<string, unknown>>(text: string, params?: unknown[]) {
      const compiled = CompiledQuery.raw(text, params ?? [])
      const result = await db.executeQuery(compiled)
      // Kysely sets numAffectedRows only for INSERT/UPDATE/DELETE/MERGE,
      // whose rows are empty without RETURNING; SELECT leaves it undefined.
      // pg rowCount covers both, and deleteExpiredChallenges returns it.
      return {
        rows: result.rows as T[],
        rowCount:
          result.numAffectedRows === undefined
            ? result.rows.length
            : Number(result.numAffectedRows),
      }
    },
  }
}

export function createDirectoryService(db: ModulaDb): DirectoryService {
  return new DirectoryService(new PostgresDirectoryStore(createKyselyDirectoryExecutor(db)))
}
