import assert from 'node:assert/strict'
import test from 'node:test'
import {validateThemeArtifact} from '../theme.js'

// North Sea exactly as native PR #718 ships it (head 08f4b8e0), so the
// server and Swift validators are pinned to the same real package.
const northSea = {
  schema: 'modula.theme.1',
  id: 'digital.modula.themes.north-sea',
  version: '1.0.0',
  themeAPI: 1,
  name: {'en-GB': 'North Sea', ro: 'Marea Nordului'},
  summary: {'en-GB': 'Deep teal water and sea-glass light.', ro: 'Apă adâncă și lumină de sticlă de mare.'},
  accent: '#2F7F8C',
  onAccent: '#FFFFFF',
  light: {canvas: '#EEF5F6', surface: '#FFFFFF', elevated: '#DEECEE', textPrimary: '#10242A',
    textSecondary: '#3E5A61', textSecondaryHighContrast: '#243E45', textTertiary: '#506C73'},
  dark: {canvas: '#0C1B20', surface: '#14282F', elevated: '#172E37', textPrimary: '#EAF5F7',
    textSecondary: '#B9D2D8', textSecondaryHighContrast: '#D8E9ED', textTertiary: '#93B3BB'},
}

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value))
const mutated = (mutator: (theme: any) => void) => {
  const theme = JSON.parse(JSON.stringify(northSea))
  mutator(theme)
  return validateThemeArtifact(bytes(theme))
}

test('a real #718 theme validates, and identity must match the release', () => {
  const result = validateThemeArtifact(bytes(northSea), {productId: northSea.id, version: '1.0.0'})
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics))
  assert.equal(result.theme?.accent, '#2F7F8C')
  assert.equal(validateThemeArtifact(bytes(northSea), {productId: 'digital.modula.themes.other', version: '1.0.0'}).ok, false)
  assert.equal(validateThemeArtifact(bytes(northSea), {productId: northSea.id, version: '1.0.1'}).ok, false)
})

test('closed contract: unknown tokens, code-shaped fields and bad types reject', () => {
  assert.equal(mutated(t => { t.light.danger = '#FF0000' }).ok, false)
  assert.equal(mutated(t => { t.css = 'body{}' }).ok, false)
  assert.equal(mutated(t => { t.themeAPI = 2 }).ok, false)
  assert.equal(mutated(t => { t.accent = '#2F7F8CFF' }).ok, false)
  assert.equal(mutated(t => { t.id = 'North Sea' }).ok, false)
  assert.equal(mutated(t => { t.version = '1.0' }).ok, false)
  assert.equal(mutated(t => { t.name = {ro: 'Marea Nordului'} }).ok, false)
  assert.equal(mutated(t => { t.name = {'en-GB': 'x'.repeat(61)} }).ok, false)
  assert.equal(validateThemeArtifact(Buffer.alloc(64 * 1024 + 1, 32)).ok, false)
  assert.equal(validateThemeArtifact(Buffer.from('[]')).ok, false)
})

test('contrast floors: text, accent on elevated, and shell semantics', () => {
  assert.equal(mutated(t => { t.dark.textPrimary = '#14282F' }).ok, false)
  // The pre-fix North Sea dark elevated: accent was 2.67:1 there.
  assert.equal(mutated(t => { t.accent = '#2E7D8A'; t.dark.elevated = '#1D363F' }).ok, false)
  // The #718 reviewer's adversarial orange canvas: text and accent pass,
  // the shell warning colour is swallowed.
  const orange = validateThemeArtifact(bytes({
    ...northSea, id: 'digital.modula.themes.orange', accent: '#14685C',
    name: {'en-GB': 'Orange'}, summary: {'en-GB': 'Adversarial.'},
    light: {canvas: '#FF9500', surface: '#FFA51F', elevated: '#FFC266', textPrimary: '#000000',
      textSecondary: '#333333', textSecondaryHighContrast: '#1A1A1A', textTertiary: '#333333'},
  }))
  assert.equal(orange.ok, false)
  assert.match(orange.diagnostics[0]!.message, /shell (success|warning) contrast/)
  assert.equal(mutated(t => { t.onAccent = '#2F7F8C' }).ok, false)
  assert.equal(mutated(t => { t.light.canvas = '#0C1B20' }).ok, false)
})
