import {rm} from 'node:fs/promises'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

/**
 * Find 135 — rule-aware reorder and atomic multi-item move/copy for saved
 * collections. Positions and versions already existed (migration 087), but
 * nothing could change an order or move items between collections.
 */
describeIfDb('GreenField saved collection order and transfer (find 135)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-collection-order-135-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4049'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4049'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = mediaRoot
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  it('reorders the full set contiguously, conflicts on stale state, and moves/copies atomically', async () => {
    const owner = await createVerifiedUser(`ord${runSuffix}`.slice(0, 20), 'Order Owner')
    const outsider = await createVerifiedUser(`oro${runSuffix}`.slice(0, 20), 'Order Outsider')
    const posts: string[] = []
    for (let index = 0; index < 4; index++) {
      const postId = await createPost(owner.accessToken, `Ordered post ${index}`, `order-${index}-${runSuffix}`)
      expect((await authed(owner.accessToken, 'POST', `/v1/posts/${postId}/save`)).statusCode).toBe(200)
      posts.push(postId)
    }
    const source = await createCollection(owner.accessToken, 'Source')
    const target = await createCollection(owner.accessToken, 'Target')
    const items: string[] = []
    for (const postId of posts.slice(0, 3)) items.push(await addItem(owner.accessToken, source, postId))
    const targetItem = await addItem(owner.accessToken, target, posts[3])

    // Removing and re-adding leaves a position gap; a reorder of the same
    // sequence compacts it instead of pretending nothing needed doing.
    expect((await authed(owner.accessToken, 'DELETE', `/v1/me/collections/${source}/items/${items[1]}`)).statusCode).toBe(200)
    items[1] = await addItem(owner.accessToken, source, posts[1])
    let listed = await listItems(owner.accessToken, source)
    expect(listed.map((item: any) => item.position)).toEqual([0, 2, 3])

    const beforeReorder = await getCollection(owner.accessToken, source)
    const wanted = [items[1], items[0], items[2]]
    const reordered = await authed(owner.accessToken, 'PUT', `/v1/me/collections/${source}/items/order`,
      {expectedVersion: beforeReorder.version, itemIds: wanted})
    expect(reordered.statusCode, reordered.body).toBe(200)
    expect(reordered.json().data.itemIds).toEqual(wanted)
    expect(reordered.json().data.collection.version).toBe(beforeReorder.version + 1)
    listed = await listItems(owner.accessToken, source)
    expect(listed.map((item: any) => item.id)).toEqual(wanted)
    expect(listed.map((item: any) => item.position)).toEqual([0, 1, 2])

    // The same contiguous order again is a no-op: no version churn.
    const again = await authed(owner.accessToken, 'PUT', `/v1/me/collections/${source}/items/order`,
      {expectedVersion: beforeReorder.version + 1, itemIds: wanted})
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json().data.collection.version).toBe(beforeReorder.version + 1)

    // A stale version, a partial set, a foreign item and a repeat all fail
    // without touching the order.
    const current = await getCollection(owner.accessToken, source)
    for (const [body, status] of [
      [{expectedVersion: beforeReorder.version, itemIds: wanted}, 409],
      [{expectedVersion: current.version, itemIds: wanted.slice(0, 2)}, 409],
      [{expectedVersion: current.version, itemIds: [wanted[0], wanted[1], targetItem]}, 409],
      [{expectedVersion: current.version, itemIds: [wanted[0], wanted[0], wanted[2]]}, 400],
    ] as const) {
      const refused = await authed(owner.accessToken, 'PUT', `/v1/me/collections/${source}/items/order`, body)
      expect(refused.statusCode, refused.body).toBe(status)
    }
    expect((await listItems(owner.accessToken, source)).map((item: any) => item.id)).toEqual(wanted)
    expect((await authed(outsider.accessToken, 'PUT', `/v1/me/collections/${source}/items/order`,
      {expectedVersion: current.version, itemIds: wanted})).statusCode).toBe(404)
    expect((await app.inject({method: 'PUT', url: `/v1/me/collections/${source}/items/order`,
      payload: {expectedVersion: current.version, itemIds: wanted}})).statusCode).toBe(401)

    // Copy two items, in the order sent, into the front of the target. The
    // source — version included — is untouched.
    const sourceBefore = await getCollection(owner.accessToken, source)
    const targetBefore = await getCollection(owner.accessToken, target)
    const copied = await authed(owner.accessToken, 'POST', `/v1/me/collections/${source}/items/transfer`, {
      targetCollectionId: target, itemIds: [items[2], items[0]], mode: 'copy',
      expectedSourceVersion: sourceBefore.version, expectedTargetVersion: targetBefore.version, targetIndex: 0,
    })
    expect(copied.statusCode, copied.body).toBe(200)
    expect(copied.json().data.mode).toBe('copy')
    expect(copied.json().data.source.version).toBe(sourceBefore.version)
    expect(copied.json().data.target).toMatchObject({version: targetBefore.version + 1, itemCount: 3})
    const targetListed = await listItems(owner.accessToken, target)
    expect(targetListed.map((item: any) => item.postId)).toEqual([posts[2], posts[0], posts[3]])
    expect(targetListed.map((item: any) => item.position)).toEqual([0, 1, 2])
    expect(copied.json().data.transferredItemIds).toEqual(targetListed.slice(0, 2).map((item: any) => item.id))
    expect((await listItems(owner.accessToken, source)).map((item: any) => item.id)).toEqual(wanted)

    // Copying a post the target already holds refuses the WHOLE transfer,
    // including the innocent item beside it.
    const duplicate = await authed(owner.accessToken, 'POST', `/v1/me/collections/${source}/items/transfer`, {
      targetCollectionId: target, itemIds: [items[1], items[0]], mode: 'copy',
      expectedSourceVersion: (await getCollection(owner.accessToken, source)).version,
      expectedTargetVersion: (await getCollection(owner.accessToken, target)).version,
    })
    expect(duplicate.statusCode, duplicate.body).toBe(409)
    expect((await listItems(owner.accessToken, target)).map((item: any) => item.postId)).toEqual([posts[2], posts[0], posts[3]])

    // Move the remaining post to the end: it leaves the source, both sides
    // stay contiguous, both versions move once.
    const sourcePreMove = await getCollection(owner.accessToken, source)
    const targetPreMove = await getCollection(owner.accessToken, target)
    const moved = await authed(owner.accessToken, 'POST', `/v1/me/collections/${source}/items/transfer`, {
      targetCollectionId: target, itemIds: [items[1]], mode: 'move',
      expectedSourceVersion: sourcePreMove.version, expectedTargetVersion: targetPreMove.version,
    })
    expect(moved.statusCode, moved.body).toBe(200)
    expect(moved.json().data.source).toMatchObject({version: sourcePreMove.version + 1, itemCount: 2})
    expect(moved.json().data.target).toMatchObject({version: targetPreMove.version + 1, itemCount: 4})
    const sourceListed = await listItems(owner.accessToken, source)
    expect(sourceListed.map((item: any) => item.id)).toEqual([items[0], items[2]])
    expect(sourceListed.map((item: any) => item.position)).toEqual([0, 1])
    expect((await listItems(owner.accessToken, target)).map((item: any) => item.postId))
      .toEqual([posts[2], posts[0], posts[3], posts[1]])

    // Invalid drops change nothing: same collection, past-the-end index,
    // stale target version, an item not in the source, someone else's
    // collection as the target.
    const outsiderCollection = await createCollection(outsider.accessToken, 'Not Yours')
    const liveSource = await getCollection(owner.accessToken, source)
    const liveTarget = await getCollection(owner.accessToken, target)
    const base = {itemIds: [items[0]], mode: 'copy',
      expectedSourceVersion: liveSource.version, expectedTargetVersion: liveTarget.version}
    for (const [body, status] of [
      [{...base, targetCollectionId: source}, 400],
      [{...base, targetCollectionId: target, itemIds: [items[2]], targetIndex: 99}, 400],
      [{...base, targetCollectionId: target, expectedTargetVersion: liveTarget.version + 5}, 409],
      [{...base, targetCollectionId: target, itemIds: [targetItem]}, 404],
      [{...base, targetCollectionId: outsiderCollection}, 404],
    ] as const) {
      const refused = await authed(owner.accessToken, 'POST', `/v1/me/collections/${source}/items/transfer`, body)
      expect(refused.statusCode, refused.body).toBe(status)
    }
    expect((await getCollection(owner.accessToken, source)).version).toBe(liveSource.version)
    expect((await getCollection(owner.accessToken, target)).version).toBe(liveTarget.version)

    // A post no longer saved cannot be copied onward, exactly as it cannot
    // be added afresh.
    const fresh = await createCollection(owner.accessToken, 'Fresh')
    expect((await authed(owner.accessToken, 'DELETE', `/v1/posts/${posts[0]}/save`)).statusCode).toBe(200)
    const unsaved = await authed(owner.accessToken, 'POST', `/v1/me/collections/${source}/items/transfer`, {
      targetCollectionId: fresh, itemIds: [items[0]], mode: 'copy',
      expectedSourceVersion: (await getCollection(owner.accessToken, source)).version,
      expectedTargetVersion: (await getCollection(owner.accessToken, fresh)).version,
    })
    expect(unsaved.statusCode, unsaved.body).toBe(400)
    expect((await getCollection(owner.accessToken, fresh)).itemCount).toBe(0)

    // Moving back revives the soft-deleted source row for that save rather
    // than colliding with it.
    const targetNow = await listItems(owner.accessToken, target)
    const movedItem = targetNow.find((item: any) => item.postId === posts[1])
    const back = await authed(owner.accessToken, 'POST', `/v1/me/collections/${target}/items/transfer`, {
      targetCollectionId: source, itemIds: [movedItem.id], mode: 'move',
      expectedSourceVersion: (await getCollection(owner.accessToken, target)).version,
      expectedTargetVersion: (await getCollection(owner.accessToken, source)).version, targetIndex: 0,
    })
    expect(back.statusCode, back.body).toBe(200)
    expect(back.json().data.transferredItemIds).toEqual([items[1]])
    expect((await listItems(owner.accessToken, source)).map((item: any) => item.position)).toEqual([0, 1, 2])
  })

  async function createCollection(accessToken: string, name: string): Promise<string> {
    const response = await authed(accessToken, 'POST', '/v1/me/collections', {name})
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data.collection.id
  }

  async function addItem(accessToken: string, collectionId: string, postId: string): Promise<string> {
    const response = await authed(accessToken, 'POST', `/v1/me/collections/${collectionId}/items`, {postId})
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data.item.id
  }

  async function getCollection(accessToken: string, collectionId: string) {
    const response = await authed(accessToken, 'GET', `/v1/me/collections/${collectionId}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json().data.collection
  }

  async function listItems(accessToken: string, collectionId: string) {
    const response = await authed(accessToken, 'GET', `/v1/me/collections/${collectionId}/items?limit=50`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json().data.items
  }

  async function createPost(accessToken: string, text: string, idempotencyKey: string): Promise<string> {
    const response = await authed(accessToken, 'POST', '/v1/posts', {text, idempotencyKey})
    expect(response.statusCode, response.body).toBe(201)
    return response.json().data.id
  }

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = account.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
