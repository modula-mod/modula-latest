import type {SearchResultExplanation} from '@modula/api-contracts'
import type {GreenfieldSearchEntityType, ParsedSearchRequest, SearchDocumentRow} from './contracts.js'

export function entityRankingWeight(entityType: GreenfieldSearchEntityType): number {
  if (entityType === 'profile') return 9
  if (entityType === 'module') return 7
  if (entityType === 'module-release') return 5
  if (entityType === 'module-record') return 3
  return 3
}

export function matchedFieldsFor(row: SearchDocumentRow, normalizedQuery: string, tags: string[]): string[] {
  const fields = new Set<string>()
  const query = normalizedQuery.toLowerCase()
  if (contains(row.title, query)) fields.add('title')
  if (contains(row.summary, query)) fields.add('summary')
  if (contains(row.body, query)) fields.add('body')
  if (row.keywords.some(keyword => keyword.toLowerCase().includes(query))) fields.add('keywords')
  if (row.tags.some(tag => tag.toLowerCase().includes(query) || tags.includes(tag.toLowerCase()))) fields.add('tags')
  const handle = typeof row.metadata.handle === 'string' ? row.metadata.handle.toLowerCase() : ''
  if (row.entityType === 'profile' && handle && (handle === query.replace(/^@/, '') || handle.startsWith(query.replace(/^@/, '')))) {
    fields.add('handle')
  }
  return Array.from(fields)
}

export function excerptFor(row: SearchDocumentRow, normalizedQuery: string): string | undefined {
  const source = row.summary || row.body || row.title || ''
  if (!source) return undefined
  const lower = source.toLowerCase()
  const query = normalizedQuery.toLowerCase().replace(/^@/, '')
  const index = query ? lower.indexOf(query) : -1
  if (index < 0) return truncate(source, 180)
  const start = Math.max(0, index - 60)
  const end = Math.min(source.length, index + query.length + 90)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < source.length ? '...' : ''
  return `${prefix}${source.slice(start, end).trim()}${suffix}`
}

function contains(value: string | null | undefined, query: string): boolean {
  return Boolean(value && value.toLowerCase().includes(query))
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, max - 3).trim()}...`
}

/**
 * Find 987: why this result. Ranking factors are the nonzero SQL
 * components of the score itself (see SearchRepository.searchRows),
 * and only a relevance search carries them: recent and oldest are
 * ordered by updated_at, so naming score factors there would describe
 * a ranking that did not happen. Refinements are only searches the
 * parser already accepts, built from this request and this result.
 */
export function explanationFor(row: SearchDocumentRow, parsed: ParsedSearchRequest, matchedFields: string[]): SearchResultExplanation {
  const components = row.scoreComponents
  const factors: SearchResultExplanation['rankingFactors'] = parsed.sort !== 'relevance' ? [] : ([
    {kind: 'text-match', points: components.textMatch},
    {kind: 'exact-handle', points: components.exactHandle},
    {kind: 'handle-prefix', points: components.handlePrefix},
    {kind: 'exact-title', points: components.exactTitle},
    {kind: 'title-prefix', points: components.titlePrefix},
    {kind: 'requested-tags', points: components.requestedTags},
    {kind: 'result-type', points: components.resultType},
    {kind: 'recency', points: components.recency},
    {kind: 'publisher-trust', points: components.publisherTrust},
  ] as SearchResultExplanation['rankingFactors']).filter(factor => factor.points > 0)
  const rowTags = new Set(row.tags.map(tag => tag.toLowerCase()))
  const refinements: SearchResultExplanation['refinements'] = []
  if (!parsed.exactPhrase && parsed.query.includes(' ') && parsed.query.length <= 200) refinements.push({kind: 'exact-phrase', exactPhrase: parsed.query})
  if (parsed.entityTypes.length > 1) refinements.push({kind: 'only-type', entityTypes: [row.entityType]})
  if (parsed.sort !== 'recent') refinements.push({kind: 'sort-recent', sort: 'recent'})
  return {
    sort: parsed.sort,
    ordering: parsed.sort === 'relevance' ? 'score-then-updated' : parsed.sort === 'recent' ? 'updated-desc' : 'updated-asc',
    ...(parsed.sort === 'relevance' ? {score: row.score} : {}),
    rankingFactors: factors,
    matchedFields,
    matchedTags: parsed.tags.filter(tag => rowTags.has(tag)),
    refinements,
  }
}
