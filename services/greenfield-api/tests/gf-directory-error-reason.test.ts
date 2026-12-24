import Fastify from 'fastify'
import {afterEach, describe, expect, it} from 'vitest'

import {registerDirectoryRoutes} from '../src/directory/routes.js'

/**
 * The directory package promises every rejection carries a
 * machine-readable `reason` alongside the human detail
 * (packages/greenfield-directory/src/http.ts: status >= 400 body is
 * `{reason, detail}`; errors.ts AC2: the failing step is named).
 * The Fastify adapter must not strip that reason when it wraps the
 * result in the API envelope, or callers can only string-match prose.
 *
 * No database: the Kysely executor is stubbed to return no rows, which
 * is exactly an empty directory. No keys, no signing.
 */
describe('directory route error reasons', () => {
  let app: ReturnType<typeof Fastify> | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  async function emptyDirectory() {
    app = Fastify()
    const db = {executeQuery: async () => ({rows: []})}
    await registerDirectoryRoutes(
      app,
      db as never,
      {adminHandles: []} as never,
      {resolveAccess: async () => null} as never,
    )
    return app
  }

  it('keeps DOCUMENT_NOT_PUBLISHED distinct from a plain 404', async () => {
    const server = await emptyDirectory()
    const response = await server.inject({method: 'GET', url: '/v1/directory/document'})
    expect(response.statusCode).toBe(404)
    const body = response.json()
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.details).toEqual({reason: 'DOCUMENT_NOT_PUBLISHED'})
    expect(body.error.message).toContain('No record-set document')
  })

  it('keeps TRUST_ROOTS_NOT_PUBLISHED and NOT_FOUND reasons', async () => {
    const server = await emptyDirectory()
    const roots = await server.inject({method: 'GET', url: '/v1/directory/trust-roots'})
    expect(roots.statusCode).toBe(404)
    expect(roots.json().error.details).toEqual({reason: 'TRUST_ROOTS_NOT_PUBLISHED'})

    const record = await server.inject({method: 'GET', url: '/v1/directory/records/missing-node'})
    expect(record.statusCode).toBe(404)
    expect(record.json().error.details).toEqual({reason: 'NOT_FOUND'})
  })

  it('keeps MALFORMED on a rejected submission body', async () => {
    const server = await emptyDirectory()
    const response = await server.inject({
      method: 'POST',
      url: '/v1/directory/rotations',
      payload: {},
    })
    expect(response.statusCode).toBe(400)
    const body = response.json()
    expect(body.error.code).toBe('VALIDATION_FAILED')
    expect(body.error.details).toEqual({reason: 'MALFORMED'})
  })
})
