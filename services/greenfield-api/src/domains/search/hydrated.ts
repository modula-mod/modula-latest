import type {ModulaProfileDto, SocialPostDto} from '@modula/api-contracts'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {PostRepository} from '../posts/repository.js'
import {ProfileRepository} from '../profiles/repository.js'
import type {SearchActorContext} from './contracts.js'
import {GreenfieldSearchService} from './service.js'

/**
 * Hydrated search (web server ask, ROUTE-PARITY section 8: "hydrated
 * search"). GET /v1/search returns index documents, so a client that
 * wants to render a post or an identity has to fan out one read per
 * result and budget the rate limits itself. This runs the exact same
 * search - same parser, filters, cursor, live block/audience/deletion
 * predicates, per-row policy check, metric and recent-search behaviour,
 * ephemeral included - and then hydrates the page server-side.
 *
 * Hydration is a re-authorisation, never a widening:
 * - a post is read back through PostRepository.getById, the post-detail
 *   path, which re-checks deletion and the post.read policy for this
 *   viewer. A post that path refuses is dropped from the page whole,
 *   index fields included, rather than served as a bare excerpt.
 * - an identity is read through ProfileRepository.getByActorIds, which
 *   applies blocks and profile visibility for this viewer, and is only
 *   attached when the live profile id is the indexed entity id. A
 *   refused or mismatched identity is likewise dropped whole.
 * - every other entity type (module, module-release, note,
 *   vault-folder, module-record) is returned exactly as the index
 *   search authorised it, with hydrated: null. Nothing extra is read
 *   for them, so no private record body can appear here that
 *   GET /v1/search would not already have shown.
 *
 * Totals and nextCursor are the index search's, unchanged: they share
 * the page query's live predicates, and inventing adjusted numbers for
 * a page that dropped a stale row would make the cursor lie. A page can
 * therefore be shorter than limit when a row went stale between the
 * index query and hydration; clients page on nextCursor, as they
 * already must for the per-row policy backstop in the index search.
 *
 * The page is capped at 50 however large a limit is asked for - a
 * repeated limit parameter and a configured search default above 50
 * included: post hydration is the post-detail read per post (bounded
 * concurrency below), and 50 is the feed page cap every other surface
 * uses.
 */

export const HYDRATED_SEARCH_MAX_LIMIT = 50
const POST_HYDRATION_CONCURRENCY = 8

export type HydratedSearchEntity =
  | {kind: 'post'; post: SocialPostDto}
  | {kind: 'profile'; profile: ModulaProfileDto}
  | null

type IndexPage = Awaited<ReturnType<GreenfieldSearchService['search']>>
export type HydratedSearchResult = IndexPage['results'][number] & {hydrated: HydratedSearchEntity}
export type HydratedSearchPage = Omit<IndexPage, 'results'> & {results: HydratedSearchResult[]}

/**
 * Clamp a readable limit to the hydration cap; leave anything else for
 * the search parser to refuse. The unwrap mirrors the parser's
 * normalizeLimit exactly - a repeated limit parameter arrives as an
 * array and the parser reads its first element, so that is the element
 * clamped here (Number of the whole array is NaN and would wave
 * limit=100&limit=1 through at 100). An omitted limit gets the
 * configured search default injected, capped: the config only
 * promises default <= max, so a default of 100 must not hydrate 100.
 */
export function hydratedSearchQuery(raw: Record<string, unknown>, configuredDefaultLimit: number): Record<string, unknown> {
  const value = Array.isArray(raw.limit) ? raw.limit[0] : raw.limit
  if (value === undefined) return {...raw, limit: Math.min(configuredDefaultLimit, HYDRATED_SEARCH_MAX_LIMIT)}
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit <= HYDRATED_SEARCH_MAX_LIMIT) return raw
  return {...raw, limit: HYDRATED_SEARCH_MAX_LIMIT}
}

async function mapBounded<T, R>(items: T[], concurrency: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      out[index] = await run(items[index]!)
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, items.length)}, worker))
  return out
}

export class HydratedSearchService {
  private readonly searchService: GreenfieldSearchService
  private readonly posts: PostRepository
  private readonly profiles: ProfileRepository
  private readonly searchDefaultLimit: number

  constructor(db: ModulaDb, config: AppConfig) {
    this.searchService = new GreenfieldSearchService(db, config)
    this.searchDefaultLimit = config.searchDefaultLimit
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.profiles = new ProfileRepository(db)
  }

  async search(raw: Record<string, unknown>, actor: SearchActorContext): Promise<HydratedSearchPage> {
    const page = await this.searchService.search(hydratedSearchQuery(raw, this.searchDefaultLimit), actor)
    const postResults = page.results.filter(result => result.entityType === 'post')
    const profileActorIds = page.results
      .filter(result => result.entityType === 'profile' && result.ownerId)
      .map(result => result.ownerId!)
    const [hydratedPosts, hydratedProfiles] = await Promise.all([
      mapBounded(postResults, POST_HYDRATION_CONCURRENCY, result => this.posts.getById(result.entityId, actor.actorId)),
      this.profiles.getByActorIds(profileActorIds, actor.actorId),
    ])
    const postById = new Map(postResults.map((result, index) => [result.entityId, hydratedPosts[index] ?? null]))

    const results: HydratedSearchResult[] = []
    for (const result of page.results) {
      if (result.entityType === 'post') {
        const post = postById.get(result.entityId)
        // Refused by the live post-detail read: drop the row whole.
        if (!post || post.id !== result.entityId) continue
        results.push({...result, hydrated: {kind: 'post', post}})
      } else if (result.entityType === 'profile') {
        const profile = result.ownerId ? hydratedProfiles.get(result.ownerId) : undefined
        if (!profile || profile.id !== result.entityId) continue
        results.push({...result, hydrated: {kind: 'profile', profile}})
      } else {
        results.push({...result, hydrated: null})
      }
    }
    return {...page, results}
  }
}
