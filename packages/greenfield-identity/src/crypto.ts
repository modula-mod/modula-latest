import {createHash, createPublicKey, sign, verify, type KeyObject} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * Signing primitives for portable identity (GF-D02-01).
 *
 * Algorithm is Ed25519 throughout — the same algorithm the production
 * publisher signing provider and the checkpoint signer already use
 * (services/greenfield-api/src/publisher/signing-provider.ts,
 * services/greenfield-api/src/checkpoints/service.ts). No new algorithm is
 * introduced here. Private keys never leave the signing node; this package
 * only ever handles public keys and signatures.
 */

/** Canonical bytes of a value: the exact bytes a signature covers. */
export function canonicalSignableBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJsonStringify(value), 'utf8')
}

/** Ed25519 sign; returns a base64 signature. */
export function ed25519Sign(privateKey: KeyObject, data: Uint8Array): string {
  return sign(null, data, privateKey).toString('base64')
}

/**
 * Ed25519 verify. Returns false (never throws) for a malformed public key,
 * malformed signature, or a signature that does not match — verification is
 * fail-closed and the caller reports the reason, not the exception. The
 * key material itself must be Ed25519: node:crypto verify(null, ...)
 * also verifies RSA, EC and Ed448 signatures, so without the type check
 * a peer key directory could mislabel such a key algorithm Ed25519 and
 * have its signatures accepted under an algorithm this protocol never
 * agreed to.
 */
export function ed25519Verify(
  publicKeyDerBase64: string,
  data: Uint8Array,
  signatureBase64: string,
): boolean {
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(publicKeyDerBase64, 'base64'),
      format: 'der',
      type: 'spki',
    })
    if (publicKey.asymmetricKeyType !== 'ed25519') return false
    return verify(null, data, publicKey, Buffer.from(signatureBase64, 'base64'))
  } catch {
    return false
  }
}

/** Export a public key as base64 SPKI DER (the on-the-wire form). Accepts a
 * public or a private key object: for a private key the public half is
 * derived first (SPKI is a public-key format and cannot be exported from a
 * private key object directly). */
export function publicKeyDerBase64(publicKey: KeyObject): string {
  const publicHalf =
    publicKey.type === 'private' ? createPublicKey(publicKey) : publicKey
  return publicHalf.export({format: 'der', type: 'spki'}).toString('base64')
}

/**
 * Fingerprint of a public key: SHA-256 of its SPKI DER, hex. For logs and
 * key IDs. Synchronous by design so key-directory code paths stay sync.
 */
export function publicKeyFingerprint(publicKeyDerBase64Value: string): string {
  return createHash('sha256')
    .update(Buffer.from(publicKeyDerBase64Value, 'base64'))
    .digest('hex')
}
