import {createHash} from 'node:crypto'

import type {GenesisDna} from './dna.js'

/**
 * UNIQUE-DNA Slice A — canonical Genesis fingerprints (TypeScript twin).
 *
 * The DATABASE is the authority: migration 187 computes fingerprints in
 * SQL from the stored traits on every insert and claims the seed and the
 * exact full DNA in a hash-only registry, so no app bug or direct insert
 * can pair duplicate traits with a fresh fingerprint. This twin exists
 * only for candidate pre-screening and tests, and is pinned to the SQL by
 * shared golden vectors (tests/moliboo-genesis-uniqueness.test.ts).
 *
 * Canonical form: stable snake_case trait keys, trait IDs as stored, hex
 * colours lowercased, scores as integers, aptitudes sorted (their order
 * is a derivation artefact, not identity). Absent optional traits are
 * omitted and 'none' normalises to absent, so a v1 being's fingerprint
 * never changes when later DNA versions add slots — claims and deletion
 * tombstones stay comparable forever.
 *
 * Identity is traits only. Seed, account/instance/registry/certificate
 * IDs, name, born-at, wearables, dna_version and lineage labels are never
 * in a trait fingerprint: they would "guarantee" uniqueness while users
 * stare at clones.
 *
 * Encoding is domain-separated, length-prefixed and sorted by key — not
 * JSON — because the identical bytes must be produced here and in
 * PL/pgSQL without depending on either side's JSON escaping or key order.
 * All keys and values are ASCII, so character length is byte length.
 *
 * Slice A honesty: only the seed and the exact full DNA are claimed.
 * Appearance is fingerprinted but NOT claimed while births are DNA v1
 * (400 nominal looks; claiming appearance would stop births). Visible
 * uniqueness needs DNA v2 (Slice B).
 */

export const GENESIS_FINGERPRINT_DOMAIN = 'modula.moliboo.genesis/1'

const APPEARANCE_KEYS = [
  'body', 'silhouette', 'eyes', 'palette_name',
  'palette_primary', 'palette_secondary', 'palette_accent',
] as const

/** Canonical trait dictionary for a DNA v1 being (string -> string). */
export function canonicalGenesisTraits(dna: GenesisDna): Record<string, string> {
  const traits: Record<string, string> = {
    body: dna.appearance.body,
    silhouette: dna.appearance.silhouette,
    eyes: dna.appearance.eyes,
    palette_name: dna.appearance.palette.name,
    palette_primary: dna.appearance.palette.primary.toLowerCase(),
    palette_secondary: dna.appearance.palette.secondary.toLowerCase(),
    palette_accent: dna.appearance.palette.accent.toLowerCase(),
    curiosity: String(dna.temperament.curiosity),
    energy: String(dna.temperament.energy),
    sociability: String(dna.temperament.sociability),
    humour: dna.personality.humour,
    patience: dna.personality.patience,
    communication: dna.personality.communication,
    aptitudes: [...dna.aptitudes].sort().join(','),
  }
  // 'none' normalises to absent (extensibility rule; no v1 trait is
  // 'none' today, later optional slots rely on this).
  for (const [key, value] of Object.entries(traits)) {
    if (value === 'none') delete traits[key]
  }
  return traits
}

export function canonicalGenesisEncoding(kind: string, traits: Record<string, string>): string {
  let out = `${GENESIS_FINGERPRINT_DOMAIN}:${kind};`
  for (const key of Object.keys(traits).sort()) {
    const value = traits[key]!
    out += `${key.length}:${key}=${value.length}:${value};`
  }
  return out
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Exact full-DNA fingerprint (claimed in Slice A). */
export function genesisDnaFingerprint(dna: GenesisDna): string {
  return sha256Hex(canonicalGenesisEncoding('dna', canonicalGenesisTraits(dna)))
}

/** Visible-appearance fingerprint (computed, NOT claimed until DNA v2). */
export function genesisAppearanceFingerprint(dna: GenesisDna): string {
  const all = canonicalGenesisTraits(dna)
  const visible: Record<string, string> = {}
  for (const key of APPEARANCE_KEYS) {
    if (all[key] !== undefined) visible[key] = all[key]
  }
  return sha256Hex(canonicalGenesisEncoding('appearance', visible))
}

/** Seed claim fingerprint. The claim registry never stores a raw seed. */
export function genesisSeedFingerprint(seedHex: string): string {
  return sha256Hex(`${GENESIS_FINGERPRINT_DOMAIN}:seed;${seedHex.length}:${seedHex};`)
}
