import type {FastifyInstance, FastifyReply} from 'fastify'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * Find 201: the API deprecation timeline, machine-readable.
 *
 * There is exactly one deprecated route in Greenfield today, and this
 * registry says so rather than inventing a lifecycle around routes that
 * are not deprecated. It also refuses to invent the two dates a
 * deprecation page usually carries: no announcement date was recorded
 * when the Deprecation header shipped, and no sunset date has been set
 * by anyone, so both are null and `sunsetScheduled` is false. A date
 * here would be a promise nobody made.
 *
 * What is real: the route still serves the same bytes, its successor is
 * live, and every response from the deprecated route — success or
 * error — carries the Deprecation header and a Link back to the stable
 * URL for this entry (plus the successor link once the digest is
 * known). That header wiring lives in `applyDeprecationHeaders` below
 * and is called by the route itself, so this file and the wire cannot
 * quietly drift apart.
 *
 * What is not built, and is said out loud in the payload: per-route or
 * per-module traffic counts. No such counters exist, and adding
 * request logging to find out who still calls a route is a privacy
 * decision, not a slice of this find.
 */

export type ApiDeprecation = {
  id: string
  /** Stable URL for this entry. */
  url: string
  method: string
  path: string
  status: 'deprecated'
  /** Null when no announcement date was recorded. Never back-filled. */
  deprecatedSince: string | null
  /** Null until a real removal date is set. */
  sunset: string | null
  sunsetScheduled: boolean
  successor: {method: string; path: string; relation: 'successor-version'}
  summary: string
  migration: string[]
  responseHeaders: string[]
  usage: {available: false; reason: string}
}

export const REGISTRY_RELEASE_ARTIFACT_DEPRECATION: ApiDeprecation = {
  id: 'registry-release-artifact',
  url: '/v1/api/deprecations/registry-release-artifact',
  method: 'GET',
  path: '/v1/registry/releases/:releaseId/artifact',
  status: 'deprecated',
  deprecatedSince: null,
  sunset: null,
  sunsetScheduled: false,
  successor: {
    method: 'GET',
    path: '/v1/registry/artifacts/:sha256',
    relation: 'successor-version',
  },
  summary:
    'Release packages are content-addressed. The release-scoped artifact route still serves the ' +
    'same verified bytes, but the canonical route names the artifact by its SHA-256 digest, so a ' +
    'client can cache, resume and verify it without trusting which release it came from.',
  migration: [
    'Read GET /v1/registry/releases/:releaseId/descriptor and take packageDigest.',
    'Fetch GET /v1/registry/artifacts/:sha256 with that digest.',
    'Or follow the successor-version Link header on any response from the deprecated route.',
  ],
  responseHeaders: ['Deprecation', 'Link'],
  usage: {
    available: false,
    reason: 'No per-route or per-module traffic counters exist, so affected callers cannot be counted honestly.',
  },
}

export const API_DEPRECATIONS: readonly ApiDeprecation[] = [REGISTRY_RELEASE_ARTIFACT_DEPRECATION]

/**
 * Stamp a deprecated route's response. Called before the work, so an
 * error response carries the signal too — a client hitting a 404 on a
 * deprecated route is exactly the client that needs to be told. The
 * successor href is only known once the route has resolved it, so the
 * route calls this again with it and the Link header is rebuilt whole
 * rather than appended to.
 *
 * No Sunset header: there is no sunset date, and the header would have
 * to carry an invented one.
 */
export function applyDeprecationHeaders(reply: FastifyReply, deprecation: ApiDeprecation, successorHref?: string): void {
  const links = [`<${deprecation.url}>; rel="deprecation"`]
  if (successorHref) links.push(`<${successorHref}>; rel="successor-version"`)
  reply.header('Deprecation', 'true').header('Link', links.join(', '))
}

export async function registerApiDeprecationRoutes(
  app: FastifyInstance,
  options: {profileConfig: Record<string, unknown>},
): Promise<void> {
  app.get('/v1/api/deprecations', options.profileConfig, async (request, reply) => {
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .send(successEnvelope({deprecations: API_DEPRECATIONS}, request.id))
  })

  app.get('/v1/api/deprecations/:deprecationId', options.profileConfig, async (request, reply) => {
    const {deprecationId} = request.params as {deprecationId: string}
    const deprecation = API_DEPRECATIONS.find(entry => entry.id === deprecationId)
    if (!deprecation) {
      return reply
        .code(statusForError('NOT_FOUND'))
        .send(failureEnvelope('NOT_FOUND', 'Deprecation not found', request.id))
    }
    return reply.header('Cache-Control', 'public, max-age=300').send(successEnvelope(deprecation, request.id))
  })
}
