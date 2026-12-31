/**
 * Forge generator overhaul (v8) — module surfaces and the panel fixes.
 *
 * Pure, no DB. Surfaces: a module draft declares profile tabs, widgets,
 * board surfaces and composer panels, they survive into the Standard
 * 2.1.0 manifest under derived ids, the live manifest validator (inside
 * validateGeneratedContribution) accepts them, a draft with no surfaces
 * is byte-identical to one that never heard of them, and every refusal is
 * a sentence a person can act on. Panels: the calculator never evaluates
 * text as code, the converter covers every unit the parser allows, a
 * stopwatch counts up, scratchpad fields are saved, and accessibility is
 * in the generated source rather than promised in a comment.
 */
import {createContext, runInContext} from 'node:vm'
import {describe, expect, it} from 'vitest'
import {
  FORGE_TEMPLATE_PIN,
  generateForgeContribution,
  parseForgeDraftInput,
  validateGeneratedContribution,
} from '../src/forge/codegen.js'
import {FORGE_CONVERTER_UNITS} from '../src/forge/codegen-shared.js'
import {FORGE_CONVERTER_BASE_FACTORS} from '../src/forge/codegen-panel.js'

function roundTrip(draft: Record<string, unknown>) {
  const input = parseForgeDraftInput(draft)
  const generated = generateForgeContribution(input)
  const result = validateGeneratedContribution(input, generated)
  expect(result.passed, JSON.stringify(result.checks.filter(c => !c.passed))).toBe(true)
  expect(generateForgeContribution(input).packageSha256).toBe(generated.packageSha256)
  return {input, generated}
}

function refusal(draft: Record<string, unknown>): string {
  try {
    parseForgeDraftInput(draft)
  } catch (error) {
    expect((error as {forgeCode?: string}).forgeCode).toBe('FORGE_UNGENERATABLE')
    return (error as Error).message
  }
  throw new Error('expected the draft to be refused')
}

const moduleDraft = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  contributionType: 'module',
  template: 'records',
  moduleId: 'digital.modula.test-surfaces',
  version: '1.0.0',
  name: 'Surfaces',
  description: 'A module that shows up where people are.',
  permissions: [
    {permission: 'records:module.digital.modula.test-surfaces.notes:read', reason: 'Read your notes'},
    {permission: 'composer.insertText', reason: 'Insert the snippet you pick into your message'},
  ],
  collections: [{id: 'notes', title: 'Notes', fields: [{name: 'body', type: 'string'}]}],
  ...extra,
})

const SURFACES = {
  profileTabs: [{tabId: 'notes', title: 'Notes', description: 'Notes on your identity', platforms: ['ios', 'web'], ownerOnly: false, disabledByDefault: true}],
  widgets: [{widgetId: 'latest', title: 'Latest note', surface: 'board'}],
  boardSurfaces: [{boardId: 'summary', title: 'Notes summary', surface: 'summary', enabledByDefault: true}],
  composerPanels: [{
    panelId: 'snippets', title: 'Snippets', surface: 'chat', systemImage: 'text.bubble',
    capabilities: ['composer.insertText'],
    items: [{id: 'thanks', title: 'Thanks', kind: 'text', text: 'Thank you — that helps.'}],
  }],
}

describe('v8 module surfaces', () => {
  it('declares tabs, widgets, board surfaces and composer panels into the live manifest', () => {
    const {generated} = roundTrip(moduleDraft(SURFACES))
    const contributions = generated.manifest.contributions as Record<string, Array<Record<string, unknown>>>
    expect(contributions.profileTabs).toEqual([{
      id: 'digital.modula.test-surfaces.profile-tab.notes', title: 'Notes',
      description: 'Notes on your identity', platforms: ['ios', 'web'],
      enabledByDefault: false, ownerOnly: false, disabledByDefault: true,
    }])
    expect(contributions.widgets?.[0]).toMatchObject({id: 'digital.modula.test-surfaces.widget.latest', widgetId: 'latest', surface: 'board'})
    expect(contributions.boardSurfaces?.[0]).toMatchObject({id: 'digital.modula.test-surfaces.board.summary', surface: 'summary'})
    expect(contributions.composerPanels?.[0]).toMatchObject({
      id: 'digital.modula.test-surfaces.composer-panel.snippets', surface: 'chat',
      capabilities: ['composer.insertText'],
    })
    expect(generated.templatePin).toBe(FORGE_TEMPLATE_PIN)
    expect(FORGE_TEMPLATE_PIN.startsWith('v8:')).toBe(true)
  })

  it('a draft with no surfaces emits none, and empty lists change nothing', () => {
    const plain = roundTrip(moduleDraft()).generated
    const contributions = plain.manifest.contributions as Record<string, unknown>
    for (const name of ['profileTabs', 'widgets', 'boardSurfaces', 'composerPanels']) {
      expect(contributions[name]).toBeUndefined()
    }
    const empty = roundTrip(moduleDraft({profileTabs: [], widgets: [], boardSurfaces: [], composerPanels: []})).generated
    expect(empty.packageSha256).toBe(plain.packageSha256)
  })

  it('a stored draft re-parses to the same package', () => {
    const {input, generated} = roundTrip(moduleDraft(SURFACES))
    const reparsed = parseForgeDraftInput(JSON.parse(JSON.stringify(input)))
    expect(generateForgeContribution(reparsed).packageSha256).toBe(generated.packageSha256)
  })

  it('a tab declared off is served off: enabledByDefault is the negation, contradictions refused', () => {
    // The contributions list reads enabledByDefault (defaulting true) for
    // a tab with no stored preference, so the manifest must carry it,
    // reconciled with disabledByDefault — in both directions.
    const {generated} = roundTrip(moduleDraft({profileTabs: [
      {tabId: 'off', title: 'Off', ownerOnly: false, disabledByDefault: true},
      {tabId: 'on', title: 'On', ownerOnly: true, disabledByDefault: false},
      {tabId: 'spelt-out', title: 'Spelt out', ownerOnly: false, disabledByDefault: true, enabledByDefault: false},
    ]}))
    const tabs = (generated.manifest.contributions as Record<string, Array<Record<string, unknown>>>).profileTabs!
    expect(tabs.map(tab => [tab.disabledByDefault, tab.enabledByDefault]))
      .toEqual([[true, false], [false, true], [true, false]])
    for (const both of [true, false]) {
      expect(refusal(moduleDraft({profileTabs: [
        {tabId: 'a', title: 'A', ownerOnly: false, disabledByDefault: both, enabledByDefault: both},
      ]}))).toContain('a tab starts on or off, not both')
    }
  })

  it('refuses in words a person can act on', () => {
    expect(refusal(moduleDraft({profileTabs: [{tabId: 'a', title: 'A', disabledByDefault: false}]})))
      .toContain('whether visitors may see this tab')
    expect(refusal(moduleDraft({widgets: [{widgetId: 'a', title: 'A', surface: 'moon'}]})))
      .toContain('profile, board or module')
    expect(refusal(moduleDraft({widgets: [{widgetId: 'a', title: 'A', surface: 'board', platforms: ['server']}]})))
      .toContain('server is not one')
    expect(refusal(moduleDraft({widgets: [
      {widgetId: 'a', title: 'A', surface: 'board'}, {widgetId: 'a', title: 'B', surface: 'board'},
    ]}))).toContain('turn them on and off separately')
    expect(refusal(moduleDraft({profileTabs: Array.from({length: 9}, (_, i) => (
      {tabId: `t${i}`, title: 'T', ownerOnly: true, disabledByDefault: false}))})))
      .toContain('at most 8')
    expect(refusal(moduleDraft({widgets: [{widgetId: 'a', title: 'A', surface: 'board', colour: 'red'}]})))
      .toContain('Allowed fields are')
  })

  it('a composer panel must declare the permission it uses, and items must match it', () => {
    const noPermission = moduleDraft({
      permissions: [{permission: 'records:module.digital.modula.test-surfaces.notes:read', reason: 'Read your notes'}],
      composerPanels: SURFACES.composerPanels,
    })
    expect(refusal(noPermission)).toContain('writes into the person')
    expect(refusal(moduleDraft({composerPanels: [{
      panelId: 'p', title: 'P', surface: 'chat', capabilities: ['composer.insertText'],
      items: [{id: 'i', title: 'I', kind: 'media', imageURL: 'https://modula.digital/i.png'}],
    }]}))).toContain('does not declare composer.insertMedia')
    expect(refusal(moduleDraft({composerPanels: [{
      panelId: 'p', title: 'P', surface: 'chat', capabilities: ['composer.insertText'],
      items: [{id: 'i', title: 'I', kind: 'text', text: 'hi', imageURL: 'https://modula.digital/i.png'}],
    }]}))).toContain('carries no imageURL')
    expect(refusal(moduleDraft({composerPanels: [{
      panelId: 'p', title: 'P', surface: 'chat', capabilities: ['records.write'],
    }]}))).toContain('may only hand the host a pick')
  })

  it('surfaces are module-only', () => {
    expect(refusal({
      contributionType: 'panel', template: 'utility', moduleId: 'digital.modula.panel.x',
      version: '1.0.0', name: 'X', description: 'X panel.', permissions: [],
      surface: 'composer.media-panel',
      utility: {kind: 'timer', spec: {presetsMinutes: [5], stopwatch: false}},
      widgets: [{widgetId: 'a', title: 'A', surface: 'board'}],
    })).toContain('Unknown draft field for panel: widgets')
  })
})

const panelDraft = (extra: Record<string, unknown>): Record<string, unknown> => ({
  contributionType: 'panel',
  template: 'utility',
  moduleId: 'digital.modula.panel.overhaul',
  version: '1.0.0',
  name: 'Overhaul',
  description: 'A utility panel.',
  permissions: [],
  surface: 'composer.media-panel',
  ...extra,
})
const sourceOf = (draft: Record<string, unknown>): string =>
  roundTrip(draft).generated.files.find(file => file.path === 'src/index.ts')!.bytes.toString('utf8')

/** Run the formatter exactly as generated (types stripped from its one
 * signature), so the extremes below prove the shipped source, not a twin. */
function showNumberOf(source: string): (value: number, digits?: number) => string {
  const start = source.indexOf('function showNumber(')
  expect(start).toBeGreaterThanOrEqual(0)
  const end = source.indexOf('\n}\n', start)
  const js = source.slice(start, end + 2)
    .replace('function showNumber(value: number, digits = 10): string', 'function showNumber(value, digits = 10)')
  return runInContext(`${js}\nshowNumber`, createContext({})) as (value: number, digits?: number) => string
}

describe('v8 panel fixes', () => {
  it('the calculator parses, never evaluates text as code, and honours its operations', () => {
    const source = sourceOf(panelDraft({
      utility: {kind: 'calculator', spec: {operations: ['add', 'subtract', 'multiply', 'divide', 'percent', 'sqrt', 'power', 'memory']}},
    }))
    expect(source).toContain('function evaluateCalculator')
    expect(source).not.toMatch(/\bFunction\s*\(|\beval\s*\(/)
    expect(source).toContain('Remember answer')
    expect(source).toContain('Dividing by zero has no answer')
    expect(source).toContain("toLocaleString('en-GB'")
  })

  it('every unit the parser allows has a factor, and temperature uses the real keys', () => {
    for (const [category, units] of Object.entries(FORGE_CONVERTER_UNITS)) {
      if (category === 'temperature') continue
      for (const unit of units) expect(FORGE_CONVERTER_BASE_FACTORS[category]?.[unit], `${category}.${unit}`).toBeGreaterThan(0)
    }
    const factors = FORGE_CONVERTER_BASE_FACTORS
    expect(1 * factors.length!.mi! / factors.length!.km!).toBeCloseTo(1.609344, 9)
    expect(1 * factors.volume!.pt! / factors.volume!.ml!).toBeCloseTo(568.26125, 6)
    expect(1 * factors.data!.gb! / factors.data!.mb!).toBe(1000)
    const source = sourceOf(panelDraft({utility: {kind: 'converter', spec: {units: [
      {category: 'temperature', from: 'celsius', to: 'fahrenheit'},
      {category: 'temperature', from: 'kelvin', to: 'celsius'},
      {category: 'length', from: 'mi', to: 'km'},
      {category: 'volume', from: 'pt', to: 'ml'},
      {category: 'data', from: 'gb', to: 'mb'},
      {category: 'time', from: 'day', to: 'min'},
      {category: 'mass', from: 'lb', to: 'kg'},
    ]}}}))
    expect(source).toContain('273.15')
    expect(source).not.toContain('unsupported conversion')
  })

  it('extreme conversions keep their significant digits — never a real answer shown as 0', () => {
    const source = sourceOf(panelDraft({utility: {kind: 'converter', spec: {units: [
      {category: 'data', from: 'b', to: 'tb'},
      {category: 'mass', from: 'mg', to: 't'},
      {category: 'time', from: 'ms', to: 'day'},
      {category: 'data', from: 'tb', to: 'b'},
    ]}}}))
    const show = showNumberOf(source)
    const convert = (category: string, from: string, to: string): number =>
      FORGE_CONVERTER_BASE_FACTORS[category]![from]! / FORGE_CONVERTER_BASE_FACTORS[category]![to]!
    expect(show(convert('data', 'b', 'tb'))).toBe('1e-12')
    expect(show(convert('mass', 'mg', 't'))).toBe('1e-9')
    expect(show(convert('time', 'ms', 'day'))).toBe('1.157407407e-8')
    expect(show(convert('data', 'tb', 'b'))).toBe('1,000,000,000,000')
    expect(show(-1e-12)).toBe('-1e-12')
    expect(show(1.5e15)).toBe('1.5e+15')
    expect(show(0.000123456789)).toBe('0.000123456789')
    expect(show(1234.5)).toBe('1,234.5')
    expect(show(2.5)).toBe('2.5')
    expect(show(0)).toBe('0')
    expect(show(Number.POSITIVE_INFINITY)).toBe('too large to show')
    expect(source).not.toContain('maximumFractionDigits')
  })

  it('the calculator shows small answers with significant digits too', () => {
    const source = sourceOf(panelDraft({
      utility: {kind: 'calculator', spec: {operations: ['divide', 'power']}},
    }))
    expect(source).toContain('showNumber(evaluateCalculator(expression, OPERATIONS), 12)')
    const show = showNumberOf(source)
    expect(show(1e-12, 12)).toBe('1e-12')
    expect(show(1 / 3, 12)).toBe('0.333333333333')
    expect(show(-2.5e-13, 12)).toBe('-2.5e-13')
    expect(show(4, 12)).toBe('4')
    expect(source).not.toContain('maximumFractionDigits')
  })

  it('a stopwatch counts up with laps; a countdown keeps its presets', () => {
    const stopwatch = sourceOf(panelDraft({utility: {kind: 'timer', spec: {presetsMinutes: [5], stopwatch: true}}}))
    expect(stopwatch).toContain('value + 1')
    expect(stopwatch).toContain('Lap')
    expect(stopwatch).not.toContain('5m')
    const countdown = sourceOf(panelDraft({utility: {kind: 'timer', spec: {presetsMinutes: [5, 25], stopwatch: false}}}))
    expect(countdown).toContain('Math.max(0, value - 1)')
    expect(countdown).toContain('25m')
    expect(countdown).toContain('Reset')
  })

  it('scratchpad fields are controlled and saved, with an empty state', () => {
    const source = sourceOf({
      ...panelDraft({}), template: 'scratchpad',
      items: {fields: [{name: 'title', type: 'string'}, {name: 'body', type: 'string'}]},
    })
    expect(source).toContain('fieldValues["body"]')
    expect(source).toContain('setEntries')
    expect(source).toContain('...fieldValues')
    expect(source).toContain('Nothing here yet.')
  })

  it('every generated panel carries roles, labels and 44pt targets', () => {
    for (const utility of [
      {kind: 'calculator', spec: {operations: ['add']}},
      {kind: 'timer', spec: {presetsMinutes: [5], stopwatch: false}},
      {kind: 'converter', spec: {units: [{category: 'length', from: 'm', to: 'km'}]}},
    ]) {
      const source = sourceOf(panelDraft({utility}))
      expect(source).toContain('accessibilityRole="header"')
      expect(source).toContain('accessibilityRole="button"')
      expect(source).toContain('minHeight: 44')
    }
  })

  it('every generated TextInput carries an accessibility label, quick-add fields included', () => {
    const sources = [
      sourceOf({
        ...panelDraft({}), template: 'composer',
        bindings: [{collection: 'digital.modula.crm.tasks', mode: 'write', via: 'function', functionId: 'create-task', capabilities: ['records.write']}],
        composer: {collection: 'digital.modula.crm.tasks', functionId: 'create-task', fields: ['title', 'due']},
      }),
      sourceOf({...panelDraft({}), template: 'scratchpad', items: {fields: [{name: 'body', type: 'string'}]}}),
      sourceOf(panelDraft({utility: {kind: 'calculator', spec: {operations: ['add']}}})),
      sourceOf(panelDraft({utility: {kind: 'converter', spec: {units: [{category: 'length', from: 'm', to: 'km'}]}}})),
    ]
    expect(sources[0]).toContain('accessibilityLabel={"title"}')
    expect(sources[0]).toContain('accessibilityLabel={"due"}')
    for (const source of sources) {
      const inputs = source.split('\n').filter(line => line.includes('<TextInput'))
      expect(inputs.length).toBeGreaterThan(0)
      for (const input of inputs) expect(input).toContain('accessibilityLabel')
    }
  })
})
