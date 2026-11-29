import {createHash, createPublicKey, randomUUID, verify} from 'node:crypto'

import {canonicalJsonStringify} from '@modula/greenfield-protocol'

import {isCertificateRegistryId, newCertificateRegistryId} from '../moliboo-genesis/dna.js'

export {isCertificateRegistryId, newCertificateRegistryId}

/**
 * MOLIBOO-MARKETPLACE-01 — pure Marketplace certificate logic (no database
 * access). Mirrors the Genesis certificate guard pattern (migration 099,
 * src/domains/moliboo-genesis/dna.ts): the hash covers IMMUTABLE fields
 * only, the Ed25519 signature is nullable at issue, and verification
 * recomputes the hash from the stored immutable facts.
 *
 * Registry namespaces (master doc §5): Creator characters MLB-CRT-[UUID],
 * collectible editions MLB-EDT-[UUID], certificates MLB-CERT-[UUID].
 * The Marketplace shares the MLB-CERT namespace with Genesis — one
 * certificate namespace, one helper — so a certificate registry ID is
 * unique across the whole Moliboo Registry.
 */

export type MarketplaceCertificateType =
  | 'adoption'
  | 'authenticity'
  | 'ownership'
  | 'creation'
  | 'limited_edition'

export function newCreatorRegistryId(): string {
  return `MLB-CRT-${randomUUID()}`
}

export function newEditionRegistryId(): string {
  return `MLB-EDT-${randomUUID()}`
}

export function isCreatorRegistryId(value: unknown): value is string {
  return typeof value === 'string' && /^MLB-CRT-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
}

export function isEditionRegistryId(value: unknown): value is string {
  return typeof value === 'string' && /^MLB-EDT-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
}

/**
 * The certificate's canonical statement: the IMMUTABLE fields only.
 * The subject's mutable presentation (a Creator character's name, an
 * edition's status, an adoption's holder) never touches these, so it
 * never invalidates the certificate. The statement is hashed with
 * SHA-256 over its canonical JSON form (sorted keys,
 * @modula/greenfield-protocol).
 *
 * subjectId is the UUID of the subject row (adoption, edition copy, or
 * Creator character); subjectRegistryId is its human-readable registry
 * identity (a character_id such as `moliboo.1`, an MLB-EDT id, or an
 * MLB-CRT id).
 */
export type MarketplaceCertificateStatement = {
  certificateRegistryId: string
  certificateType: MarketplaceCertificateType
  issuedAt: string
  subjectId: string
  subjectRegistryId: string
}

export function buildMarketplaceCertificateStatement(input: {
  certificateRegistryId: string
  certificateType: MarketplaceCertificateType
  subjectId: string
  subjectRegistryId: string
  issuedAt: Date | string
}): MarketplaceCertificateStatement {
  const issuedAt = input.issuedAt instanceof Date ? input.issuedAt.toISOString() : input.issuedAt
  return {
    certificateRegistryId: input.certificateRegistryId,
    certificateType: input.certificateType,
    issuedAt,
    subjectId: input.subjectId,
    subjectRegistryId: input.subjectRegistryId,
  }
}

export function marketplaceCertificateStatementBytes(statement: MarketplaceCertificateStatement): Buffer {
  return Buffer.from(canonicalJsonStringify(statement), 'utf8')
}

export function marketplaceCertificateStatementHash(statement: MarketplaceCertificateStatement): string {
  return createHash('sha256').update(marketplaceCertificateStatementBytes(statement)).digest('hex')
}

/**
 * Verify an Ed25519 signature over the canonical statement bytes against
 * a registered public key (PEM). The server never holds the private half.
 * A bad key, bad signature encoding, or tampered statement verifies as
 * false — never throws.
 */
export function verifyMarketplaceCertificateSignature(input: {
  statement: MarketplaceCertificateStatement
  signature: string
  publicKeyPem: string
}): boolean {
  try {
    if (!/^[A-Za-z0-9_-]{86}$/.test(input.signature)) return false
    return verify(
      null,
      marketplaceCertificateStatementBytes(input.statement),
      createPublicKey(input.publicKeyPem),
      Buffer.from(input.signature, 'base64url'),
    )
  } catch {
    return false
  }
}
