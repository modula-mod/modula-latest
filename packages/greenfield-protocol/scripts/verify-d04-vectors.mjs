/**
 * Verifies the GF-D04-01 reference vectors (docs/node/vectors/d04-vectors.json).
 *
 * Cross-checks against the REAL implementation (not a mirrored copy):
 *  - canonicalisation: packages/greenfield-protocol/src/canonical-json.ts,
 *    imported directly (Node >= 22.18 type stripping, no build step).
 *  - SHA-256: node:crypto (same algorithm as hashing.ts).
 *  - Ed25519: node:crypto verify against the recorded TEST-ONLY public keys
 *    (the same algorithm as packages/greenfield-identity/src/crypto.ts).
 *
 * Time: time-dependent checks are evaluated at the vectors file's
 * `reference_now` by default (the observedAt pattern D02 uses — see
 * packages/greenfield-identity/src/delegation.ts, where verification takes
 * an explicit observation time). Pass --now <ISO-8601> to evaluate at a
 * different time: e.g. --now 2026-12-11T00:00:00Z makes the valid vectors
 * fail as expired, which demonstrates the expiry logic.
 *
 * Expected outcomes per vector:
 *  - valid: canonical JSON, digest and signature all recompute exactly;
 *    purpose is NODE_IDENTITY; lifetime <= 7 days; not expired at the
 *    evaluation time; not a local proof.
 *  - valid-key-order: as valid, plus the canonical JSON, digest and
 *    signature are byte-identical to manifest-minimal (object key order
 *    must not matter).
 *  - valid-discovery: the Master-signed discovery record recomputes
 *    exactly; lifetime <= 24h; not expired; its node_manifest_digest names
 *    manifest-minimal's digest.
 *  - mismatch: recomputed digest/signature differ from the recorded ones;
 *    the verifier must detect it.
 *  - expired: digest and signature recompute, but expiry is in the past at
 *    the evaluation time; the verifier must detect it.
 *  - wrong-purpose: the manifest is signed with an IDENTITY_DELEGATION key;
 *    the verifier must reject on purpose BEFORE the signature (the
 *    signature itself is cryptographically valid).
 *  - unknown-key: the signing key is not in the key directory; the verifier
 *    must reject as unknown key (the signature verifies against the
 *    recorded unknown public key, proving the failure is directory
 *    membership, not bad crypto).
 *  - local-proof: the manifest verifies cryptographically AND carries
 *    local_proof: true with a loopback URL and a null TLS fingerprint; the
 *    verifier must flag it certification-ineligible (LOCAL_PROOF).
 *
 * Exit 0 only if every vector behaves exactly as its expected outcome
 * demands. Exit 1 otherwise.
 */
import { createHash, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJsonStringify } from '../src/canonical-json.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const VECTORS_PATH = join(HERE, '..', '..', '..', 'docs', 'node', 'vectors', 'd04-vectors.json')

const NODE_ID_UUIDV7 = /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const PRINCIPAL_UUIDV7 = /^gf-principal:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MAX_MANIFEST_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
const MAX_RECORD_LIFETIME_MS = 24 * 60 * 60 * 1000

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function unsignedPayload(value) {
  const copy = { ...value }
  delete copy.digest
  delete copy.signature
  delete copy.canonicalJson
  return copy
}

function findKey(directory, keyId) {
  return (directory?.keys ?? []).find(key => key.keyId === keyId) ?? null
}

function verifySignature(canonical, signatureBase64, publicKeyPem) {
  try {
    return verify(null, Buffer.from(canonical, 'utf8'), publicKeyPem, Buffer.from(signatureBase64, 'base64'))
  } catch {
    return false
  }
}

/**
 * Full manifest verification in the normative order (docs/node/03-node-manifest.md §5),
 * returning the list of failures and the local-proof flag. The caller decides
 * which failures are expected for a given vector.
 */
function checkManifest(value, recordedCanonicalJson, publicKeyByKeyId, now) {
  const failures = []
  const payload = unsignedPayload(value)

  // 1. Shape.
  if (value.protocol_version !== 'greenfield-node-manifest/1.0') failures.push('protocol_version mismatch')
  if (typeof value.node_id !== 'string' || !NODE_ID_UUIDV7.test(value.node_id)) failures.push('node_id malformed')
  if (typeof value.short_name !== 'string' || value.short_name.length < 3 || value.short_name.length > 30) failures.push('short_name malformed')
  if (typeof value.signature !== 'string' || value.signature.length === 0) failures.push('signature missing')
  const issuedAt = new Date(value.issued_at).getTime()
  const expiresAt = new Date(value.expires_at).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) failures.push('issued_at/expires_at malformed')
  if (value.previous_manifest_hash !== null && !/^[0-9a-f]{64}$/.test(value.previous_manifest_hash ?? '')) failures.push('previous_manifest_hash malformed')

  // 2. Node match.
  if (value.key_directory?.nodeId !== value.node_id) failures.push('key directory nodeId mismatch')

  // 3. Key resolution.
  const key = findKey(value.key_directory, value.key_id)
  if (key === null) failures.push('UNKNOWN_KEY')

  // 4. Purpose — checked BEFORE the signature.
  if (key !== null && key.purpose !== 'NODE_IDENTITY') failures.push('WRONG_KEY_PURPOSE')

  // 5. Key state (vectors only carry ACTIVE keys; a REVOKED/ROTATED key is
  // a directory-level concern exercised by the D02 vectors).
  if (key !== null && key.state === 'REVOKED') failures.push('KEY_REVOKED')

  // Canonical JSON + digest + signature (steps 6-7 in the spec order are
  // signature-then-digest; both are recomputed here and reported together).
  const canonical = canonicalJsonStringify(payload)
  if (canonical !== recordedCanonicalJson) failures.push('canonical JSON mismatch')
  const digest = sha256Hex(canonical)
  if (digest !== value.digest) failures.push('digest mismatch')
  if (key !== null && key.purpose === 'NODE_IDENTITY') {
    const pem = publicKeyByKeyId[value.key_id]
    if (!pem || !verifySignature(canonical, value.signature, pem)) failures.push('signature mismatch')
  }

  // 8. Time.
  if (!Number.isNaN(issuedAt) && issuedAt > now.getTime()) failures.push('NOT_YET_VALID')
  if (!Number.isNaN(expiresAt) && expiresAt <= now.getTime()) failures.push('EXPIRED')
  if (!Number.isNaN(issuedAt) && !Number.isNaN(expiresAt) && expiresAt - issuedAt > MAX_MANIFEST_LIFETIME_MS) failures.push('TTL_EXCEEDED')

  // 10. Local proof (reported separately; it is not a cryptographic failure).
  const localProof = value.local_proof === true

  return { failures, localProof, canonical, digest }
}

function checkDiscoveryRecord(value, recordedCanonicalJson, masterPublicKeyPem, manifestDigest, now) {
  const failures = []
  const payload = unsignedPayload(value)
  if (value.protocol_version !== 'greenfield-discovery-record/1.0') failures.push('protocol_version mismatch')
  if (typeof value.principal_id !== 'string' || !PRINCIPAL_UUIDV7.test(value.principal_id)) failures.push('principal_id malformed')
  if (typeof value.home_node_id !== 'string' || !NODE_ID_UUIDV7.test(value.home_node_id)) failures.push('home_node_id malformed')
  if (!Number.isSafeInteger(value.authority_epoch) || value.authority_epoch < 1) failures.push('authority_epoch invalid')
  if (value.node_manifest_digest !== 'sha256:' + manifestDigest) failures.push('node_manifest_digest mismatch')

  const canonical = canonicalJsonStringify(payload)
  if (canonical !== recordedCanonicalJson) failures.push('canonical JSON mismatch')
  if (sha256Hex(canonical) !== value.digest) failures.push('digest mismatch')
  if (!verifySignature(canonical, value.signature, masterPublicKeyPem)) failures.push('signature mismatch')

  const issuedAt = new Date(value.issued_at).getTime()
  const expiresAt = new Date(value.expires_at).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) failures.push('issued_at/expires_at malformed')
  if (!Number.isNaN(issuedAt) && issuedAt > now.getTime()) failures.push('NOT_YET_VALID')
  if (!Number.isNaN(expiresAt) && expiresAt <= now.getTime()) failures.push('EXPIRED')
  if (!Number.isNaN(issuedAt) && !Number.isNaN(expiresAt) && expiresAt - issuedAt > MAX_RECORD_LIFETIME_MS) failures.push('TTL_EXCEEDED')

  return { failures }
}

function main() {
  const nowArgIndex = process.argv.indexOf('--now')
  const doc = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))
  const now = nowArgIndex >= 0 ? new Date(process.argv[nowArgIndex + 1]) : new Date(doc.reference_now)
  if (Number.isNaN(now.getTime())) {
    console.error('Invalid --now value: ' + process.argv[nowArgIndex + 1])
    process.exit(1)
  }

  const publicKeyByKeyId = {
    'node-identity-01': doc.test_node_identity_public_key_pem,
    'del-2026-12-03-01': doc.test_delegation_public_key_pem,
  }
  const minimal = doc.vectors.find(vector => vector.name === 'manifest-minimal')
  const minimalDigest = minimal?.value?.digest

  let failed = 0
  for (const vector of doc.vectors) {
    const label = 'FAIL ' + vector.name
    const fail = (reasons) => {
      console.error(label, reasons)
      failed += 1
    }

    if (vector.expected === 'valid-discovery') {
      const result = checkDiscoveryRecord(vector.value, vector.canonicalJson, doc.test_master_public_key_pem, minimalDigest, now)
      if (result.failures.length > 0) fail(result.failures)
      else console.log('PASS ' + vector.name)
      continue
    }

    const result = checkManifest(vector.value, vector.canonicalJson, publicKeyByKeyId, now)

    if (vector.expected === 'valid' || vector.expected === 'valid-key-order') {
      if (result.failures.length > 0) { fail(result.failures); continue }
      if (result.localProof) { fail(['manifest unexpectedly flagged local_proof']); continue }
      if (vector.expected === 'valid-key-order') {
        if (result.canonical !== minimal?.canonicalJson) { fail(['canonical JSON differs from manifest-minimal']); continue }
        if (vector.value.digest !== minimal?.value?.digest || vector.value.signature !== minimal?.value?.signature) {
          fail(['digest/signature differ from manifest-minimal']); continue
        }
      }
      console.log('PASS ' + vector.name)
      continue
    }

    if (vector.expected === 'mismatch') {
      if (result.failures.length === 0) { fail(['expected digest/signature mismatch, none detected']); continue }
      console.log('PASS ' + vector.name + ' (mismatch correctly detected: ' + result.failures.join('; ') + ')')
      continue
    }

    if (vector.expected === 'expired') {
      if (result.failures.length > 0 && !result.failures.includes('EXPIRED')) { fail(['expected a clean expired vector, got failures: ' + result.failures.join('; ')]); continue }
      if (!result.failures.includes('EXPIRED')) { fail(['expected expiry to be detected, manifest is not expired']); continue }
      console.log('PASS ' + vector.name + ' (expiry correctly detected)')
      continue
    }

    if (vector.expected === 'wrong-purpose') {
      if (!result.failures.includes('WRONG_KEY_PURPOSE')) { fail(['expected WRONG_KEY_PURPOSE, got: ' + result.failures.join('; ')]); continue }
      console.log('PASS ' + vector.name + ' (wrong purpose rejected before signature)')
      continue
    }

    if (vector.expected === 'unknown-key') {
      if (!result.failures.includes('UNKNOWN_KEY')) { fail(['expected UNKNOWN_KEY, got: ' + result.failures.join('; ')]); continue }
      // The signature must verify against the recorded unknown public key:
      // the failure is directory membership, not bad crypto.
      const canonical = canonicalJsonStringify(unsignedPayload(vector.value))
      if (!verifySignature(canonical, vector.value.signature, doc.test_unknown_public_key_pem)) {
        fail(['unknown-key vector signature does not verify against the recorded unknown key']); continue
      }
      console.log('PASS ' + vector.name + ' (unknown key rejected; signature itself valid)')
      continue
    }

    if (vector.expected === 'local-proof') {
      if (result.failures.length > 0) { fail(result.failures); continue }
      if (!result.localProof) { fail(['expected local_proof flag, manifest is not flagged']); continue }
      if (vector.value.api_base_url !== 'http://127.0.0.1:4120' || vector.value.tls_fingerprint !== null) {
        fail(['local-proof manifest must use a loopback URL and a null TLS fingerprint']); continue
      }
      console.log('PASS ' + vector.name + ' (verifies cryptographically; flagged certification-ineligible)')
      continue
    }

    fail(['unknown expected outcome: ' + vector.expected])
  }

  if (failed > 0) {
    console.error(failed + ' vector(s) failed.')
    process.exit(1)
  }
  console.log('All GF-D04-01 vectors passed.')
}

main()
