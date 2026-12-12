import Fastify from 'fastify'
import {describe, expect, it} from 'vitest'
import {
  POLICY_VERSIONS,
  PRIVACY_DRAFT,
  diffPolicyVersions,
  validatePolicyRegistry,
  type PolicyDocumentVersion,
} from '@modula/greenfield-contracts'

import {registerLegalPolicyRoutes} from '../src/app/register-legal-policy-routes.js'

// Modula idea 24: public policy changelog. Pure registry + routes, no database.
const draft = POLICY_VERSIONS.find(entry => entry.documentId === 'privacy')!

function finalVersion(overrides: Partial<PolicyDocumentVersion>): PolicyDocumentVersion {
  return {
    ...draft,
    version: '2027-01-01',
    status: 'effective',
    updatedAt: '2026-12-01',
    announcedAt: '2026-12-01',
    effectiveAt: '2027-01-01',
    supersededAt: null,
    noticeDays: 30,
    changeSummary: 'First effective version.',
    document: {...PRIVACY_DRAFT, status: 'FINAL', lastUpdated: '2026-12-01'},
    ...overrides,
  }
}

describe('policy registry', () => {
  it('holds only the real drafts today, and is sound', () => {
    expect(validatePolicyRegistry(POLICY_VERSIONS)).toEqual([])
    expect(POLICY_VERSIONS.map(e => `${e.documentId}@${e.version}:${e.status}`).sort()).toEqual([
      'privacy@draft-2026-10-03:draft',
      'terms@draft-2026-10-03:draft',
    ])
    // Nothing is presented as in force.
    expect(POLICY_VERSIONS.every(e => e.effectiveAt === null && e.announcedAt === null)).toBe(true)
  })

  it('refuses a draft dressed up with an effective date', () => {
    const problems = validatePolicyRegistry([{...draft, effectiveAt: '2027-01-01'}])
    expect(problems.join(' ')).toContain('a draft cannot carry')
  })

  it('refuses an effective entry still holding draft text', () => {
    const problems = validatePolicyRegistry([finalVersion({document: PRIVACY_DRAFT})])
    expect(problems.join(' ')).toContain('cannot hold a draft document')
  })

  it('holds a version to the notice period it declares', () => {
    expect(validatePolicyRegistry([finalVersion({})])).toEqual([])
    const rushed = validatePolicyRegistry([finalVersion({effectiveAt: '2026-12-10'})])
    expect(rushed.join(' ')).toContain('does not honour the declared notice period')
  })

  it('refuses two effective versions, duplicate versions and impossible dates', () => {
    expect(validatePolicyRegistry([finalVersion({}), finalVersion({version: '2027-02-01'})]).join(' '))
      .toContain('marked effective at once')
    expect(validatePolicyRegistry([draft, draft]).join(' ')).toContain('duplicate version')
    expect(validatePolicyRegistry([{...draft, updatedAt: '2026-02-31'}]).join(' '))
      .toContain('not a real')
  })

  it('diffs sections as added, removed, changed and unchanged', () => {
    const to = finalVersion({
      document: {
        ...PRIVACY_DRAFT,
        status: 'FINAL',
        sections: [
          {heading: 'What we collect', paragraphs: ['Changed text.']},
          PRIVACY_DRAFT.sections[1]!,
          {heading: 'A new section', paragraphs: ['New.']},
        ],
      },
    })
    const diff = diffPolicyVersions(draft, to)
    expect(diff.find(d => d.heading === 'What we collect')?.change).toBe('changed')
    expect(diff.find(d => d.heading === PRIVACY_DRAFT.sections[1]!.heading)?.change).toBe('unchanged')
    expect(diff.find(d => d.heading === 'A new section')?.change).toBe('added')
    expect(diff.filter(d => d.change === 'removed').length).toBe(PRIVACY_DRAFT.sections.length - 2)
    const terms = POLICY_VERSIONS.find(e => e.documentId === 'terms')!
    expect(() => diffPolicyVersions(draft, terms)).toThrow('different policy documents')
  })
})

describe('public policy routes', () => {
  async function app() {
    const instance = Fastify()
    await registerLegalPolicyRoutes(instance, {feedConfig: {}})
    return instance
  }

  it('serves the changelog without auth, drafts labelled as drafts', async () => {
    const instance = await app()
    const response = await instance.inject({method: 'GET', url: '/v1/legal/policies'})
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.ok).toBe(true)
    expect(body.data.documents).toHaveLength(2)
    for (const document of body.data.documents) {
      expect(document.effectiveVersion).toBeNull()
      expect(document.versions[0].status).toBe('draft')
      expect(document.versions[0].contentSha256).toMatch(/^[0-9a-f]{64}$/)
    }
    await instance.close()
  })

  it('serves full text, a self-diff of unchanged sections, and real 404s', async () => {
    const instance = await app()
    const full = await instance.inject({method: 'GET', url: '/v1/legal/policies/privacy'})
    expect(full.statusCode).toBe(200)
    expect(full.json().data.versions[0].sections.length).toBe(PRIVACY_DRAFT.sections.length)
    expect(full.json().data.versions[0].summary).toContain('not yet in effect')

    const diff = await instance.inject({
      method: 'GET',
      url: '/v1/legal/policies/privacy/diff?from=draft-2026-10-03&to=draft-2026-10-03',
    })
    expect(diff.statusCode).toBe(200)
    expect(diff.json().data.sections.every((s: any) => s.change === 'unchanged')).toBe(true)

    expect((await instance.inject({method: 'GET', url: '/v1/legal/policies/nope'})).statusCode).toBe(404)
    expect((await instance.inject({
      method: 'GET', url: '/v1/legal/policies/privacy/diff?from=v1&to=draft-2026-10-03',
    })).statusCode).toBe(404)
    await instance.close()
  })
})
