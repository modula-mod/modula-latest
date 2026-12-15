import type {CursorPage, ExploreGridCellDto, PostContentDto, SocialPostDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {toCursorPage} from '../../transport/pagination.js'
import {ModerationRepository} from '../moderation/repository.js'
import {PostRepository} from '../posts/repository.js'
import {decodeRankedCursor, encodeRankedCursor, rankingV1Score} from '../posts/ranked-cursor.js'
import {AlgorithmControlsService, exploreMultiplierForText, type AlgorithmControlMap} from './algorithm-controls.js'
import {rankedSessionRef} from './feed-page.js'
import {QuietRulesService} from '../quiet/service.js'

/**
 * Explore grid (P10): the Explore-style ranked media grid.
 *
 * Candidates are public, non-deleted posts with a ready image or video
 * attachment (the same ready-media rule listReels uses for video), scored
 * by ranking-v1 against a frozen reference time and then adjusted by the
 * viewer's "Your Algorithm" topic controls (muted tags excluded, `more`
 * ×1.5, `less` ×0.25 — see algorithm-controls.ts). The adjustment happens
 * in SQL inside PostRepository.listExplore, so the ranked-v2 cursor
 * protocol stays exact across pages; the JS score here mirrors it for
 * cursor encoding only.
 *
 * A grid cell carries the post DTO the client already renders, plus a
 * media summary (first ready image/video block) so the grid can lay out
 * without hydrating the whole post.
 */

export type ExploreGridPage = CursorPage<ExploreGridCellDto> & {ranking: 'explore-v1'}

function cellMedia(post: SocialPostDto): ExploreGridCellDto['media'] {
  const block = post.content?.find(
    (item): item is PostContentDto & {type: 'image' | 'video'} =>
      (item.type === 'image' || item.type === 'video') && item.attachment.status === 'ready',
  )
  if (!block) return null
  const attachment = block.attachment
  const url = attachment.previewURL ?? attachment.originalURL ?? attachment.thumbnailURL
  const aspectRatio =
    attachment.width && attachment.height ? attachment.width / attachment.height : undefined
  return {
    id: attachment.id,
    kind: block.type,
    ...(url ? {url} : {}),
    ...(post.glowColour ? {colour: post.glowColour} : {}),
    ...(aspectRatio ? {aspectRatio} : {}),
    ...(block.caption ? {altText: block.caption} : {}),
  }
}

export class ExploreService {
  private readonly posts: PostRepository
  private readonly moderation: ModerationRepository
  private readonly controls: AlgorithmControlsService

  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.posts = new PostRepository(db, publicApiUrl)
    this.moderation = new ModerationRepository(db)
    this.controls = new AlgorithmControlsService(db)
  }

  async getExplore(
    viewerActorId: string | null,
    viewerAccountId: string | null,
    options: {limit: number; cursor: string | null},
  ): Promise<ExploreGridPage> {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 20), 1), 50)
    // Malformed cursors are VALIDATION_FAILED, as in the feed routes.
    decodeRankedCursor(options.cursor)
    const ref = rankedSessionRef(options.cursor)
    const [blocked, muted] = await Promise.all([
      this.moderation.blockedSet(viewerActorId),
      this.moderation.mutedSet(viewerActorId),
    ])
    const excluded = [...new Set([...blocked, ...muted])]
    const controlMap: AlgorithmControlMap = await this.controls.getControlMap(viewerAccountId)
    // Find 401: a resting topic is excluded from Explore exactly like a
    // muted one, in the same SQL, for its 24 hours only. The permanent
    // control row is untouched, so waking restores whatever it said.
    const rested = await new QuietRulesService(this.db).activeRestedTags(viewerAccountId)
    controlMap.muted = [...new Set([...controlMap.muted, ...rested])]
    const posts = await this.posts.listExplore(limit, options.cursor, excluded, viewerActorId, controlMap, ref)
    const cells: ExploreGridCellDto[] = posts.map(post => ({
      kind: 'post' as const,
      id: post.id,
      media: cellMedia(post),
      post,
    }))
    const page = toCursorPage(cells, limit, cell => {
      const score = rankingV1Score(cell.post, ref) * exploreMultiplierForText(cell.post.text, controlMap)
      return encodeRankedCursor({score, createdAt: cell.post.createdAt, id: cell.post.id, ref})
    })
    return {...page, ranking: 'explore-v1' as const}
  }
}
