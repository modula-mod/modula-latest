import type {ModulaDb} from '../database/client.js'
import {MolibooGenesisService, type GenesisCompanionIdentity} from '../domains/moliboo-genesis/service.js'
import {buildMolibooIdentityFragment, type MolibooCompanionIdentity} from './moliboo-identity.js'
import {MolibooPresenceService} from '../domains/moliboo-presence/service.js'

/**
 * Map a Genesis companion record to the identity the AI gateway speaks as.
 * Pure mapping, exported for tests. Identity only — no private memory
 * contents are ever read or included.
 *
 * - `registryId` is the companion's Genesis registry id.
 * - `name` is the companion's (mutable) name; unnamed companions speak as
 *   'Moliboo' until named — a generic kind name, not an invented personal
 *   name.
 * - `characterLine` is derived from stored DNA, deterministically, nothing
 *   invented: `A <palette> <body> Moliboo with <eyes> eyes.`
 * - `traits` are the DNA personality in plain words, plus the first
 *   aptitude: `[communication, humour, 'interested in <aptitude>']`.
 * - `persona` is undefined — no server store for a user persona exists;
 *   the native client sets its own per-conversation persona string.
 */
export function molibooIdentityForCompanion(companion: GenesisCompanionIdentity): MolibooCompanionIdentity {
  const dna = companion.dna
  const firstAptitude = dna.aptitudes.length > 0 ? dna.aptitudes[0] : undefined
  return {
    registryId: companion.registryId,
    name: companion.name?.trim() ? companion.name.trim() : 'Moliboo',
    characterLine: `A ${dna.appearance.palette.name} ${dna.appearance.body} Moliboo with ${dna.appearance.eyes} eyes.`,
    traits: [
      dna.personality.communication,
      dna.personality.humour,
      ...(firstAptitude ? [`interested in ${firstAptitude.replaceAll('-', ' ')}`] : []),
    ],
    persona: undefined,
  }
}

/**
 * Load the account's Moliboo identity fragment from its Genesis companion,
 * or undefined when the account has no companion (the honest notBorn state).
 *
 * Read-only: never births a companion as a side effect of an AI request.
 * Reads instance + DNA in a single query; the certificate is never loaded
 * — the fragment does not use it.
 * Throws on loader failure — the caller (the AI gateway) degrades to no
 * identity rather than failing an unrelated AI request.
 */
export async function loadMolibooIdentityFragment(db: ModulaDb, accountId: string): Promise<string | undefined> {
  const identity = await new MolibooGenesisService(db).getCompanionIdentityForAccount(accountId)
  if (!identity) return undefined
  const base = buildMolibooIdentityFragment(molibooIdentityForCompanion(identity))
  // Communication Passport / Quiet Company / Our Dictionary (187):
  // Without a reliable quiet preference, omit the companion fragment.
  const extras = await new MolibooPresenceService(db).fragmentExtras(accountId).catch(() => undefined)
  if (!extras) return undefined
  return extras.length ? `${base} ${extras.join(' ')}` : base
}
