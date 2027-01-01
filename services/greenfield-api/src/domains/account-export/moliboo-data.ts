import {sql, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'

/**
 * DIMON preparation slice 1 (2026-12-13): Moliboo wardrobe, marketplace,
 * mascot and creator rows in account export and account deletion.
 *
 * One reader serves both export paths (the on-demand account export and
 * the Greenfield core data-request artifact) so the two can never drift
 * into exporting different Moliboo data. Every query is scoped to the
 * requesting account. Deliberately never exported: the Genesis DNA seed,
 * certificate signatures, event idempotency keys, the account id of a
 * creator-character reviewer, and the account id on the other side of a
 * marketplace transfer (a transfer records only this account's role).
 * Catalogue rows (items, editions, listings, accessories) are not
 * personal data; held rows carry the registry/item identifiers needed to
 * make sense of them, and no price is exported because no purchase path
 * exists. Mascot progress is opaque client-written state: it is the
 * account's own data, so it is exported, but nothing in it is a server
 * balance and no server code may honour a number inside it.
 *
 * Deletion here is limited to what the API role can honestly erase
 * today. Genesis, marketplace, event and care rows cannot be erased
 * without a migration (no DELETE grant, immutable guards, an
 * append-only transfer trigger); the exact migration need and the
 * retention decisions it must carry are recorded in
 * docs/architecture/dimon-slices-1-2-export-deletion-and-stub-hygiene.md.
 * Nothing here rewrites provenance to look deleted, and a bonded
 * Personal Moliboo stays non-transferable and unreferenceable by any
 * marketplace row.
 */

type Db = ModulaDb | Transaction<Database>

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function dateOnly(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string') return value.slice(0, 10)
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
}

/**
 * Lists are fetched with one row past the caller's limit (or unbounded
 * when the limit is null, which PostgreSQL reads as LIMIT NULL) so a
 * truncated section is reported, never silently cut.
 */
function capped<T>(rows: T[], limit: number | null): {rows: T[]; truncated: boolean} {
  if (limit === null) return {rows, truncated: false}
  return {rows: rows.slice(0, limit), truncated: rows.length > limit}
}

export type MolibooAccountData = {
  genesis: Record<string, unknown> | null
  careActions: Record<string, unknown>[]
  inventory: Record<string, unknown>[]
  userOutfits: Record<string, unknown>[]
  equipped: Record<string, unknown>[]
  genesisEquipped: Record<string, unknown> | null
  activeBuffs: Record<string, unknown>[]
  events: Record<string, unknown>[]
  questProgress: Record<string, unknown>[]
  friendship: Record<string, unknown>[]
  mascotProgress: Record<string, unknown> | null
  creatorCharacters: Record<string, unknown>[]
  marketplaceAdoptions: Record<string, unknown>[]
  marketplaceEditionCopies: Record<string, unknown>[]
  marketplaceAccessoryOwnership: Record<string, unknown>[]
  marketplaceCertificates: Record<string, unknown>[]
  marketplaceTransfers: Record<string, unknown>[]
}

export async function readMolibooAccountData(
  db: Db,
  accountId: string,
  limit: number | null,
): Promise<{data: MolibooAccountData; truncated: Record<string, boolean>}> {
  const fetchLimit = limit === null ? null : limit + 1
  const truncated: Record<string, boolean> = {}
  const section = <T>(key: string, rows: T[]): T[] => {
    const result = capped(rows, limit)
    truncated[key] = result.truncated
    return result.rows
  }

  // Plain selects only, never ensureGenesisForAccount: an export must
  // not birth a companion for an account that has none yet.
  const instance = await db
    .selectFrom('greenfield_moliboo_genesis_instances')
    .select(['instance_id', 'registry_id', 'character_id', 'name', 'origin', 'bond', 'transfer_status', 'born_at', 'revealed_at', 'created_at', 'updated_at'])
    .where('account_id', '=', accountId)
    .executeTakeFirst()
  let genesis: Record<string, unknown> | null = null
  if (instance) {
    const [dna, certificates] = await Promise.all([
      db
        .selectFrom('greenfield_moliboo_genesis_dna')
        .select(['dna_version', 'appearance', 'temperament', 'personality', 'aptitudes', 'lineage', 'created_at', 'updated_at'])
        .where('instance_id', '=', instance.instance_id)
        .executeTakeFirst(),
      db
        .selectFrom('greenfield_moliboo_genesis_certificates')
        .select(['certificate_id', 'registry_id', 'certificate_type', 'instance_registry_id', 'born_at', 'origin', 'family', 'bond', 'transfer_status', 'immutable_hash', 'signature_state', 'signature_key_id', 'issued_at', 'verified_at', 'created_at', 'updated_at'])
        .where('instance_id', '=', instance.instance_id)
        .orderBy('issued_at', 'asc')
        .execute(),
    ])
    genesis = {
      instanceId: instance.instance_id,
      registryId: instance.registry_id,
      characterId: instance.character_id,
      name: instance.name,
      origin: instance.origin,
      bond: instance.bond,
      transferStatus: instance.transfer_status,
      bornAt: iso(instance.born_at),
      revealedAt: iso(instance.revealed_at),
      createdAt: iso(instance.created_at),
      updatedAt: iso(instance.updated_at),
      dna: dna
        ? {
            dnaVersion: dna.dna_version,
            appearance: dna.appearance,
            temperament: dna.temperament,
            personality: dna.personality,
            aptitudes: dna.aptitudes,
            lineage: dna.lineage,
            createdAt: iso(dna.created_at),
            updatedAt: iso(dna.updated_at),
          }
        : null,
      certificates: certificates.map(certificate => ({
        certificateId: certificate.certificate_id,
        registryId: certificate.registry_id,
        certificateType: certificate.certificate_type,
        instanceRegistryId: certificate.instance_registry_id,
        bornAt: iso(certificate.born_at),
        origin: certificate.origin,
        family: certificate.family,
        bond: certificate.bond,
        transferStatus: certificate.transfer_status,
        immutableHash: certificate.immutable_hash,
        signatureState: certificate.signature_state,
        signatureKeyId: certificate.signature_key_id,
        issuedAt: iso(certificate.issued_at),
        verifiedAt: iso(certificate.verified_at),
        createdAt: iso(certificate.created_at),
        updatedAt: iso(certificate.updated_at),
      })),
    }
  }

  // The 083 game tables are not in the Kysely Database type (the game
  // service reads them with raw SQL too), so every list below is one
  // explicit-column query scoped to this account.
  const [care, inventory, outfits, equipped, buffs, events, quests, friendship, mascot, creators, adoptions, copies, accessories, transfers] =
    await Promise.all([
      sql<any>`SELECT moliboo_instance_id, action, performed_at, created_at
        FROM greenfield_moliboo_care_actions WHERE account_id = ${accountId}
        ORDER BY performed_at, action LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT item_id, source, source_ref, grant_id, acquired_at, revoked_at
        FROM greenfield_moliboo_inventory WHERE account_id = ${accountId}
        ORDER BY acquired_at, item_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT outfit_id, name, character_id, item_ids, revision, created_at, updated_at
        FROM greenfield_moliboo_user_outfits WHERE account_id = ${accountId}
        ORDER BY created_at, outfit_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT character_id, item_ids, source_set_id, source_outfit_id, revision, is_active, updated_at
        FROM greenfield_moliboo_equipped WHERE account_id = ${accountId}
        ORDER BY character_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT character_id, buff_id, stacks, source, started_at, expires_at
        FROM greenfield_moliboo_active_buffs WHERE account_id = ${accountId}
        ORDER BY started_at, character_id, buff_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT event_id, event_type, character_id, detail, occurred_at
        FROM greenfield_moliboo_events WHERE account_id = ${accountId}
        ORDER BY occurred_at, event_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT quest_id, period_key, progress, completed_at, claimed_at, reward_grant
        FROM greenfield_moliboo_quest_progress WHERE account_id = ${accountId}
        ORDER BY quest_id, period_key LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT character_id, xp, updated_at
        FROM greenfield_moliboo_friendship WHERE account_id = ${accountId}
        ORDER BY character_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT progress, version, updated_at
        FROM greenfield_mascot_progress WHERE account_id = ${accountId}`.execute(db),
      sql<any>`SELECT creator_character_id, registry_id, name, description, personality, status, review_note, reviewed_at, created_at, updated_at
        FROM greenfield_moliboo_creator_characters WHERE creator_account_id = ${accountId}
        ORDER BY created_at, creator_character_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT adoption_id, character_id, creator_character_id, edition_copy_id, listing_id, certificate_id, adopted_at, created_at, updated_at
        FROM greenfield_moliboo_marketplace_adoptions WHERE account_id = ${accountId}
        ORDER BY adopted_at, adoption_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT c.copy_id, c.edition_id, e.registry_id AS edition_registry_id, e.character_id,
          c.edition_number, e.supply_total, c.listing_id, c.adopted_at, c.created_at
        FROM greenfield_moliboo_marketplace_edition_copies c
        JOIN greenfield_moliboo_marketplace_editions e ON e.edition_id = c.edition_id
        WHERE c.holder_account_id = ${accountId}
        ORDER BY c.created_at, c.copy_id LIMIT ${fetchLimit}`.execute(db),
      sql<any>`SELECT o.ownership_id, o.accessory_id, a.item_id, a.sku, o.source_listing_id, o.acquired_at
        FROM greenfield_moliboo_marketplace_accessory_ownership o
        JOIN greenfield_moliboo_marketplace_accessories a ON a.accessory_id = o.accessory_id
        WHERE o.account_id = ${accountId}
        ORDER BY o.acquired_at, o.ownership_id LIMIT ${fetchLimit}`.execute(db),
      // Only this account's role is selected; the other account's id
      // never leaves the database.
      sql<any>`SELECT transfer_id, adoption_id, edition_copy_id,
          (to_account_id = ${accountId}) AS received,
          (from_account_id IS NULL) AS first_issue,
          reason, transferred_at
        FROM greenfield_moliboo_marketplace_transfers
        WHERE from_account_id = ${accountId} OR to_account_id = ${accountId}
        ORDER BY transferred_at, transfer_id LIMIT ${fetchLimit}`.execute(db),
    ])

  // Certificates have no account column: they are reached only through
  // this account's own adoptions, held copies and creator characters,
  // and the signature itself is never selected.
  const certificates = await sql<any>`SELECT certificate_id, registry_id, certificate_type, adoption_id,
      edition_copy_id, creator_character_id, subject_registry_id, immutable_hash,
      signature_state, signature_key_id, issued_at, verified_at, created_at, updated_at
    FROM greenfield_moliboo_marketplace_certificates
    WHERE adoption_id IN (SELECT adoption_id FROM greenfield_moliboo_marketplace_adoptions WHERE account_id = ${accountId})
       OR edition_copy_id IN (SELECT copy_id FROM greenfield_moliboo_marketplace_edition_copies WHERE holder_account_id = ${accountId})
       OR creator_character_id IN (SELECT creator_character_id FROM greenfield_moliboo_creator_characters WHERE creator_account_id = ${accountId})
    ORDER BY issued_at, certificate_id LIMIT ${fetchLimit}`.execute(db)

  const genesisEquippedRow = instance
    ? (await sql<any>`SELECT item_ids, revision, created_at, updated_at
        FROM greenfield_moliboo_genesis_equipped WHERE instance_id = ${instance.instance_id}`.execute(db)).rows[0]
    : undefined
  const mascotRow = mascot.rows[0]
  const data: MolibooAccountData = {
    genesis,
    careActions: section('molibooCareActions', care.rows).map(row => ({
      molibooInstanceId: row.moliboo_instance_id, action: row.action,
      performedAt: dateOnly(row.performed_at), createdAt: iso(row.created_at),
    })),
    inventory: section('molibooInventory', inventory.rows).map(row => ({
      itemId: row.item_id, source: row.source, sourceRef: row.source_ref, grantId: row.grant_id,
      acquiredAt: iso(row.acquired_at), revokedAt: iso(row.revoked_at),
    })),
    userOutfits: section('molibooUserOutfits', outfits.rows).map(row => ({
      outfitId: row.outfit_id, name: row.name, characterId: row.character_id, itemIds: row.item_ids,
      revision: row.revision, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    })),
    equipped: section('molibooEquipped', equipped.rows).map(row => ({
      characterId: row.character_id, itemIds: row.item_ids, sourceSetId: row.source_set_id,
      sourceOutfitId: row.source_outfit_id, revision: row.revision, isActive: row.is_active,
      updatedAt: iso(row.updated_at),
    })),
    genesisEquipped: genesisEquippedRow ? {
      itemIds: genesisEquippedRow.item_ids, revision: genesisEquippedRow.revision,
      createdAt: iso(genesisEquippedRow.created_at), updatedAt: iso(genesisEquippedRow.updated_at),
    } : null,
    activeBuffs: section('molibooActiveBuffs', buffs.rows).map(row => ({
      characterId: row.character_id, buffId: row.buff_id, stacks: row.stacks, source: row.source,
      startedAt: iso(row.started_at), expiresAt: iso(row.expires_at),
    })),
    events: section('molibooEvents', events.rows).map(row => ({
      eventId: row.event_id, eventType: row.event_type, characterId: row.character_id,
      detail: row.detail, occurredAt: iso(row.occurred_at),
    })),
    questProgress: section('molibooQuestProgress', quests.rows).map(row => ({
      questId: row.quest_id, periodKey: row.period_key, progress: row.progress,
      completedAt: iso(row.completed_at), claimedAt: iso(row.claimed_at), rewardGrant: row.reward_grant,
    })),
    friendship: section('molibooFriendship', friendship.rows).map(row => ({
      characterId: row.character_id, xp: row.xp, updatedAt: iso(row.updated_at),
    })),
    mascotProgress: mascotRow
      ? {progress: mascotRow.progress, version: mascotRow.version, updatedAt: iso(mascotRow.updated_at)}
      : null,
    creatorCharacters: section('molibooCreatorCharacters', creators.rows).map(row => ({
      creatorCharacterId: row.creator_character_id, registryId: row.registry_id, name: row.name,
      description: row.description, personality: row.personality, status: row.status,
      reviewNote: row.review_note, reviewedAt: iso(row.reviewed_at),
      createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    })),
    marketplaceAdoptions: section('molibooMarketplaceAdoptions', adoptions.rows).map(row => ({
      adoptionId: row.adoption_id, characterId: row.character_id,
      creatorCharacterId: row.creator_character_id, editionCopyId: row.edition_copy_id,
      listingId: row.listing_id, certificateId: row.certificate_id,
      adoptedAt: iso(row.adopted_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    })),
    marketplaceEditionCopies: section('molibooMarketplaceEditionCopies', copies.rows).map(row => ({
      copyId: row.copy_id, editionId: row.edition_id, editionRegistryId: row.edition_registry_id,
      characterId: row.character_id, editionNumber: row.edition_number, supplyTotal: row.supply_total,
      listingId: row.listing_id, adoptedAt: iso(row.adopted_at), createdAt: iso(row.created_at),
    })),
    marketplaceAccessoryOwnership: section('molibooMarketplaceAccessoryOwnership', accessories.rows).map(row => ({
      ownershipId: row.ownership_id, accessoryId: row.accessory_id, itemId: row.item_id, sku: row.sku,
      sourceListingId: row.source_listing_id, acquiredAt: iso(row.acquired_at),
    })),
    marketplaceCertificates: section('molibooMarketplaceCertificates', certificates.rows).map(row => ({
      certificateId: row.certificate_id, registryId: row.registry_id,
      certificateType: row.certificate_type, adoptionId: row.adoption_id,
      editionCopyId: row.edition_copy_id, creatorCharacterId: row.creator_character_id,
      subjectRegistryId: row.subject_registry_id, immutableHash: row.immutable_hash,
      signatureState: row.signature_state, signatureKeyId: row.signature_key_id,
      issuedAt: iso(row.issued_at), verifiedAt: iso(row.verified_at),
      createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    })),
    marketplaceTransfers: section('molibooMarketplaceTransfers', transfers.rows).map(row => ({
      transferId: row.transfer_id, adoptionId: row.adoption_id, editionCopyId: row.edition_copy_id,
      received: row.received, firstIssue: row.first_issue, reason: row.reason,
      transferredAt: iso(row.transferred_at),
    })),
  }
  return {data, truncated}
}

/**
 * Erase the Moliboo rows the API role can delete (migrations 083 and
 * 161 grant DELETE) and scrub the user-chosen Genesis name, the one
 * personal Genesis field its guard allows to change. Registry and
 * provenance rows are deliberately left exactly as they are: the API
 * role has no DELETE on Genesis, DNA, certificates, creator
 * characters, adoptions, copies, accessory ownership, events or care
 * actions, transfers reject UPDATE and DELETE by trigger, and nulling
 * a holder or rewriting DNA in place would falsify the registry rather
 * than erase it. The migration that makes real erasure possible, and
 * the retention decisions it needs first, are documented in
 * docs/architecture/dimon-slices-1-2-export-deletion-and-stub-hygiene.md.
 */
export async function deleteMolibooPersonalData(
  trx: Transaction<Database>,
  accountId: string,
  now: Date,
): Promise<void> {
  await sql`DELETE FROM greenfield_moliboo_inventory WHERE account_id = ${accountId}`.execute(trx)
  await sql`DELETE FROM greenfield_moliboo_user_outfits WHERE account_id = ${accountId}`.execute(trx)
  await sql`DELETE FROM greenfield_moliboo_equipped WHERE account_id = ${accountId}`.execute(trx)
  await sql`DELETE FROM greenfield_moliboo_genesis_equipped
    WHERE instance_id IN (SELECT instance_id FROM greenfield_moliboo_genesis_instances WHERE account_id = ${accountId})`.execute(trx)
  await sql`DELETE FROM greenfield_moliboo_active_buffs WHERE account_id = ${accountId}`.execute(trx)
  await sql`DELETE FROM greenfield_moliboo_quest_progress WHERE account_id = ${accountId}`.execute(trx)
  await sql`DELETE FROM greenfield_moliboo_friendship WHERE account_id = ${accountId}`.execute(trx)
  await sql`DELETE FROM greenfield_mascot_progress WHERE account_id = ${accountId}`.execute(trx)
  await trx
    .updateTable('greenfield_moliboo_genesis_instances')
    .set({name: null, updated_at: now})
    .where('account_id', '=', accountId)
    .execute()
}
