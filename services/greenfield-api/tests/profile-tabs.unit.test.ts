import {describe, expect, it} from 'vitest'
import {
  resolveForkTargets,
  validateProfileTabsSection,
  type ForkTargetResolver,
} from '../src/domains/profile-tabs/package-section.js'

const validSection = [
  {kind: 'builtin', builtinKey: 'posts', title: 'Posts', hidden: false, target: {}},
  {kind: 'builtin', builtinKey: 'saved', title: 'Saved', hidden: true, target: {}},
  {kind: 'collection', title: 'Research', icon: 'folder', target: {collectionId: 'src-collection', collectionName: 'Research'}},
  {kind: 'feed', title: 'Tech', target: {feedId: 'src-feed', feedTitle: 'Tech'}},
  {kind: 'module', title: 'Vault', target: {moduleId: 'digital.modula.vault-notes'}},
  {kind: 'link', title: 'Site', target: {url: 'https://example.com'}},
]

describe('validateProfileTabsSection', () => {
  it('accepts and normalises a maximal valid section', () => {
    const entries = validateProfileTabsSection(validSection)
    expect(entries).toHaveLength(6)
    expect(entries[0]).toMatchObject({kind: 'builtin', builtinKey: 'posts', hidden: false, target: {}})
    expect(entries[1]).toMatchObject({builtinKey: 'saved', hidden: true})
    expect(entries[2]).toMatchObject({kind: 'collection', icon: 'folder', target: {collectionName: 'Research'}})
    expect(entries[5]).toMatchObject({kind: 'link', target: {url: 'https://example.com'}})
  })

  it('rejects more than 25 entries', () => {
    const many = Array.from({length: 26}, (_, i) => ({kind: 'link', title: `L${i}`, target: {url: 'https://example.com'}}))
    expect(() => validateProfileTabsSection(many)).toThrow(/at most 25/)
  })

  it('rejects non-http link URLs and bad shapes per kind', () => {
    expect(() => validateProfileTabsSection([{kind: 'link', title: 'X', target: {url: 'ftp://example.com'}}])).toThrow(/http/)
    expect(() => validateProfileTabsSection([{kind: 'link', title: 'X', target: {url: 'javascript:alert(1)'}}])).toThrow(/http/)
    expect(() => validateProfileTabsSection([{kind: 'collection', title: 'X', target: {}}])).toThrow(/collectionName/)
    expect(() => validateProfileTabsSection([{kind: 'feed', title: 'X', target: {}}])).toThrow(/feedTitle/)
    expect(() => validateProfileTabsSection([{kind: 'module', title: 'X', target: {}}])).toThrow(/moduleId/)
    expect(() => validateProfileTabsSection([{kind: 'builtin', builtinKey: 'nope', title: 'X'}])).toThrow(/builtinKey/)
    expect(() => validateProfileTabsSection([{kind: 'widget', title: 'X', target: {}}])).toThrow(/kind/)
  })

  it('rejects unknown keys, duplicate builtins and builtinKey on custom tabs', () => {
    expect(() => validateProfileTabsSection([{kind: 'link', title: 'X', target: {url: 'https://e.com'}, sneaky: 1}])).toThrow(/Unknown field/)
    expect(() => validateProfileTabsSection([
      {kind: 'builtin', builtinKey: 'posts', title: 'A'},
      {kind: 'builtin', builtinKey: 'posts', title: 'B'},
    ])).toThrow(/Duplicate builtin/)
    expect(() => validateProfileTabsSection([
      {kind: 'link', builtinKey: 'posts', title: 'X', target: {url: 'https://e.com'}},
    ])).toThrow(/only allowed for builtin/)
    expect(() => validateProfileTabsSection('nope')).toThrow(/must be an array/)
  })
})

describe('resolveForkTargets', () => {
  const resolver: ForkTargetResolver = {
    collectionByName: async name => (name === 'Research' ? {id: 'forker-collection', name: 'Research'} : null),
    feedByTitle: async title => (title === 'Tech' ? {id: 'forker-feed', title: 'Tech'} : null),
    moduleInstalledWithProfileTab: async moduleId => moduleId === 'digital.modula.vault-notes',
  }

  it('re-points resolvable targets at the forker and carries links/builtins verbatim', async () => {
    const resolved = await resolveForkTargets(validateProfileTabsSection(validSection), resolver)
    expect(resolved[2]!.target).toEqual({collectionId: 'forker-collection', collectionName: 'Research'})
    expect(resolved[3]!.target).toEqual({feedId: 'forker-feed', feedTitle: 'Tech'})
    expect(resolved[4]!.target).toEqual({moduleId: 'digital.modula.vault-notes'})
    expect(resolved[5]!.target).toEqual({url: 'https://example.com'})
    expect(resolved[0]).toMatchObject({kind: 'builtin', builtinKey: 'posts'})
    for (const tab of resolved) {
      expect(JSON.stringify(tab.target)).not.toContain('src-collection')
      expect(JSON.stringify(tab.target)).not.toContain('src-feed')
    }
  })

  it('lands unresolvable targets hidden + unresolved, with the source id removed', async () => {
    const section = validateProfileTabsSection([
      {kind: 'collection', title: 'Gone', target: {collectionId: 'src-collection', collectionName: 'Missing'}},
      {kind: 'feed', title: 'Gone feed', target: {feedId: 'src-feed', feedTitle: 'Missing feed'}},
      {kind: 'module', title: 'Not installed', target: {moduleId: 'digital.modula.other'}},
    ])
    const resolved = await resolveForkTargets(section, resolver)
    expect(resolved[0]).toMatchObject({hidden: true, target: {collectionName: 'Missing', unresolved: true}})
    expect(resolved[0]!.target).not.toHaveProperty('collectionId')
    expect(resolved[1]).toMatchObject({hidden: true, target: {feedTitle: 'Missing feed', unresolved: true}})
    expect(resolved[1]!.target).not.toHaveProperty('feedId')
    expect(resolved[2]).toMatchObject({hidden: true, target: {moduleId: 'digital.modula.other', unresolved: true}})
  })
})
