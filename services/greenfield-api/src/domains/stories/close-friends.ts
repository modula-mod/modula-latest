import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'

/**
 * P8 Stories+ close friends (migration 153).
 *
 * The owner's private list. A story posted with visibility 'close' is
 * viewable only by this list — previously 'close' behaved like
 * 'followers' (any follower could view it). Adding requires the target
 * to follow the owner (the IG rule) and to not be blocked in either
 * direction. Membership is private to the owner.
 */

export const CLOSE_FRIENDS_MAX = 500

export type CloseFriendDto = {
  actorId: string
  profileId: string
  handle: string
  displayName: string
  avatarUrl: string | null
  addedAt: string
}

function fail(code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT', message: string, reason?: string): never {
  throw Object.assign(new Error(message), {code, ...(reason ? {details: {reason}} : {})})
}

export class CloseFriendsService {
  constructor(private readonly db: ModulaDb) {}

  async isCloseFriend(ownerActorId: string, viewerActorId: string): Promise<boolean> {
    const row = await this.db.selectFrom('greenfield_close_friends')
      .select('friend_actor_id')
      .where('owner_actor_id', '=', ownerActorId)
      .where('friend_actor_id', '=', viewerActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return Boolean(row)
  }

  async list(ownerActorId: string): Promise<{items: CloseFriendDto[]}> {
    const rows = await this.db.selectFrom('greenfield_close_friends as cf')
      .innerJoin('profiles as p', 'p.actor_id', 'cf.friend_actor_id')
      .select(['cf.friend_actor_id', 'cf.created_at', 'p.id as profile_id', 'p.handle', 'p.display_name', 'p.avatar_url'])
      .where('cf.owner_actor_id', '=', ownerActorId)
      .where('cf.deleted_at', 'is', null)
      .where('p.deleted_at', 'is', null)
      .orderBy('cf.created_at', 'desc')
      .limit(CLOSE_FRIENDS_MAX)
      .execute()
    return {
      items: rows.map(row => ({
        actorId: row.friend_actor_id,
        profileId: row.profile_id,
        handle: row.handle,
        displayName: row.display_name,
        avatarUrl: row.avatar_url,
        addedAt: row.created_at.toISOString(),
      })),
    }
  }

  async add(ownerActorId: string, friendActorIdRaw: unknown): Promise<CloseFriendDto> {
    const friendActorId = typeof friendActorIdRaw === 'string' ? friendActorIdRaw : ''
    // Actor ids are prefixed (actor-<uuid>); same shape as custom-feeds.ts.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(friendActorId)) {
      fail('VALIDATION_FAILED', 'Valid actor id is required')
    }
    if (friendActorId === ownerActorId) {
      fail('VALIDATION_FAILED', 'You cannot add yourself to Close Friends', 'self')
    }
    const target = await this.db.selectFrom('actors')
      .select('id')
      .where('id', '=', friendActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!target) fail('NOT_FOUND', 'Account not found')
    const blocked = await this.db.selectFrom('blocks')
      .select('id')
      .where('deleted_at', 'is', null)
      .where(({eb, or, and}) =>
        or([
          and([eb('blocker_actor_id', '=', ownerActorId), eb('blocked_actor_id', '=', friendActorId)]),
          and([eb('blocker_actor_id', '=', friendActorId), eb('blocked_actor_id', '=', ownerActorId)]),
        ]),
      )
      .executeTakeFirst()
    if (blocked) fail('FORBIDDEN', 'You cannot add a blocked account to Close Friends', 'blocked')
    const followsOwner = await this.db.selectFrom('follows')
      .select('id')
      .where('follower_actor_id', '=', friendActorId)
      .where('followed_actor_id', '=', ownerActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!followsOwner) {
      fail('VALIDATION_FAILED', 'Only people who follow you can be added to Close Friends', 'not-follower')
    }
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`close-friends:${ownerActorId}`}))`.execute(trx)
      const count = await trx.selectFrom('greenfield_close_friends')
        .select(eb => eb.fn.countAll<number>().as('count'))
        .where('owner_actor_id', '=', ownerActorId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (Number(count?.count ?? 0) >= CLOSE_FRIENDS_MAX) {
        fail('CONFLICT', 'Close Friends limit reached', 'close-friends-limit')
      }
      await trx.insertInto('greenfield_close_friends')
        .values({owner_actor_id: ownerActorId, friend_actor_id: friendActorId, created_at: now, deleted_at: null})
        .onConflict(oc => oc.columns(['owner_actor_id', 'friend_actor_id']).doUpdateSet({deleted_at: null, created_at: now}))
        .execute()
    })
    const listed = await this.list(ownerActorId)
    const added = listed.items.find(item => item.actorId === friendActorId)
    if (!added) fail('NOT_FOUND', 'Account not found')
    return added
  }

  async remove(ownerActorId: string, friendActorId: string): Promise<{removed: boolean}> {
    const result = await this.db.updateTable('greenfield_close_friends')
      .set({deleted_at: new Date()})
      .where('owner_actor_id', '=', ownerActorId)
      .where('friend_actor_id', '=', friendActorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return {removed: Number(result.numUpdatedRows) > 0}
  }
}
