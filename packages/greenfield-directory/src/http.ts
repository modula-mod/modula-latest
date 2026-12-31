import {DirectoryError} from './errors.js'
import type {DirectoryService} from './service.js'
import type {
  CertificationChecklist,
  MasterRolloverStatement,
  NodeRotationSubmission,
  RetirementAttestation,
  TrustRootDocument,
} from './types.js'

/**
 * Framework-agnostic HTTP semantics for the directory endpoints
 * (GF-D06-01, Child A).
 *
 * Each function takes the service plus already-parsed input and returns
 * `{status, body}`. Convention (the Fastify adapters rely on it):
 * status < 400 → success, body is the data payload; status >= 400 →
 * error, body is `{reason, detail}`. DirectoryError maps to its reason +
 * HTTP status; anything else propagates to the host's 500 handler.
 *
 * Anti-enumeration (U11): missing resources and quarantined records share
 * the identical 404 `{reason: 'NOT_FOUND'}` shape; missing/used
 * challenges share the identical 404 `{reason: 'CHALLENGE_NOT_FOUND'}`.
 */

export type HttpResult = {status: number; body: Record<string, unknown>}

function success(status: number, body: Record<string, unknown>): HttpResult {
  return {status, body}
}

function failure(error: DirectoryError): HttpResult {
  return {status: error.status, body: {reason: error.reason, detail: error.detail}}
}

async function guard(fn: () => Promise<HttpResult>): Promise<HttpResult> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof DirectoryError) return failure(error)
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new DirectoryError('MALFORMED', `${field} must be a non-empty string`)
  }
  return value
}

function requireReason(body: unknown): string {
  if (!isRecord(body)) throw new DirectoryError('MALFORMED', 'Body must be an object with a reason')
  return requireString(body, 'reason')
}

function asChecklist(body: unknown): CertificationChecklist {
  if (!isRecord(body)) throw new DirectoryError('MALFORMED', 'Checklist must be an object')
  const pick = (field: string): boolean => body[field] === true
  return {
    operatorIdentity: pick('operatorIdentity'),
    certifiedRelease: pick('certifiedRelease'),
    tls: pick('tls'),
    keysOnNode: pick('keysOnNode'),
    backupsRestoreDrill: pick('backupsRestoreDrill'),
    abuseContact: pick('abuseContact'),
    notes: typeof body.notes === 'string' ? body.notes : undefined,
  }
}

/** POST /v1/directory/registrations — submit a signed manifest; 202 with the proof-of-possession challenge. */
export function submitRegistrationHttp(service: DirectoryService, body: unknown): Promise<HttpResult> {
  return guard(async () => {
    const submission = await service.submitRegistration(body)
    return success(202, {
      status: 'challenge',
      nodeId: submission.nodeId,
      shortName: submission.shortName,
      reissue: submission.reissue,
      nonce: submission.challenge.nonce,
      challengeExpiresAt: submission.challenge.expiresAt,
    })
  })
}

/** POST /v1/directory/registrations/proof — answer the challenge; 201 with the pending (or re-issued) record. */
export function answerChallengeHttp(service: DirectoryService, body: unknown): Promise<HttpResult> {
  return guard(async () => {
    if (!isRecord(body)) throw new DirectoryError('MALFORMED', 'Body must be an object')
    const {record, reissued} = await service.answerChallenge({
      nodeId: requireString(body, 'nodeId'),
      nonce: requireString(body, 'nonce'),
      signature: requireString(body, 'signature'),
    })
    return success(201, {record, reissued})
  })
}

/** GET /v1/directory/records/:nodeId — direct fetch. Quarantined and missing share the 404 shape (U11). */
export function getRecordHttp(service: DirectoryService, nodeId: string): Promise<HttpResult> {
  return guard(async () => {
    const record = await service.getRecordForDirectFetch(nodeId)
    if (!record) throw new DirectoryError('NOT_FOUND', `No directory record for node ${nodeId}`)
    return success(200, {record})
  })
}

/** GET /v1/directory/records?short_name= — same fetch rules as by node_id. */
export function getRecordByShortNameHttp(service: DirectoryService, shortName: string): Promise<HttpResult> {
  return guard(async () => {
    const records = await service.listRecords()
    const match = records.find(record => record.short_name === shortName) ?? null
    if (!match || match.status === 'quarantined') {
      throw new DirectoryError('NOT_FOUND', `No directory record for short name ${shortName}`)
    }
    const record = await service.getRecordForDirectFetch(match.node_id)
    if (!record) throw new DirectoryError('NOT_FOUND', `No directory record for short name ${shortName}`)
    return success(200, {record})
  })
}

/** GET /v1/directory/document — the latest published Master-signed record-set document. */
export function getDocumentHttp(service: DirectoryService): Promise<HttpResult> {
  return guard(async () => {
    const document = await service.getLatestPublishedDocument()
    if (!document) throw new DirectoryError('DOCUMENT_NOT_PUBLISHED', 'No record-set document has been published yet')
    return success(200, {document})
  })
}

/** GET /v1/directory/trust-roots — the latest published trust-root document. */
export function getTrustRootsHttp(service: DirectoryService): Promise<HttpResult> {
  return guard(async () => {
    const document = await service.getLatestTrustRootDocument()
    if (!document) throw new DirectoryError('TRUST_ROOTS_NOT_PUBLISHED', 'No trust-root document has been published yet')
    return success(200, {document})
  })
}

/** POST /v1/directory/rotations — a node publishes its NODE_IDENTITY rotation (U8). */
export function submitRotationHttp(service: DirectoryService, body: unknown): Promise<HttpResult> {
  return guard(async () => {
    if (!isRecord(body)) throw new DirectoryError('MALFORMED', 'Body must be an object')
    const submission = body as unknown as NodeRotationSubmission
    if (!isRecord(submission.rotationRecord) || typeof submission.newKeyProof !== 'string') {
      throw new DirectoryError('MALFORMED', 'Body must carry rotationRecord and newKeyProof')
    }
    const event = await service.submitNodeRotation(submission)
    return success(200, {event})
  })
}

/** POST /v1/directory/nodes/:nodeId/certify — Master operator only. */
export function certifyHttp(
  service: DirectoryService,
  nodeId: string,
  body: unknown,
  actor: string,
): Promise<HttpResult> {
  return guard(async () => {
    if (!isRecord(body) || !isRecord(body.checklist)) {
      throw new DirectoryError('MALFORMED', 'Body must carry a checklist object')
    }
    const {record, certification} = await service.certifyNode(nodeId, asChecklist(body.checklist), actor)
    return success(200, {record, certification})
  })
}

function transitionHttp(
  service: DirectoryService,
  nodeId: string,
  body: unknown,
  run: (reason: string) => Promise<unknown>,
): Promise<HttpResult> {
  return guard(async () => {
    const reason = requireReason(body)
    const record = await run(reason)
    return success(200, {record})
  })
}

/** POST /v1/directory/nodes/:nodeId/suspend — Master operator only. */
export function suspendHttp(service: DirectoryService, nodeId: string, body: unknown, actor: string): Promise<HttpResult> {
  return transitionHttp(service, nodeId, body, reason => service.suspendNode(nodeId, reason, actor))
}

/** POST /v1/directory/nodes/:nodeId/reinstate — Master operator only. Body may carry requireRecertification. */
export function reinstateHttp(service: DirectoryService, nodeId: string, body: unknown, actor: string): Promise<HttpResult> {
  return transitionHttp(service, nodeId, body, reason =>
    service.reinstateNode(nodeId, reason, actor, {
      requireRecertification: isRecord(body) && body.requireRecertification === true,
    }),
  )
}

/** POST /v1/directory/nodes/:nodeId/revoke — Master operator only. */
export function revokeHttp(service: DirectoryService, nodeId: string, body: unknown, actor: string): Promise<HttpResult> {
  return transitionHttp(service, nodeId, body, reason => service.revokeNode(nodeId, reason, actor))
}

/** POST /v1/directory/nodes/:nodeId/retire — Master operator only. Body carries the attestation, optional emergencyPlanId, and the operator-confirmation note. */
export function retireHttp(service: DirectoryService, nodeId: string, body: unknown, actor: string): Promise<HttpResult> {
  return guard(async () => {
    if (!isRecord(body)) throw new DirectoryError('MALFORMED', 'Body must be an object')
    const reason = requireString(body, 'reason')
    if (!isRecord(body.attestation)) {
      throw new DirectoryError('MALFORMED', 'Body must carry an attestation object')
    }
    const attestation = body.attestation as unknown as RetirementAttestation
    const note =
      isRecord(body.operatorConfirmation) && typeof body.operatorConfirmation.note === 'string'
        ? body.operatorConfirmation.note
        : typeof body.operatorConfirmationNote === 'string'
          ? body.operatorConfirmationNote
          : null
    if (note === null || note.length === 0) {
      throw new DirectoryError(
        'RETIREMENT_NEEDS_OPERATOR_CONFIRMATION',
        'Retirement needs the operator-confirmation note describing the out-of-band check',
      )
    }
    // Provenance is a server fact, not body input: the note is the only
    // part of the confirmation the caller supplies. Who confirmed is the
    // authenticated actor the route adapter passed in, and when is taken
    // here, so a body can neither name another operator nor backdate (or
    // garble) the out-of-band check in the retirement record.
    const confirmedBy = actor
    const confirmedAt = new Date().toISOString()
    const {record, retirement} = await service.retireNode(nodeId, reason, actor, {
      attestation,
      emergencyPlanId:
        typeof body.emergencyPlanId === 'string' && body.emergencyPlanId.length > 0
          ? body.emergencyPlanId
          : null,
      operatorConfirmation: {confirmedBy, confirmedAt, note},
    })
    return success(200, {record, retirement})
  })
}

/** POST /v1/directory/nodes/:nodeId/quarantine — Master operator only. */
export function quarantineHttp(service: DirectoryService, nodeId: string, body: unknown, actor: string): Promise<HttpResult> {
  return transitionHttp(service, nodeId, body, reason => service.quarantineNode(nodeId, reason, actor))
}

/** POST /v1/directory/nodes/:nodeId/quarantine/lift — Master operator only. The node returns to `pending` (re-certification required). */
export function liftQuarantineHttp(service: DirectoryService, nodeId: string, body: unknown, actor: string): Promise<HttpResult> {
  return transitionHttp(service, nodeId, body, reason => service.liftQuarantine(nodeId, reason, actor))
}

/** GET /v1/directory/nodes/:nodeId/transitions — Master operator only. */
export function listTransitionsHttp(service: DirectoryService, nodeId: string): Promise<HttpResult> {
  return guard(async () => {
    const record = await service.getRecordByNodeId(nodeId)
    const transitions = await service.listTransitions(nodeId)
    if (!record && transitions.length === 0) {
      throw new DirectoryError('NODE_NOT_FOUND', `Node ${nodeId} is not registered`)
    }
    return success(200, {transitions})
  })
}

/** POST /v1/directory/document — accept a pre-signed record-set document (operator ceremony signs off-API). */
export function publishDocumentHttp(service: DirectoryService, body: unknown): Promise<HttpResult> {
  return guard(async () => {
    if (!isRecord(body) || !isRecord(body.document)) {
      throw new DirectoryError('MALFORMED', 'Body must carry a document object')
    }
    const document = await service.storePublishedDocument(body.document)
    return success(201, {document})
  })
}

/** POST /v1/directory/trust-roots/rollover — accept a rollover statement + new trust-root document (Master operator only). */
export function submitRolloverHttp(service: DirectoryService, body: unknown): Promise<HttpResult> {
  return guard(async () => {
    if (!isRecord(body) || !isRecord(body.rollover) || !isRecord(body.trustRootDocument)) {
      throw new DirectoryError('MALFORMED', 'Body must carry rollover and trustRootDocument objects')
    }
    const result = await service.submitMasterRollover({
      rollover: body.rollover as unknown as MasterRolloverStatement,
      trustRootDocument: body.trustRootDocument as unknown as TrustRootDocument,
    })
    return success(200, {
      rollover: result.rollover,
      trustRootDocument: result.trustRootDocument,
      oldKeyId: result.oldKeyId,
      newKeyId: result.newKeyId,
      graceUntil: result.graceUntil,
    })
  })
}
