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
 *    the hash of the full manifest-minimal (canonical JSON including
 *    digest and signature — the same hash previous_manifest_hash links).
 *  - valid-chain: the manifest links to the previous manifest by its full
 *    hash; the chain verifies and the manifest is otherwise valid.
 *  - broken-chain: previous_manifest_hash does not name the previous
 *    manifest's full hash; the verifier must reject as BROKEN_CHAIN.
 *  - key-superseded: the signing key is ROTATED and the manifest was issued
 *    after the rotation; the verifier must reject as KEY_SUPERSEDED.
 *  - key-rotated-expired: the signing key is ROTATED, the manifest was
 *    issued before the rotation, but it is observed past the 7-day grace
 *    window; the verifier must reject as KEY_ROTATED_EXPIRED (EXPIRED
 *    co-fires by construction — the 7-day lifetime bound).
 *  - valid-rotation-record: applying the NodeIdentityRotationRecord leaves
 *    the old key ROTATED with rotatedAt set and the new key ACTIVE with
 *    rotatedFromKeyId set to the old key; the input directory is unchanged.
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
import { createHash, createPublicKey, verify } from 'node:crypto'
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
const MAX_ROTATION_GRACE_MS = 7 * 24 * 60 * 60 * 1000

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
function checkManifest(value, recordedCanonicalJson, publicKeyByKeyId, now, expectedPreviousHash = null) {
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

  // 5. Key state. REVOKED never verifies. ROTATED verifies only inside the
  // 7-day grace window: issued before the rotation and observed within 7
  // days after it. Issued after the rotation -> KEY_SUPERSEDED; observed
  // past the window -> KEY_ROTATED_EXPIRED. A ROTATED key with a missing or
  // unparseable rotatedAt fails closed as KEY_ROTATED_EXPIRED (no grace
  // window can be established). (D02's vectors exercise delegation-key
  // rotation; these vectors exercise NODE_IDENTITY rotation.)
  if (key !== null && key.state === 'REVOKED') failures.push('KEY_REVOKED')
  if (key !== null && key.state === 'ROTATED') {
    const rotatedMs = key.rotatedAt ? new Date(key.rotatedAt).getTime() : Number.NaN
    if (Number.isNaN(rotatedMs) || Number.isNaN(issuedAt)) {
      failures.push('KEY_ROTATED_EXPIRED')
    } else if (issuedAt >= rotatedMs) {
      failures.push('KEY_SUPERSEDED')
    } else if (now.getTime() > rotatedMs + MAX_ROTATION_GRACE_MS) {
      failures.push('KEY_ROTATED_EXPIRED')
    }
  }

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

  // 9. Hash chain — only when the manifest links to a previous manifest.
  // The link must name the full hash of the known previous manifest
  // (canonical JSON including digest and signature).
  if (value.previous_manifest_hash !== null && value.previous_manifest_hash !== undefined) {
    if (value.previous_manifest_hash !== expectedPreviousHash) failures.push('BROKEN_CHAIN')
  }

  // 10. Local proof (reported separately; it is not a cryptographic failure).
  const localProof = value.local_proof === true

  return { failures, localProof, canonical, digest }
}


/**
 * Reference implementation of the D04 NodeIdentityRotationRecord apply
 * rules (docs/node/03-node-manifest.md §6). Returns a NEW directory (the
 * input is never mutated): the old key becomes ROTATED with rotatedAt set,
 * the new key is appended ACTIVE with rotatedFromKeyId set to the old key.
 * Throws on any inconsistency — a bad rotation record must never partially
 * apply. Distinct from D02's applyKeyRotationRecord, which is
 * IDENTITY_DELEGATION-only and throws for NODE_IDENTITY keys.
 */
function applyNodeIdentityRotationRecord(directory, record, now) {
  const fail = (reason) => { throw new Error(reason) }
  if (record.nodeId !== directory.nodeId) fail('NODE_MISMATCH')
  const rotatedMs = new Date(record.rotatedAt).getTime()
  if (Number.isNaN(rotatedMs) || rotatedMs > now.getTime()) fail('BAD_ROTATION_RECORD')
  const oldKey = findKey(directory, record.oldKeyId)
  if (oldKey === null || oldKey.purpose !== 'NODE_IDENTITY' || oldKey.state !== 'ACTIVE') fail('KEY_NOT_ACTIVE')
  const newKey = record.newKey
  if (!newKey || typeof newKey.keyId !== 'string' || newKey.keyId === record.oldKeyId) fail('BAD_ROTATION_RECORD')
  if (findKey(directory, newKey.keyId) !== null) fail('BAD_ROTATION_RECORD')
  if (newKey.purpose !== 'NODE_IDENTITY' || newKey.state !== 'ACTIVE') fail('BAD_ROTATION_RECORD')
  const validFromMs = new Date(newKey.validFrom).getTime()
  const validUntilMs = newKey.validUntil === null ? null : new Date(newKey.validUntil).getTime()
  if (!(validFromMs <= rotatedMs)) fail('BAD_ROTATION_RECORD')
  if (validUntilMs !== null && !(rotatedMs <= validUntilMs)) fail('BAD_ROTATION_RECORD')
  const recordWithoutSignature = { ...record }
  delete recordWithoutSignature.signature
  const canonical = canonicalJsonStringify(recordWithoutSignature)
  const oldPublicKey = createPublicKey({ key: Buffer.from(oldKey.publicKeyDerBase64, 'base64'), format: 'der', type: 'spki' })
  if (!verifySignature(canonical, record.signature, oldPublicKey)) fail('BAD_SIGNATURE')
  const next = JSON.parse(JSON.stringify(directory))
  const nextOld = next.keys.find(key => key.keyId === record.oldKeyId)
  nextOld.state = 'ROTATED'
  nextOld.rotatedAt = record.rotatedAt
  next.keys.push({ ...newKey, rotatedFromKeyId: record.oldKeyId })
  return next
}

function checkDiscoveryRecord(value, recordedCanonicalJson, masterPublicKeyPem, manifestFullHash, now) {
  const failures = []
  const payload = unsignedPayload(value)
  if (value.protocol_version !== 'greenfield-discovery-record/1.0') failures.push('protocol_version mismatch')
  if (typeof value.principal_id !== 'string' || !PRINCIPAL_UUIDV7.test(value.principal_id)) failures.push('principal_id malformed')
  if (typeof value.home_node_id !== 'string' || !NODE_ID_UUIDV7.test(value.home_node_id)) failures.push('home_node_id malformed')
  if (!Number.isSafeInteger(value.authority_epoch) || value.authority_epoch < 1) failures.push('authority_epoch invalid')
  if (value.node_manifest_digest !== 'sha256:' + manifestFullHash) failures.push('node_manifest_digest mismatch')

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
  // The chain link / discovery digest: SHA-256 of the canonical JSON of the
  // FULL minimal manifest value (digest and signature included) — not the
  // manifest's own `digest` field, which covers the payload without them.
  const minimalFullHash = minimal ? sha256Hex(canonicalJsonStringify(minimal.value)) : null

  let failed = 0
  for (const vector of doc.vectors) {
    const label = 'FAIL ' + vector.name
    const fail = (reasons) => {
      console.error(label, reasons)
      failed += 1
    }

    if (vector.expected === 'valid-discovery') {
      const result = checkDiscoveryRecord(vector.value, vector.canonicalJson, doc.test_master_public_key_pem, minimalFullHash, now)
      if (result.failures.length > 0) fail(result.failures)
      else console.log('PASS ' + vector.name)
      continue
    }

    const result = checkManifest(vector.value, vector.canonicalJson, publicKeyByKeyId, now, minimalFullHash)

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


    if (vector.expected === 'valid-chain') {
      if (result.failures.length > 0) { fail(result.failures); continue }
      if (result.localProof) { fail(['manifest unexpectedly flagged local_proof']); continue }
      if (vector.value.previous_manifest_hash !== minimalFullHash) { fail(['previous_manifest_hash does not name the full hash of manifest-minimal']); continue }
      console.log('PASS ' + vector.name + ' (chain links to manifest-minimal)')
      continue
    }

    if (vector.expected === 'broken-chain') {
      if (!result.failures.includes('BROKEN_CHAIN')) { fail(['expected BROKEN_CHAIN, got: ' + result.failures.join('; ')]); continue }
      console.log('PASS ' + vector.name + ' (broken chain rejected)')
      continue
    }

    if (vector.expected === 'key-superseded') {
      if (!result.failures.includes('KEY_SUPERSEDED')) { fail(['expected KEY_SUPERSEDED, got: ' + result.failures.join('; ')]); continue }
      console.log('PASS ' + vector.name + ' (manifest issued after rotation rejected)')
      continue
    }

    if (vector.expected === 'key-rotated-expired') {
      if (!result.failures.includes('KEY_ROTATED_EXPIRED')) { fail(['expected KEY_ROTATED_EXPIRED, got: ' + result.failures.join('; ')]); continue }
      console.log('PASS ' + vector.name + ' (manifest observed past the grace window rejected; failures: ' + result.failures.join('; ') + ')')
      continue
    }

    if (vector.expected === 'valid-rotation-record') {
      if (canonicalJsonStringify(unsignedPayload(vector.value)) !== vector.canonicalJson) { fail(['rotation record canonical JSON does not recompute']); continue }
      const directoryBefore = JSON.stringify(minimal.value.key_directory)
      let next
      try {
        next = applyNodeIdentityRotationRecord(minimal.value.key_directory, vector.value, now)
      } catch (error) {
        fail(['rotation record rejected: ' + error.message]); continue
      }
      if (JSON.stringify(minimal.value.key_directory) !== directoryBefore) { fail(['apply mutated the input directory']); continue }
      const oldKey = findKey(next, vector.value.oldKeyId)
      const newKey = findKey(next, vector.value.newKey.keyId)
      if (!oldKey || oldKey.state !== 'ROTATED' || oldKey.rotatedAt !== vector.value.rotatedAt) { fail(['old key is not ROTATED with rotatedAt set']); continue }
      if (!newKey || newKey.state !== 'ACTIVE' || newKey.rotatedFromKeyId !== vector.value.oldKeyId) { fail(['new key is not ACTIVE with rotatedFromKeyId set']); continue }
      console.log('PASS ' + vector.name + ' (old key ROTATED, new key ACTIVE)')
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
