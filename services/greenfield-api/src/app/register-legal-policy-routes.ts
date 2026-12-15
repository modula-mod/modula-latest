import {createHash} from 'node:crypto'
import type {FastifyInstance} from 'fastify'
import {
  POLICY_VERSIONS,
  diffPolicyVersions,
  validatePolicyRegistry,
  type PolicyDocumentVersion,
} from '@modula/greenfield-contracts'

import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * Public policy changelog (Modula idea 24): rules versioned like features.
 * Read-only and unauthenticated on purpose — anyone, signed in or not, can
 * see every recorded version of the privacy policy and terms, what changed
 * between two versions, and a content hash to check the text against.
 *
 * The registry lives in code (@modula/greenfield-contracts legal-policy),
 * so adding a version goes through review and there is no endpoint that can
 * rewrite history. Today it holds only the 2026-10-03 drafts, and these
 * routes say so: status "draft", no effective date, nothing in force.
 */

function contentHash(entry: PolicyDocumentVersion): string {
  // Hash the text a person actually reads, in a fixed field order.
  const canonical = JSON.stringify({
    documentId: entry.documentId,
    version: entry.version,
    title: entry.document.title,
    summary: entry.document.summary,
    sections: entry.document.sections.map(section => ({
      heading: section.heading,
      paragraphs: section.paragraphs,
    })),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

function versionSummary(entry: PolicyDocumentVersion) {
  return {
    documentId: entry.documentId,
    version: entry.version,
    status: entry.status,
    title: entry.document.title,
    updatedAt: entry.updatedAt,
    announcedAt: entry.announcedAt,
    effectiveAt: entry.effectiveAt,
    supersededAt: entry.supersededAt,
    noticeDays: entry.noticeDays,
    changeSummary: entry.changeSummary,
    contentSha256: contentHash(entry),
  }
}

function versionsFor(documentId: string): PolicyDocumentVersion[] {
  return POLICY_VERSIONS.filter(entry => entry.documentId === documentId)
}

export async function registerLegalPolicyRoutes(
  app: FastifyInstance,
  options: {feedConfig: Record<string, any>},
): Promise<void> {
  // A malformed registry is a build-time mistake; refuse to serve it rather
  // than publish a policy history that contradicts itself.
  const problems = validatePolicyRegistry(POLICY_VERSIONS)
  if (problems.length > 0) {
    throw new Error(`Policy registry is invalid: ${problems.join('; ')}`)
  }
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const documentParams = {
    type: 'object',
    additionalProperties: false,
    required: ['documentId'],
    properties: {documentId: {type: 'string', minLength: 1, maxLength: 32}},
  }
  const notFound = (reply: any, requestId: string, message: string) =>
    reply.code(statusForError('NOT_FOUND')).send(failureEnvelope('NOT_FOUND', message, requestId))

  app.get('/v1/legal/policies', read(), async (request: any, reply: any) => {
    const documentIds = [...new Set(POLICY_VERSIONS.map(entry => entry.documentId))]
    return reply.header('Cache-Control', 'public, max-age=300').send(successEnvelope({
      documents: documentIds.map(documentId => {
        const versions = versionsFor(documentId)
        const effective = versions.find(entry => entry.status === 'effective')
        return {
          documentId,
          // Null today, honestly: only drafts exist, nothing is in effect.
          effectiveVersion: effective ? effective.version : null,
          versions: versions.map(versionSummary),
        }
      }),
    }, request.id))
  })

  app.get('/v1/legal/policies/:documentId', read({schema: {params: documentParams}}),
    async (request: any, reply: any) => {
      const versions = versionsFor(String(request.params.documentId))
      if (versions.length === 0) return notFound(reply, request.id, 'No such policy document')
      return reply.header('Cache-Control', 'public, max-age=300').send(successEnvelope({
        documentId: String(request.params.documentId),
        effectiveVersion: versions.find(e => e.status === 'effective')?.version ?? null,
        versions: versions.map(entry => ({
          ...versionSummary(entry),
          summary: entry.document.summary,
          sections: entry.document.sections,
        })),
      }, request.id))
    })

  app.get('/v1/legal/policies/:documentId/diff', read({
    schema: {
      params: documentParams,
      querystring: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to'],
        properties: {
          from: {type: 'string', minLength: 1, maxLength: 64},
          to: {type: 'string', minLength: 1, maxLength: 64},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const versions = versionsFor(String(request.params.documentId))
    const from = versions.find(entry => entry.version === String(request.query.from))
    const to = versions.find(entry => entry.version === String(request.query.to))
    if (!from || !to) return notFound(reply, request.id, 'No such policy version')
    return reply.header('Cache-Control', 'public, max-age=300').send(successEnvelope({
      documentId: from.documentId,
      from: versionSummary(from),
      to: versionSummary(to),
      sections: diffPolicyVersions(from, to),
    }, request.id))
  })
}
