/**
 * Moliboo identity — provider-neutral assembly (Moliboo's first tools).
 *
 * The Moliboo's identity is assembled here, in the provider-neutral AI
 * gateway layer, from the Genesis companion record — never in provider
 * state and never per-provider. Adapters only translate wire shape, so the
 * same identity text must reach every provider byte-identical (see
 * tests/moliboo-identity.test.ts).
 *
 * Source of truth: the Genesis companion row
 * (`greenfield_moliboo_genesis_instances` + `greenfield_moliboo_genesis_dna`,
 * migrations 099–100, PR #211). This module takes the companion as plain
 * data. The loader that maps a Genesis row to {@link MolibooCompanionIdentity}
 * lives in `moliboo-companion-loader.ts` (`loadMolibooIdentityFragment`); the
 * AI gateway resolves it server-side, so callers never supply identity.
 * Callers pass nothing when the account has no companion — the honest
 * `notBorn` state — and Nodus runs with its generic prompt.
 *
 * There is no `setPersona`: persona is a per-conversation string
 * (`NodusConversation.persona`, 400-character cap). The server-side
 * fragment below is the template the native persona string is built from
 * (see {@link buildMolibooPersonaString}).
 */

export const MOLIBOO_IDENTITY_TEMPLATE_VERSION = 'moliboo-identity-v1'

/** Per-conversation persona cap (NodusConversation.persona). */
export const MOLIBOO_PERSONA_MAX_CHARS = 400

/**
 * Standing guardrail, always present: personality influences how the
 * Moliboo communicates but never overrides safety, factual accuracy, user
 * instructions, or permission boundaries. Not negotiable.
 */
export const MOLIBOO_IDENTITY_GUARDRAIL =
  'Your personality shapes how you communicate, but it never overrides safety, factual accuracy, user instructions, or permission boundaries.'

/**
 * A Personal Moliboo companion, as plain data. Identity only — no private
 * memory contents ever appear here, in the fragment, or in certificates.
 */
export type MolibooCompanionIdentity = {
  /** Genesis registry id, e.g. `MLB-GEN-[UUID]`. */
  registryId: string
  /** The Moliboo's (mutable) name. */
  name: string
  /** One character line, e.g. `A Stardust Moliboo who collects quiet mornings.` */
  characterLine: string
  /** 2–3 DNA traits in plain words (temperament / personality / aptitudes). */
  traits: string[]
  /** The user's persona text for this Moliboo (≤400 chars). */
  persona?: string
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function sentence(value: string): string {
  const trimmed = value.trim()
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function joinTraits(traits: string[]): string {
  const words = traits.map(trait => trait.trim()).filter(Boolean)
  if (words.length === 0) return ''
  if (words.length === 1) return words[0]!
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

/** Cap a persona string at 400 chars, truncating with an ellipsis. */
export function capMolibooPersona(value: string): string {
  if (value.length <= MOLIBOO_PERSONA_MAX_CHARS) return value
  return `${value.slice(0, MOLIBOO_PERSONA_MAX_CHARS - 1)}…`
}

/**
 * Assemble the server-side Moliboo identity fragment (template
 * `moliboo-identity-v1`): "You are <name>, the user's Personal Moliboo
 * (<registry id>). <character line>. <2–3 DNA traits>. <user persona>.
 * <guardrail>." The fragment carries no private memory contents.
 */
export function buildMolibooIdentityFragment(companion: MolibooCompanionIdentity): string {
  if (!isNonEmpty(companion.registryId)) throw new Error('Moliboo companion registry id is required')
  if (!isNonEmpty(companion.name)) throw new Error('Moliboo companion name is required')
  const parts = [`You are ${companion.name.trim()}, the user's Personal Moliboo (${companion.registryId.trim()}).`]
  if (isNonEmpty(companion.characterLine)) parts.push(sentence(companion.characterLine))
  const traits = joinTraits(companion.traits ?? [])
  if (traits) parts.push(`You are ${traits}.`)
  if (isNonEmpty(companion.persona)) parts.push(`Persona: ${sentence(capMolibooPersona(companion.persona))}`)
  parts.push(MOLIBOO_IDENTITY_GUARDRAIL)
  return parts.join(' ')
}

/**
 * Build the per-conversation persona string the Mac sets on
 * `NodusConversation.persona` (≤400 chars, enforced client-side too):
 * `<name>, <character line>, <2–3 DNA traits>, <user persona>`. Never
 * locally fabricate an identity: callers pass no companion — and this
 * returns undefined — when the server reports no companion (notBorn).
 */
export function buildMolibooPersonaString(
  companion: MolibooCompanionIdentity | null | undefined,
  userPersona?: string,
): string | undefined {
  if (!companion) return undefined
  if (!isNonEmpty(companion.registryId)) throw new Error('Moliboo companion registry id is required')
  if (!isNonEmpty(companion.name)) throw new Error('Moliboo companion name is required')
  const parts = [companion.name.trim()]
  if (isNonEmpty(companion.characterLine)) parts.push(companion.characterLine.trim())
  const traits = joinTraits(companion.traits ?? [])
  if (traits) parts.push(traits)
  const persona = isNonEmpty(userPersona) ? userPersona : companion.persona
  if (isNonEmpty(persona)) parts.push(persona!.trim())
  return capMolibooPersona(parts.join(', '))
}

/**
 * Identity fragment for an optional companion: undefined when the account
 * has no companion (the honest notBorn state — never fabricate one).
 */
export function molibooIdentityFragmentFor(companion: MolibooCompanionIdentity | null | undefined): string | undefined {
  if (!companion) return undefined
  return buildMolibooIdentityFragment(companion)
}
