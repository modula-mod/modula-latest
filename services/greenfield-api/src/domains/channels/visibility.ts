import type {ModulaDb} from '../../database/client.js'

/**
 * The broadcast-channel read boundary, shared by BroadcastChannelService
 * and any other surface that lists a channel's title/description (the
 * page-owned communities section).
 *
 * Channels have no visibility column: reads are public by design. The one
 * exclusion the canonical channel reads apply is blocks and mutes — an
 * owner the viewer blocked or muted, or who blocked the viewer, makes the
 * channel read as missing (mirrored from PostRepository). A second surface
 * listing the same rows without this set would hand back exactly what the
 * channel reads withheld, so the set is built in one place.
 *
 * Leaf module on purpose, so company-pages can use it without importing
 * the whole channel service.
 */
export async function channelExcludedActorIds(db: ModulaDb, viewerActorId: string): Promise<Set<string>> {
  const [blocks, mutes] = await Promise.all([
    db.selectFrom('blocks').select(['blocker_actor_id', 'blocked_actor_id']).where('deleted_at', 'is', null).where(({eb, or}) => or([eb('blocker_actor_id', '=', viewerActorId), eb('blocked_actor_id', '=', viewerActorId)])).execute(),
    db.selectFrom('mutes').select(['muter_actor_id', 'muted_actor_id']).where('deleted_at', 'is', null).where('muter_actor_id', '=', viewerActorId).execute(),
  ])
  return new Set([...blocks.map(row => row.blocker_actor_id === viewerActorId ? row.blocked_actor_id : row.blocker_actor_id), ...mutes.map(row => row.muted_actor_id)])
}
