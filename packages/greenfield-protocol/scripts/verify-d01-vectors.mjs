/**
 * Verifies the GF-D01-01 reference vectors (docs/protocol/vectors/d01-vectors.json).
 *
 * Cross-checks against the REAL implementation (not a mirrored copy):
 *  - canonicalisation: packages/greenfield-protocol/src/canonical-json.ts,
 *    imported directly (Node >= 22.18 type stripping, no build step).
 *  - privacy boundary: mustExcludeFromPublicStreams from
 *    packages/greenfield-protocol/src/visibility.ts.
 *  - SHA-256: node:crypto (same algorithm as hashing.ts, which uses
 *    SubtleCrypto; the existing verify-hashing-vectors.mjs already pins
 *    that equivalence with published vectors).
 *  - Ed25519: node:crypto verify against the recorded TEST-ONLY public key.
 *
 * Expected outcomes per vector:
 *  - valid: canonical JSON, digest and signature all recompute exactly,
 *    and the envelope is not expired.
 *  - valid-private: as valid, plus the privacy classification must be in
 *    the must-exclude-from-public-streams set.
 *  - valid-digest: transfer contract canonical JSON and digest recompute
 *    exactly (no signature: the contract is signed as part of the
 *    transfer plan, step 3 of the cutover).
 *  - expired: digest and signature recompute, but expiry is in the past;
 *    the verifier must detect it.
 *  - mismatch: recomputed digest/signature differ from the recorded ones;
 *    the verifier must detect it.
 *
 * Exit 0 only if every vector behaves exactly as its expected outcome
 * demands. Exit 1 otherwise.
 */
import { createHash, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJsonStringify } from '../src/canonical-json.ts'
import { mustExcludeFromPublicStreams } from '../src/visibility.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const VECTORS_PATH = join(HERE, '..', '..', '..', 'docs', 'protocol', 'vectors', 'd01-vectors.json')

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function unsignedEnvelope(envelope) {
  const copy = { ...envelope }
  delete copy.digest
  delete copy.signature
  delete copy.canonicalJson
  return copy
}

function checkEnvelope(vector, publicKeyPem, now) {
  const envelope = vector.value
  const failures = []
  const canonical = canonicalJsonStringify(unsignedEnvelope(envelope))
  if (canonical !== envelope.canonicalJson) {
    failures.push('canonical JSON mismatch')
  }
  const digest = sha256Hex(canonical)
  if (digest !== envelope.digest) {
    failures.push('digest mismatch')
  }
  let signatureOk = false
  try {
    signatureOk = verify(null, Buffer.from(canonical, 'utf8'), publicKeyPem, Buffer.from(envelope.signature, 'base64'))
  } catch (error) {
    failures.push('signature verification threw: ' + error.message)
  }
  if (!signatureOk) {
    failures.push('signature mismatch')
  }
  const expired = new Date(envelope.expiry).getTime() <= now.getTime()
  return { failures, expired, canonical, digest }
}

function checkContract(vector) {
  const failures = []
  const canonical = canonicalJsonStringify(vector.value)
  if (canonical !== vector.canonicalJson) {
    failures.push('canonical JSON mismatch')
  }
  if (sha256Hex(canonical) !== vector.sha256Hex) {
    failures.push('digest mismatch')
  }
  return { failures }
}

function main() {
  const doc = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))
  const now = new Date()
  let failed = 0

  for (const vector of doc.vectors) {
    const label = 'FAIL ' + vector.name
    if (vector.expected === 'valid-digest') {
      const result = checkContract(vector)
      if (result.failures.length > 0) {
        console.error(label, result.failures)
        failed += 1
      } else {
        console.log('PASS ' + vector.name)
      }
      continue
    }

    const result = checkEnvelope(vector, doc.test_public_key_pem, now)

    if (vector.expected === 'valid' || vector.expected === 'valid-private') {
      if (result.failures.length > 0) {
        console.error(label, result.failures)
        failed += 1
        continue
      }
      if (result.expired) {
        console.error(label, ['envelope unexpectedly expired'])
        failed += 1
        continue
      }
      if (vector.expected === 'valid-private' && !mustExcludeFromPublicStreams(vector.value.privacy_classification)) {
        console.error(label, ['private envelope not in must-exclude set'])
        failed += 1
        continue
      }
      console.log('PASS ' + vector.name)
      continue
    }

    if (vector.expected === 'expired') {
      if (result.failures.length > 0) {
        console.error(label, ['expected a clean expired vector, got failures: ' + result.failures.join('; ')])
        failed += 1
        continue
      }
      if (!result.expired) {
        console.error(label, ['expected expiry to be detected, envelope is not expired'])
        failed += 1
        continue
      }
      console.log('PASS ' + vector.name + ' (expiry correctly detected)')
      continue
    }

    if (vector.expected === 'mismatch') {
      if (result.failures.length === 0) {
        console.error(label, ['expected digest/signature mismatch, none detected'])
        failed += 1
        continue
      }
      console.log('PASS ' + vector.name + ' (mismatch correctly detected: ' + result.failures.join('; ') + ')')
      continue
    }

    console.error(label, ['unknown expected outcome: ' + vector.expected])
    failed += 1
  }

  if (failed > 0) {
    console.error(failed + ' vector(s) failed.')
    process.exit(1)
  }
  console.log('All GF-D01-01 vectors passed.')
}

main()
