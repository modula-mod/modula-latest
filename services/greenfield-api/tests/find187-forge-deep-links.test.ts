import {describe, expect, it} from 'vitest'
import {
  FORGE_TEMPLATE_PIN,
  generateForgeContribution,
  navigationLinkItems,
  parseForgeDraftInput,
  validateFamilyMemberSelf,
} from '../src/forge/codegen.js'
import {deepLinkFor, isCanonicalForgeLinkRoute} from '../src/forge/codegen-shared.js'

/**
 * Find 187, server half only: Forge cross-links emit the form the native
 * RouteParser accepts, and draft routes are held to that grammar. No
 * Studio tester, no AASA or Universal Links, no @handle decision here.
 * The parser rules mirrored below are the native module case: parts
 * module/<id>[/<local...>], id and segments 1..160, never . or ..,
 * segments [A-Za-z0-9._~:-], no // and no encoded separators.
 */

const TARGET = 'digital.modula.crm'

const panelDraft = (route: string, target = TARGET): Record<string, unknown> => ({
  contributionType: 'panel',
  template: 'scratchpad',
  moduleId: 'com.example.modula-panel',
  version: '1.0.0',
  name: 'Quick Notes',
  description: 'Example Forge panel — a scratchpad that lives in the composer media panel.',
  permissions: [],
  surface: 'composer.media-panel',
  systemImage: 'note.text',
  frameHeightPt: 420,
  items: {fields: [{name: 'title', type: 'string', required: true}, {name: 'body', type: 'string'}]},
  links: [{target, route, label: 'Open pipeline', context: {recordId: '{record.id}'}}],
})

function expectUngeneratable(fn: () => unknown, label: string): void {
  try {
    fn()
  } catch (error) {
    expect((error as {forgeCode?: string}).forgeCode, label).toBe('FORGE_UNGENERATABLE')
    return
  }
  throw new Error(`expected FORGE_UNGENERATABLE for ${label}, but it was accepted`)
}

describe('find 187 Forge deep links', () => {
  it('emits the parser module form, never the contribution id as host', () => {
    expect(deepLinkFor(TARGET, `/module/${TARGET}`)).toBe('modula://module/digital.modula.crm')
    expect(deepLinkFor(TARGET, `/module/${TARGET}/deals`)).toBe('modula://module/digital.modula.crm/deals')
    expect(deepLinkFor('digital.modula.vault-notes', '/module/digital.modula.vault-notes/note'))
      .toBe('modula://module/digital.modula.vault-notes/note')
    expect(deepLinkFor(TARGET, `/module/${TARGET}/a-b_c.d~e:f/123`))
      .toBe('modula://module/digital.modula.crm/a-b_c.d~e:f/123')
    // The dead v7 forms are gone: no id host, no doubled /module/, no query.
    for (const uri of [deepLinkFor(TARGET, `/module/${TARGET}`), deepLinkFor(TARGET, `/module/${TARGET}/deals`)]) {
      expect(uri.startsWith(`modula://${TARGET}`)).toBe(false)
      expect(uri).not.toContain('/module/digital.modula.crm/module/')
      expect(uri).not.toContain('?')
    }
  })

  it('rejects every route the native parser would drop or misread', () => {
    const bad = [
      '/deals', // local suffix only; a draft route is the full canonical path
      '/module/digital.modula.other',
      '/module/digital.modula.crm2', // prefix trick
      `/module/${TARGET}/../settings`,
      `/module/${TARGET}/..`,
      `/module/${TARGET}/.`,
      `/module/${TARGET}//deals`,
      `/module/${TARGET}/`,
      `/module/${TARGET}/deals?q=x`,
      `/module/${TARGET}/deals?recordId=1`,
      `/module/${TARGET}/deals#top`,
      `/module/${TARGET}/{record.id}`,
      `/module/${TARGET}/%2e%2e/settings`,
      `/module/${TARGET}/a%2fb`,
      `/module/${TARGET}/a\\b`,
      `/module/${TARGET}/a b`,
      `/module/${TARGET}/@andrei`,
      `/module/${TARGET}/${'a'.repeat(161)}`,
      `/module/${TARGET}/${'a'.repeat(100)}/${'b'.repeat(100)}`, // over 200 in total
      '',
      'module/digital.modula.crm',
      'https://modula.digital/module/digital.modula.crm',
    ]
    for (const route of bad) {
      expect(isCanonicalForgeLinkRoute(TARGET, route), route).toBe(false)
      expectUngeneratable(() => deepLinkFor(TARGET, route), route)
      expectUngeneratable(() => parseForgeDraftInput(panelDraft(route)), `draft ${route}`)
    }
    // A target the parser would refuse as an id, even with a matching route.
    const longTarget = `digital.${'a'.repeat(160)}`
    expect(isCanonicalForgeLinkRoute(longTarget, `/module/${longTarget}`)).toBe(false)
    expectUngeneratable(() => parseForgeDraftInput(panelDraft(`/module/${longTarget}`, longTarget)), 'long target')
  })

  it('accepts the routes real drafts and templates already write', () => {
    for (const [target, route] of [
      ['digital.modula.crm', '/module/digital.modula.crm'],
      ['digital.modula.vault-notes', '/module/digital.modula.vault-notes/note'],
      ['digital.modula.crm', '/module/digital.modula.crm/no-such-route'],
    ] as const) {
      expect(isCanonicalForgeLinkRoute(target, route), route).toBe(true)
      expect(parseForgeDraftInput(panelDraft(route, target)).links?.[0]?.route).toBe(route)
    }
  })

  it('generated panel keeps context as metadata beside a query-free link', () => {
    const generated = generateForgeContribution(parseForgeDraftInput(panelDraft(`/module/${TARGET}/deals`)))
    const found = findLinks(generated.manifest)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({
      target: TARGET,
      route: `/module/${TARGET}/deals`,
      deepLink: 'modula://module/digital.modula.crm/deals',
      context: {recordId: '{record.id}'},
    })
    expect(generated.templatePin).toBe(FORGE_TEMPLATE_PIN)
    expect(FORGE_TEMPLATE_PIN.startsWith('v8:')).toBe(true)
  })

  it('navigation registry items (module, plugin, tool) carry the same link', () => {
    const input = parseForgeDraftInput(panelDraft(`/module/${TARGET}`))
    expect(navigationLinkItems(input)).toEqual([
      expect.objectContaining({
        route: `/module/${TARGET}`,
        deepLink: 'modula://module/digital.modula.crm',
        target: TARGET,
        context: {recordId: '{record.id}'},
      }),
    ])
  })

  it('extension and game manifests emit the same canonical link', () => {
    const link = {target: TARGET, route: `/module/${TARGET}`, label: 'Open in CRM', context: {recordId: '{record.id}'}}
    const extension = generateForgeContribution(parseForgeDraftInput({
      contributionType: 'extension', template: 'notes', moduleId: 'com.example.modula-extension',
      version: '1.0.0', name: 'Example Notes',
      description: 'Example Forge browser extension — capture notes from any page.',
      permissions: ['activeTab', 'storage'], matches: ['*'],
      popup: {blocks: [
        {kind: 'heading', label: 'Quick note', props: {text: 'Quick note'}},
        {kind: 'text', label: 'One note per tab, stored only on this device.', props: {text: 'One note per tab, stored only on this device.'}},
        {kind: 'button', label: 'Save note', props: {label: 'Save note'}},
      ]},
      links: [link],
    }))
    const game = generateForgeContribution(parseForgeDraftInput({
      contributionType: 'game', template: 'arcade', moduleId: 'com.example.modula-game',
      version: '1.0.0', name: 'Example Arcade',
      description: 'Example Forge game — a deterministic arcade game on the pinned Phaser engine.',
      permissions: [],
      game: {grid: {w: 20, h: 20}, speedRamp: {start: 170, step: 8, min: 70}, lives: 3, collectible: 'pellet', hazard: 'wall'},
      links: [link],
    }))
    for (const generated of [extension, game]) {
      const found = findLinks(generated.manifest)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({deepLink: 'modula://module/digital.modula.crm', context: {recordId: '{record.id}'}})
    }
  })

  it('family self check holds the same grammar for members built outside the parser', () => {
    const failures = validateFamilyMemberSelf({
      moduleId: 'com.example.modula-panel',
      contributionType: 'panel',
      links: [{target: TARGET, route: `/module/${TARGET}/../settings`, label: 'Sneaky'}],
    })
    expect(failures.join(' ')).toMatch(/canonical \/module\/digital\.modula\.crm path/)
    expect(validateFamilyMemberSelf({
      moduleId: 'com.example.modula-panel',
      contributionType: 'panel',
      links: [{target: TARGET, route: `/module/${TARGET}`, label: 'Fine'}],
    })).toEqual([])
  })
})

/** Every object in a manifest that carries a deepLink, wherever a type
 * nests its links. */
function findLinks(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.flatMap(findLinks)
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  return [
    ...(typeof record.deepLink === 'string' ? [record] : []),
    ...Object.values(record).flatMap(findLinks),
  ]
}
