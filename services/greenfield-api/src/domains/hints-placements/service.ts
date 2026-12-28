import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {validateGubicManifest} from '../../gubic/manifest.js'
import {GreenfieldGubicService} from '../../modules/gubic-service.js'
import {moduleError} from '../../modules/module-errors.js'
import {VAULT_NOTES_MODULE_ID} from '../../modules/vault-notes-functions.js'
import {deleteImpact, hintAbsence, presentObjective, sharingWarning, type PlacementHome} from './logic.js'

const bad = (message: string) => moduleError('VALIDATION_FAILED', message)
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/

function text(value: unknown, name: string, max = 160): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw bad(`${name} is required`)
  return value.trim()
}
function recordName(data: unknown, fallback: string): string {
  const value = data && typeof data === 'object' ? data as Record<string, unknown> : {}
  for (const key of ['name', 'title']) {
    if (typeof value[key] === 'string' && (value[key] as string).trim()) return (value[key] as string).trim().slice(0, 240)
  }
  return fallback
}

export class HintsPlacementsService {
  readonly catalogue: GreenfieldGubicService

  constructor(private readonly db: ModulaDb, config: AppConfig) {
    this.catalogue = new GreenfieldGubicService(db, config)
  }

  // ---- 495: developer hint ladder, exact version, one level at a time ----
  // The pack lives in the reviewed Gubic submission manifest, so Forge/Gubic
  // review already covers spoiler labelling and the rights attestation, and
  // no second publishing path exists. Reveal state is account-private and
  // keyed by game version: an update never carries stale hints forward.
  // Native namespaced game storage (#767) and game length (#510) are
  // untouched; the client passes an objective id only when the player asks.

  private async pack(accountId: string, gameId: string, gameVersion: string) {
    if (!SEMVER.test(gameVersion)) throw bad('version must be the exact semver of the installed game')
    // Access first, before any pack row is read: published catalogue game,
    // currently available, paid entitlement held, and that exact version a
    // verified unrevoked registry release. An approved submission for an
    // unreleased version, a revoked release, a region-restricted game or a
    // paid game the caller does not own all read as plain absence.
    if (!await this.catalogue.exactVersionAccess(accountId, gameId, gameVersion)) return null
    const row = await this.db.selectFrom('greenfield_gubic_submissions')
      .select(['manifest', 'version']).where('game_id', '=', gameId)
      .where('version', '=', gameVersion).where('status', '=', 'approved').executeTakeFirst()
    if (!row) return null
    let manifest
    try { manifest = validateGubicManifest(row.manifest) } catch { return null }
    // validateGubicManifest already binds hintPack.gameVersion to the
    // manifest version; re-check the row so a mismatched row can never serve.
    if (!manifest.hintPack || manifest.hintPack.gameVersion !== gameVersion || row.version !== gameVersion) return null
    return manifest.hintPack
  }

  async hints(accountId: string, gameId: string, query: Record<string, unknown>) {
    const gameVersion = text(query.version, 'version', 80)
    const pack = await this.pack(accountId, gameId, gameVersion)
    if (!pack) return hintAbsence(gameId, gameVersion)
    const state = await this.db.selectFrom('greenfield_gubic_hint_reveals').selectAll()
      .where('account_id', '=', accountId).where('game_id', '=', gameId)
      .where('game_version', '=', gameVersion).execute()
    const byObjective = new Map(state.map(row => [row.objective_id, row.revealed_count]))
    return {
      available: true as const, gameId, gameVersion, source: 'developer-hint-pack' as const,
      objectives: pack.objectives.map(objective => presentObjective(objective, byObjective.get(objective.id) ?? 0)),
    }
  }

  async reveal(accountId: string, gameId: string, objectiveId: string, body: Record<string, unknown>) {
    const gameVersion = text(body.version, 'version', 80)
    const pack = await this.pack(accountId, gameId, gameVersion)
    if (!pack) return hintAbsence(gameId, gameVersion)
    const objective = pack.objectives.find(item => item.id === objectiveId)
    if (!objective) throw moduleError('NOT_FOUND', 'That objective is not in the developer hint pack for this version')
    // One level per explicit request, in a transaction so two taps cannot
    // skip a level or reveal the solution early.
    const revealed = await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_gubic_hint_reveals').selectAll()
        .where('account_id', '=', accountId).where('game_id', '=', gameId)
        .where('game_version', '=', gameVersion).where('objective_id', '=', objectiveId)
        .forUpdate().executeTakeFirst()
      const next = Math.min((row?.revealed_count ?? 0) + 1, objective.hints.length)
      const now = new Date()
      await trx.insertInto('greenfield_gubic_hint_reveals').values({
        account_id: accountId, game_id: gameId, game_version: gameVersion, objective_id: objectiveId,
        revealed_count: next, created_at: now, updated_at: now,
      }).onConflict(oc => oc.columns(['account_id', 'game_id', 'game_version', 'objective_id'])
        .doUpdateSet({revealed_count: next, updated_at: now})).execute()
      return next
    })
    return {available: true as const, gameId, gameVersion, objective: presentObjective(objective, revealed)}
  }

  // ---- 497: one note record, many placement rows, no original ----------
  // Notes and folders stay generic Vault module records. A placement can
  // only join the caller's own live note to their own live folder, so it
  // cannot create a folder cycle (notes are never folders) and search keeps
  // one document per note record. Legacy data.folderId was backfilled as an
  // equal placement by the migration, not kept as a privileged original.

  private async ownRecord(accountId: string, collection: 'note' | 'folder', recordId: string) {
    const row = await this.db.selectFrom('greenfield_module_records').selectAll()
      .where('record_id', '=', recordId).where('account_id', '=', accountId)
      .where('module_id', '=', VAULT_NOTES_MODULE_ID).where('collection', '=', collection)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', collection === 'note' ? 'Note not found' : 'Folder not found')
    return row
  }

  private async homes(accountId: string, noteId: string): Promise<PlacementHome[]> {
    const rows = await this.db.selectFrom('greenfield_vault_note_placements as p')
      .innerJoin('greenfield_module_records as f', 'f.record_id', 'p.folder_record_id')
      .select(['p.folder_record_id as folder_id', 'p.created_at as placed_at', 'f.data as folder_data', 'f.visibility as folder_visibility'])
      .where('p.account_id', '=', accountId).where('p.note_record_id', '=', noteId)
      .where('f.account_id', '=', accountId).where('f.deleted_at', 'is', null)
      .orderBy('p.created_at').execute()
    return rows.map(row => ({
      folderId: row.folder_id, name: recordName(row.folder_data, 'Folder'),
      visibility: row.folder_visibility, placedAt: new Date(row.placed_at).toISOString(),
    }))
  }

  async placements(accountId: string, noteId: string) {
    await this.ownRecord(accountId, 'note', noteId)
    return {noteId, homes: await this.homes(accountId, noteId), original: null}
  }

  async place(accountId: string, noteId: string, body: Record<string, unknown>) {
    const folderId = text(body.folderId, 'folderId')
    const [note, folder] = await Promise.all([
      this.ownRecord(accountId, 'note', noteId), this.ownRecord(accountId, 'folder', folderId),
    ])
    const warning = sharingWarning(note.visibility, folder.visibility)
    if (warning && body.confirmSharing !== true) {
      throw moduleError('CONFLICT', warning, {requiresConfirmation: true, folderVisibility: folder.visibility})
    }
    const now = new Date()
    await this.db.insertInto('greenfield_vault_note_placements').values({
      account_id: accountId, note_record_id: noteId, folder_record_id: folderId,
      sharing_confirmed: warning !== null, created_at: now, updated_at: now,
    }).onConflict(oc => oc.columns(['account_id', 'note_record_id', 'folder_record_id']).doNothing()).execute()
    return {noteId, homes: await this.homes(accountId, noteId), original: null, warning}
  }

  async removePlacement(accountId: string, noteId: string, folderId: string) {
    await this.ownRecord(accountId, 'note', noteId)
    const deleted = await this.db.deleteFrom('greenfield_vault_note_placements')
      .where('account_id', '=', accountId).where('note_record_id', '=', noteId)
      .where('folder_record_id', '=', folderId).executeTakeFirst()
    return {
      noteId, removedFrom: folderId, removed: Number(deleted.numDeletedRows ?? 0) > 0,
      noteDeleted: false, homes: await this.homes(accountId, noteId),
    }
  }

  async deletePreview(accountId: string, noteId: string) {
    await this.ownRecord(accountId, 'note', noteId)
    return deleteImpact(noteId, await this.homes(accountId, noteId))
  }

  async folderNotes(accountId: string, folderId: string) {
    await this.ownRecord(accountId, 'folder', folderId)
    const rows = await this.db.selectFrom('greenfield_vault_note_placements as p')
      .innerJoin('greenfield_module_records as n', 'n.record_id', 'p.note_record_id')
      .select(['n.record_id as note_id', 'n.data as note_data', 'n.revision as revision', 'n.updated_at as updated_at'])
      .where('p.account_id', '=', accountId).where('p.folder_record_id', '=', folderId)
      .where('n.account_id', '=', accountId).where('n.deleted_at', 'is', null)
      .orderBy('n.updated_at', 'desc').limit(500).execute()
    // The placement primary key already dedupes by note id in one folder.
    return {folderId, notes: rows.map(row => ({
      noteId: row.note_id, title: recordName(row.note_data, 'Untitled note'),
      revision: row.revision, updatedAt: new Date(row.updated_at).toISOString(),
    }))}
  }
}
