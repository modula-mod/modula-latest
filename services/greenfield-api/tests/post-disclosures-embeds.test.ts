import {describe, expect, it} from 'vitest'
import {
  articleBlocksToPlainText,
  articleEmbedPostIds,
  normalizeArticleInput,
  renderArticleHtml,
} from '../src/domains/posts/article-content.js'
import {disclosuresFromRow, normalizeDisclosures} from '../src/domains/posts/disclosures.js'

// Finds 414/417, pure rules. Database behaviour (persistence, quote and
// per-viewer embed resolution) is exercised through the ordinary post
// read path; these suites pin the shapes that path depends on.
describe('find 417 post disclosures', () => {
  it('treats an omitted declaration as both false, never as unknown', () => {
    expect(normalizeDisclosures(undefined)).toEqual({aiMade: false, paidPartnership: false})
  })

  it('keeps the two declarations separate', () => {
    expect(normalizeDisclosures({aiMade: true, paidPartnership: false}))
      .toEqual({aiMade: true, paidPartnership: false})
    expect(normalizeDisclosures({aiMade: false, paidPartnership: true}))
      .toEqual({aiMade: false, paidPartnership: true})
  })

  it('refuses a partial declaration instead of guessing the other toggle', () => {
    expect(() => normalizeDisclosures({aiMade: true})).toThrow(/both be booleans/)
    expect(() => normalizeDisclosures({paidPartnership: true})).toThrow(/both be booleans/)
    expect(() => normalizeDisclosures({aiMade: 'yes', paidPartnership: false})).toThrow(/both be booleans/)
    expect(() => normalizeDisclosures(null)).toThrow(/must be an object/)
    expect(() => normalizeDisclosures({aiMade: true, paidPartnership: false, verified: true}))
      .toThrow(/Unknown disclosure field/)
  })

  it('maps stored columns back without inventing a declaration', () => {
    expect(disclosuresFromRow({disclosure_ai_made: false, disclosure_paid_partnership: true}))
      .toEqual({aiMade: false, paidPartnership: true})
  })
})

describe('find 414 article post embeds', () => {
  const body = [
    {type: 'paragraph', spans: [{text: 'Before.'}]},
    {type: 'postEmbed', postId: 'post-1'},
    {type: 'postEmbed', postId: 'post-1'},
    {type: 'postEmbed', postId: 'post-2'},
  ]

  it('stores only the post id and keeps embed words out of article text', () => {
    const normalized = normalizeArticleInput({title: 'T', body})!
    expect(normalized.body[1]).toEqual({type: 'postEmbed', postId: 'post-1'})
    expect(normalized.bodyText).toBe('Before.')
    expect(articleBlocksToPlainText(normalized.body)).toBe('Before.')
    expect(articleEmbedPostIds(normalized.body)).toEqual(['post-1', 'post-2'])
  })

  it('drops copied content a client tries to plant in an embed block', () => {
    const normalized = normalizeArticleInput({
      title: 'T',
      body: [
        {type: 'paragraph', spans: [{text: 'x'}]},
        {type: 'postEmbed', postId: 'post-1', text: 'copied private words', author: 'someone'},
      ],
    })!
    expect(normalized.body[1]).toEqual({type: 'postEmbed', postId: 'post-1'})
    expect(normalized.bodyText).not.toContain('copied')
  })

  it('refuses malformed ids and more than ten embeds', () => {
    for (const postId of ['', '  ', 'has space', 'x'.repeat(65), 42]) {
      expect(() => normalizeArticleInput({
        title: 'T', body: [{type: 'paragraph', spans: [{text: 'x'}]}, {type: 'postEmbed', postId}],
      })).toThrow(/postId/)
    }
    expect(() => normalizeArticleInput({
      title: 'T',
      body: [
        {type: 'paragraph', spans: [{text: 'x'}]},
        ...Array.from({length: 11}, (_, i) => ({type: 'postEmbed', postId: `post-${i}`})),
      ],
    })).toThrow(/at most 10 embedded posts/)
  })

  it('renders one neutral tombstone when an embed is unresolved or unavailable', () => {
    const blocks = normalizeArticleInput({title: 'T', body})!.body
    expect(renderArticleHtml(blocks)).toContain('Embedded post unavailable.')
    const html = renderArticleHtml(blocks, undefined, postId => ({postId, state: 'unavailable'}))
    expect(html).toContain('data-modula-embed="unavailable"')
    // The tombstone must not say why: no deleted/private/blocked oracle.
    expect(html).not.toMatch(/deleted|private|blocked|followers/i)
  })

  it('renders an available embed escaped, with its disclosures in words', () => {
    const blocks = normalizeArticleInput({
      title: 'T',
      body: [{type: 'paragraph', spans: [{text: 'x'}]}, {type: 'postEmbed', postId: 'post-1'}],
    })!.body
    const html = renderArticleHtml(blocks, undefined, postId => ({
      postId,
      state: 'available',
      post: {
        id: postId,
        text: '<script>alert(1)</script> sponsored words',
        disclosures: {aiMade: true, paidPartnership: true},
      } as never,
    }))
    expect(html).toContain('Made with AI. Paid partnership.')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })
})
