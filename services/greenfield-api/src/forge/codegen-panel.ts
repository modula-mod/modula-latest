/**
 * Forge panel generator (universal generator, v6).
 *
 * A panel is a small React Native surface (react-native-web on the
 * client) that lives on a host surface — v1 only `composer.media-panel`.
 * The generated panel is a real implementation parameterized by the
 * draft: a list/form over a read binding, a glance over a read binding,
 * a composer that calls a module function, or a self-contained utility
 * (calculator / timer / converter). Panels never hold records
 * permissions and never write records directly: reads ride a `records`
 * binding, writes ride a module function declared in a binding.
 *
 * Deterministic: pure function of the draft + pin. No model, no
 * network, no randomness, no timestamps.
 */
import {
  mpsFamilyId,
  FORGE_PRODUCT_SCHEMA,
  FORGE_PRODUCT_STANDARD,
  FORGE_PUBLISHER_DISPLAY_NAME,
  FORGE_PUBLISHER_ID,
  FORGE_PUBLISHER_WEBSITE,
  FORGE_STANDARD_VERSION,
  FORGE_TEMPLATE_PIN,
  FORGE_TEMPLATE_SOURCE_COMMIT,
  bindManifestIntegrity,
  canonicalPackageBytes,
  contributionManifestDigest,
  deepLinkFor,
  sha256Hex,
} from './codegen-shared.js'
import {
  capabilitiesFor,
  familyBindingsFor,
  familyMemberFromDraft,
  validateFamilyMemberSelf,
  type ForgeDraftBlock,
  type ForgeDraftInput,
  type ForgeGeneratedContribution,
  type ForgeGeneratedFile,
  type ForgeValidationResult,
} from './codegen.js'

function productManifestFor(input: ForgeDraftInput, manifestSha256: string, files: ForgeGeneratedFile[]): Record<string, unknown> {
  const {moduleId, version, name, description} = input
  const product: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    identity: {id: moduleId, kind: 'panel', version, displayName: {default: name}, slug: moduleId.split('.').at(-1), description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: input.sourceRepository ?? 'modula-mod/modula-latest', commit: FORGE_TEMPLATE_SOURCE_COMMIT, manifestPath: 'panel.manifest.json'},
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {channel: 'development', builder: 'forge-codegen', provenance: {manifestSha256, files: files.map(file => ({path: file.path, sha256: file.sha256, sizeBytes: file.bytes.length}))}},
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['ios', 'android', 'web']},
    permissions: [],
    capabilities: capabilitiesFor(input),
  }
  if (input.family) {
    product.family = {
      id: mpsFamilyId(input.family.id),
      displayName: input.family.displayName,
      role: 'member',
    }
  }
  return product
}

function bindingList(input: ForgeDraftInput): Array<Record<string, unknown>> {
  return (input.bindings ?? []).map(binding => ({
    collection: binding.collection,
    mode: binding.mode,
    via: binding.via,
    ...(binding.functionId !== undefined ? {functionId: binding.functionId} : {}),
    ...(binding.actionId !== undefined ? {actionId: binding.actionId} : {}),
    capabilities: [...binding.capabilities],
  }))
}

function linkList(input: ForgeDraftInput): Array<Record<string, unknown>> {
  return (input.links ?? []).map(link => ({
    target: link.target,
    route: link.route,
    label: link.label,
    deepLink: deepLinkFor(link.target, link.route, link.context),
    ...(link.context !== undefined ? {context: {...link.context}} : {}),
  }))
}

function blockToRn(block: ForgeDraftBlock, indent: string): string {
  const label = block.label ?? ''
  const props = block.props ?? {}
  switch (block.kind) {
    case 'heading':
      return `${indent}<Text accessibilityRole="header" style={styles.heading}>${escapeJsx(label)}</Text>`
    case 'text':
      return `${indent}<Text style={styles.text}>${escapeJsx(label)}</Text>`
    case 'list':
      return `${indent}<FlatList data={items} keyExtractor={(item) => item.id} renderItem={({item}) => (\n${indent}  <Text style={styles.text}>{String(item.title ?? item.id)}</Text>\n${indent})} />`
    case 'form':
      return `${indent}<View style={styles.form}>\n${indent}  <TextInput accessibilityLabel={${JSON.stringify(label || 'Form field')}} style={styles.input} placeholder={${JSON.stringify(label)}} value={formValue} onChangeText={setFormValue} />\n${indent}</View>`
    case 'button':
      return `${indent}<Pressable accessibilityRole="button" style={styles.button} onPress={onPrimaryAction}>\n${indent}  <Text style={styles.buttonText}>${escapeJsx(label || props.action || 'Continue')}</Text>\n${indent}</Pressable>`
    default:
      return `${indent}<Text style={styles.text}>${escapeJsx(label)}</Text>`
  }
}

function escapeJsx(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;')
}

function fieldTypeToInput(field: {type: string}): string {
  switch (field.type) {
    case 'number':
      return 'numeric'
    case 'date':
      return 'default'
    default:
      return 'default'
  }
}

function renderPanelSource(input: ForgeDraftInput): string {
  const {moduleId, name} = input
  const template = input.template
  const bindings = input.bindings ?? []
  const readBinding = bindings.find(binding => binding.mode === 'read')
  const writeBinding = bindings.find(binding => binding.mode === 'write')
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated panel: ${moduleId} (${template}).`)
  lines.push(` *`)
  lines.push(` * Forge codegen output — do not hand-edit. The panel is a pure`)
  lines.push(` * function of the draft + template pin ${FORGE_TEMPLATE_PIN}.`)
  lines.push(` */`)
  lines.push(`import React, {useCallback, useEffect, useMemo, useState} from 'react'`)
  lines.push(`import {FlatList, Pressable, StyleSheet, Text, TextInput, View} from 'react-native'`)
  lines.push(``)
  lines.push(`type PanelRecord = {id: string; title: string; [key: string]: unknown}`)
  lines.push(``)
  lines.push(`type PanelProps = {`)
  lines.push(`  records: PanelRecord[]`)
  lines.push(`  loading: boolean`)
  lines.push(`  error: string | null`)
  if (writeBinding?.via === 'function') {
    lines.push(`  invokeFunction: (functionId: string, args: Record<string, unknown>) => Promise<unknown>`)
  }
  lines.push(`  onOpenRecord?: (recordId: string) => void`)
  lines.push(`}`)
  lines.push(``)
  if (template === 'scratchpad') {
    const fields = input.items?.fields ?? []
    lines.push(`export default function ${panelComponentName(input)}({records, loading, error${writeBinding?.via === 'function' ? ', invokeFunction' : ''}, onOpenRecord}: PanelProps) {`)
    lines.push(`  const [draft, setDraft] = useState('')`)
    lines.push(`  const [fieldValues, setFieldValues] = useState<Record<string, string>>({})`)
    // Scratchpad has no binding by design (local list only), so the list
    // must actually be kept. Before v8 Save cleared the draft and stored
    // nothing anywhere: what a person typed was gone, in a panel Forge
    // had validated. Entries live in panel state, fields included.
    lines.push(`  const [entries, setEntries] = useState<PanelRecord[]>([])`)
    lines.push(`  const [saving, setSaving] = useState(false)`)
    lines.push(`  const [saveError, setSaveError] = useState<string | null>(null)`)
    lines.push(`  const save = useCallback(async () => {`)
    lines.push(`    if (!draft.trim()) return`)
    lines.push(`    setSaving(true)`)
    lines.push(`    setSaveError(null)`)
    lines.push(`    try {`)
    if (writeBinding?.via === 'function') {
      lines.push(`      await invokeFunction(${JSON.stringify(writeBinding.functionId ?? '')}, {title: draft.trim()${fields.map(field => `, ${field.name}: fieldValues[${JSON.stringify(field.name)}] ?? ''`).join('')}})`)
    }
    lines.push(`      setEntries((current) => [{id: 'local-' + (current.length + 1), title: draft.trim(), ...fieldValues}, ...current])`)
    lines.push(`      setDraft('')`)
    lines.push(`      setFieldValues({})`)
    lines.push(`    } catch (err) {`)
    lines.push(`      setSaveError(err instanceof Error ? err.message : 'Could not save')`)
    lines.push(`    } finally {`)
    lines.push(`      setSaving(false)`)
    lines.push(`    }`)
    lines.push(`  }, [draft, fieldValues${writeBinding?.via === 'function' ? ', invokeFunction' : ''}])`)
    lines.push(`  if (loading) return <Text style={styles.text}>Loading…</Text>`)
    lines.push(`  if (error) return <Text style={styles.text}>{error}</Text>`)
    lines.push(`  return (`)
    lines.push(`    <View style={styles.container}>`)
    lines.push(`      <Text accessibilityRole="header" style={styles.heading}>${escapeJsx(name)}</Text>`)
    lines.push(`      <TextInput accessibilityLabel="New note" style={styles.input} placeholder="New note" value={draft} onChangeText={setDraft} multiline />`)
    if (fields.length > 0) {
      for (const field of fields) {
        lines.push(`      <Text style={styles.label}>${escapeJsx(field.name)}</Text>`)
        lines.push(`      <TextInput accessibilityLabel={${JSON.stringify(field.name)}} style={styles.input} placeholder={${JSON.stringify(field.name)}} keyboardType={${JSON.stringify(fieldTypeToInput(field))}} value={fieldValues[${JSON.stringify(field.name)}] ?? ''} onChangeText={(value) => setFieldValues((current) => ({...current, [${JSON.stringify(field.name)}]: value}))} />`)
      }
    }
    lines.push(`      <Pressable accessibilityRole="button" style={styles.button} onPress={save} disabled={saving || !draft.trim()}>`)
    lines.push(`        <Text style={styles.buttonText}>{saving ? 'Saving…' : 'Save'}</Text>`)
    lines.push(`      </Pressable>`)
    lines.push(`      {saveError ? <Text style={styles.error}>{saveError}</Text> : null}`)
    lines.push(`      <FlatList data={[...entries, ...records]} keyExtractor={(item) => item.id} renderItem={({item}) => (`)
    lines.push(`        <Pressable accessibilityRole="button" style={styles.rowButton} onPress={() => onOpenRecord?.(item.id)}><Text style={styles.text}>{String(item.title ?? item.id)}</Text></Pressable>`)
    lines.push(`      )} ListEmptyComponent={<Text style={styles.text}>Nothing here yet.</Text>} />`)
    lines.push(`    </View>`)
    lines.push(`  )`)
    lines.push(`}`)
  } else if (template === 'glance') {
    const glance = input.glance!
    lines.push(`export default function ${panelComponentName(input)}({records, loading, error, onOpenRecord}: PanelProps) {`)
    lines.push(`  const latest = useMemo(() => records.slice(0, ${glance.latest ?? 5}), [records])`)
    lines.push(`  if (loading) return <Text style={styles.text}>Loading…</Text>`)
    lines.push(`  if (error) return <Text style={styles.text}>{error}</Text>`)
    lines.push(`  return (`)
    lines.push(`    <View style={styles.container}>`)
    lines.push(`      <Text accessibilityRole="header" style={styles.heading}>${escapeJsx(name)}</Text>`)
    if (glance.showCount) {
      lines.push(`      <Text style={styles.text}>{records.length} ${escapeJsx(glance.collection.split('.').at(-1) ?? 'records')}</Text>`)
    }
    lines.push(`      <FlatList data={latest} keyExtractor={(item) => item.id} renderItem={({item}) => (`)
    lines.push(`        <Pressable accessibilityRole="button" style={styles.rowButton} onPress={() => onOpenRecord?.(item.id)}><Text style={styles.text}>{String(item.${glance.titleField ?? 'title'} ?? item.title ?? item.id)}</Text></Pressable>`)
    lines.push(`      )} ListEmptyComponent={<Text style={styles.text}>Nothing here yet.</Text>} />`)
    lines.push(`    </View>`)
    lines.push(`  )`)
    lines.push(`}`)
  } else if (template === 'composer') {
    const composer = input.composer!
    const fields = composer.fields ?? []
    lines.push(`export default function ${panelComponentName(input)}({invokeFunction}: PanelProps) {`)
    for (const field of fields) {
      lines.push(`  const [${field}Value, set${capitalize(field)}Value] = useState('')`)
    }
    lines.push(`  const [saving, setSaving] = useState(false)`)
    lines.push(`  const [saveError, setSaveError] = useState<string | null>(null)`)
    lines.push(`  const submit = useCallback(async () => {`)
    lines.push(`    setSaving(true)`)
    lines.push(`    setSaveError(null)`)
    lines.push(`    try {`)
    lines.push(`      await invokeFunction(${JSON.stringify(composer.functionId)}, {${fields.map(field => `${field}: ${field}Value`).join(', ')}})`)
    for (const field of fields) {
      lines.push(`      set${capitalize(field)}Value('')`)
    }
    lines.push(`    } catch (err) {`)
    lines.push(`      setSaveError(err instanceof Error ? err.message : 'Could not save')`)
    lines.push(`    } finally {`)
    lines.push(`      setSaving(false)`)
    lines.push(`    }`)
    lines.push(`  }, [${fields.map(field => `${field}Value`).join(', ')}, invokeFunction])`)
    lines.push(`  return (`)
    lines.push(`    <View style={styles.container}>`)
    lines.push(`      <Text accessibilityRole="header" style={styles.heading}>${escapeJsx(name)}</Text>`)
    for (const field of fields) {
      lines.push(`      <Text style={styles.label}>${escapeJsx(field)}</Text>`)
      lines.push(`      <TextInput accessibilityLabel={${JSON.stringify(field)}} style={styles.input} placeholder={${JSON.stringify(field)}} value={${field}Value} onChangeText={set${capitalize(field)}Value} />`)
    }
    lines.push(`      <Pressable accessibilityRole="button" style={styles.button} onPress={submit} disabled={saving}>`)
    lines.push(`        <Text style={styles.buttonText}>{saving ? 'Saving…' : 'Add'}</Text>`)
    lines.push(`      </Pressable>`)
    lines.push(`      {saveError ? <Text style={styles.error}>{saveError}</Text> : null}`)
    lines.push(`    </View>`)
    lines.push(`  )`)
    lines.push(`}`)
  } else {
    // utility: calculator / timer / converter — self-contained, no bindings.
    const utility = input.utility!
    if (utility.kind === 'calculator') lines.push(...SHOW_NUMBER_SOURCE, '', ...CALCULATOR_SOURCE, '')
    if (utility.kind === 'converter') {
      lines.push(`const BASE_FACTORS: Record<string, Record<string, number>> = ${JSON.stringify(FORGE_CONVERTER_BASE_FACTORS)}`, '', ...CONVERTER_SOURCE, '', ...SHOW_NUMBER_SOURCE, '')
    }
    lines.push(`export default function ${panelComponentName(input)}() {`)
    if (utility.kind === 'calculator') {
      const memory = utility.spec.operations.includes('memory')
      lines.push(`  const OPERATIONS = ${JSON.stringify(utility.spec.operations)} as string[]`)
      lines.push(`  const [expression, setExpression] = useState('')`)
      lines.push(`  const [result, setResult] = useState<string | null>(null)`)
      lines.push(`  const [problem, setProblem] = useState<string | null>(null)`)
      if (memory) lines.push(`  const [remembered, setRemembered] = useState<number | null>(null)`)
      lines.push(`  const evaluate = useCallback(() => {`)
      lines.push(`    try {`)
      lines.push(`      setResult(showNumber(evaluateCalculator(expression, OPERATIONS), 12))`)
      lines.push(`      setProblem(null)`)
      lines.push(`    } catch (err) {`)
      lines.push(`      setResult(null)`)
      lines.push(`      setProblem(err instanceof Error ? err.message : 'That sum does not read cleanly')`)
      lines.push(`    }`)
      lines.push(`  }, [expression])`)
      lines.push(`  return (`)
      lines.push(`    <View style={styles.container}>`)
      lines.push(`      <Text accessibilityRole="header" style={styles.heading}>${escapeJsx(name)}</Text>`)
      lines.push(`      <TextInput accessibilityLabel="Sum" style={styles.input} placeholder="2 + 2" value={expression} onChangeText={setExpression} />`)
      lines.push(`      <Pressable accessibilityRole="button" accessibilityLabel="Work it out" style={styles.button} onPress={evaluate}><Text style={styles.buttonText}>=</Text></Pressable>`)
      if (memory) {
        lines.push(`      <Pressable accessibilityRole="button" style={styles.button} onPress={() => { try { setRemembered(evaluateCalculator(expression, OPERATIONS)); setProblem(null) } catch (err) { setProblem(err instanceof Error ? err.message : 'Nothing to remember yet') } }}><Text style={styles.buttonText}>Remember answer</Text></Pressable>`)
        lines.push(`      {remembered !== null ? <Pressable accessibilityRole="button" style={styles.button} onPress={() => setExpression(String(remembered))}><Text style={styles.buttonText}>Use remembered {remembered}</Text></Pressable> : null}`)
      }
      lines.push(`      {result !== null ? <Text accessibilityLiveRegion="polite" style={styles.text}>{result}</Text> : null}`)
      lines.push(`      {problem ? <Text accessibilityLiveRegion="polite" style={styles.error}>{problem}</Text> : null}`)
      lines.push(`    </View>`)
      lines.push(`  )`)
    } else if (utility.kind === 'timer') {
      // The stopwatch the draft declares is a stopwatch: count up, with
      // laps. Before v8 the spec was parsed, stored, validated — and
      // ignored, so a stopwatch panel was a countdown with presets.
      const stopwatch = utility.spec.stopwatch
      lines.push(`  const [seconds, setSeconds] = useState(0)`)
      lines.push(`  const [running, setRunning] = useState(false)`)
      if (stopwatch) lines.push(`  const [laps, setLaps] = useState<number[]>([])`)
      lines.push(`  useEffect(() => {`)
      lines.push(`    if (!running) return undefined`)
      lines.push(stopwatch
        ? `    const timer = setInterval(() => setSeconds((value) => value + 1), 1000)`
        : `    const timer = setInterval(() => setSeconds((value) => Math.max(0, value - 1)), 1000)`)
      lines.push(`    return () => clearInterval(timer)`)
      lines.push(`  }, [running])`)
      if (!stopwatch) lines.push(`  useEffect(() => { if (seconds === 0) setRunning(false) }, [seconds])`)
      lines.push(`  const shown = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')`)
      lines.push(`  return (`)
      lines.push(`    <View style={styles.container}>`)
      lines.push(`      <Text accessibilityRole="header" style={styles.heading}>${escapeJsx(name)}</Text>`)
      lines.push(`      <Text accessibilityLabel={${JSON.stringify(stopwatch ? 'Elapsed time' : 'Time left')}} style={styles.text}>{shown}</Text>`)
      if (!stopwatch) {
        lines.push(`      <View style={styles.row}>`)
        for (const preset of utility.spec.presetsMinutes) {
          lines.push(`        <Pressable accessibilityRole="button" accessibilityLabel={${JSON.stringify(`${preset} minutes`)}} style={styles.button} onPress={() => { setSeconds(${preset * 60}); setRunning(true) }}><Text style={styles.buttonText}>${preset}m</Text></Pressable>`)
        }
        lines.push(`      </View>`)
      }
      lines.push(`      <Pressable accessibilityRole="button" style={styles.button} onPress={() => setRunning((value) => !value)}><Text style={styles.buttonText}>{running ? 'Pause' : 'Start'}</Text></Pressable>`)
      if (stopwatch) {
        lines.push(`      <Pressable accessibilityRole="button" style={styles.button} onPress={() => setLaps((current) => [...current, seconds])}><Text style={styles.buttonText}>Lap</Text></Pressable>`)
        lines.push(`      {laps.map((lap, index) => <Text key={index} style={styles.text}>Lap {index + 1}: {Math.floor(lap / 60)}:{String(lap % 60).padStart(2, '0')}</Text>)}`)
      }
      lines.push(`      <Pressable accessibilityRole="button" style={styles.button} onPress={() => { setRunning(false); setSeconds(0)${stopwatch ? '; setLaps([])' : ''} }}><Text style={styles.buttonText}>Reset</Text></Pressable>`)
      lines.push(`    </View>`)
      lines.push(`  )`)
    } else {
      // Converter: every unit the parser allows converts, through the
      // category base (temperature through Celsius). No pair reports
      // "unsupported" in a panel Forge validated.
      const units = utility.spec.units
      lines.push(`  const UNITS = ${JSON.stringify(units)} as Array<{category: string; from: string; to: string}>`)
      lines.push(`  const [amount, setAmount] = useState('1')`)
      lines.push(`  const [converted, setConverted] = useState<string | null>(null)`)
      lines.push(`  const convert = useCallback(() => {`)
      lines.push(`    const value = Number(amount.replace(',', '.'))`)
      lines.push(`    if (!amount.trim() || !Number.isFinite(value)) { setConverted('Enter a number, for example 2.5'); return }`)
      lines.push(`    setConverted(UNITS.map(({category, from, to}) => showNumber(value) + ' ' + from + ' = ' + showNumber(convertUnit(value, category, from, to)) + ' ' + to).join('\\n'))`)
      lines.push(`  }, [amount])`)
      lines.push(`  return (`)
      lines.push(`    <View style={styles.container}>`)
      lines.push(`      <Text accessibilityRole="header" style={styles.heading}>${escapeJsx(name)}</Text>`)
      lines.push(`      <TextInput accessibilityLabel="Amount" style={styles.input} placeholder="Amount" value={amount} onChangeText={setAmount} keyboardType="numeric" />`)
      lines.push(`      <Pressable accessibilityRole="button" style={styles.button} onPress={convert}><Text style={styles.buttonText}>Convert</Text></Pressable>`)
      lines.push(`      {converted !== null ? <Text accessibilityLiveRegion="polite" style={styles.text}>{converted}</Text> : null}`)
      lines.push(`    </View>`)
      lines.push(`  )`)
    }
    lines.push(`}`)
  }
  lines.push(``)
  lines.push(`const styles = StyleSheet.create({`)
  lines.push(`  container: {flex: 1, padding: 16, gap: 12},`)
  lines.push(`  row: {flexDirection: 'row', gap: 8},`)
  lines.push(`  heading: {fontSize: 18, fontWeight: '700'},`)
  lines.push(`  text: {fontSize: 15},`)
  lines.push(`  label: {fontSize: 13, fontWeight: '600'},`)
  lines.push(`  input: {borderWidth: 1, borderColor: '#c8c8c8', borderRadius: 8, padding: 10, minHeight: 44, fontSize: 15},`)
  lines.push(`  button: {backgroundColor: '#111', borderRadius: 8, padding: 12, minHeight: 44, justifyContent: 'center', alignItems: 'center'},`)
  lines.push(`  rowButton: {minHeight: 44, justifyContent: 'center'},`)
  lines.push(`  buttonText: {color: '#fff', fontWeight: '700'},`)
  lines.push(`  error: {color: '#b00020', fontSize: 13},`)
  lines.push(`})`)
  lines.push(``)
  return lines.join('\n')
}

/**
 * The calculator the utility template emits. A small recursive-descent
 * parser over numbers, brackets and the operations the draft declared —
 * never eval, never Function(). The previous template evaluated through
 * Function('"use strict"; return (' + expression + ')') and the validator
 * only refused `new Function(`, so the one thing the check existed to stop
 * was the thing the template shipped. An operation the draft did not
 * declare is refused in words, not silently allowed.
 */
const CALCULATOR_SOURCE = [
  "type CalculatorToken = {kind: 'number'; value: number} | {kind: 'op'; value: string}",
  '',
  'function tokeniseCalculator(expression: string): CalculatorToken[] {',
  '  const tokens: CalculatorToken[] = []',
  '  let index = 0',
  '  while (index < expression.length) {',
  '    const character = expression[index]!',
  "    if (character === ' ') { index += 1; continue }",
  "    if (expression.startsWith('sqrt', index)) { tokens.push({kind: 'op', value: 'sqrt'}); index += 4; continue }",
  "    if ('+-*/%^()'.includes(character)) { tokens.push({kind: 'op', value: character}); index += 1; continue }",
  '    const match = /^[0-9]+(\\.[0-9]+)?|^\\.[0-9]+/.exec(expression.slice(index))',
  "    if (!match) throw new Error('Use numbers, brackets and + - * / % ^ only')",
  "    tokens.push({kind: 'number', value: Number(match[0])})",
  '    index += match[0].length',
  '  }',
  '  return tokens',
  '}',
  '',
  'function evaluateCalculator(expression: string, operations: string[]): number {',
  "  const allowed: Record<string, string> = {'+': 'add', '-': 'subtract', '*': 'multiply', '/': 'divide', '%': 'percent', '^': 'power', sqrt: 'sqrt'}",
  '  const tokens = tokeniseCalculator(expression)',
  '  let position = 0',
  '  const peek = () => tokens[position]',
  '  const takeOp = (...values: string[]): string | null => {',
  '    const token = peek()',
  "    if (!token || token.kind !== 'op' || !values.includes(token.value)) return null",
  '    const operation = allowed[token.value]',
  '    if (operation && !operations.includes(operation)) throw new Error(token.value + \' is not one of this calculator\\u2019s operations\')',
  '    position += 1',
  '    return token.value',
  '  }',
  '  const primary = (): number => {',
  "    if (takeOp('sqrt')) {",
  '      const value = primary()',
  "      if (value < 0) throw new Error('There is no square root of a negative number here')",
  '      return Math.sqrt(value)',
  '    }',
  "    if (takeOp('(')) {",
  '      const value = sum()',
  "      if (!takeOp(')')) throw new Error('A bracket is not closed')",
  '      return value',
  '    }',
  "    if (takeOp('-')) return -primary()",
  '    const token = peek()',
  "    if (!token || token.kind !== 'number') throw new Error('Expected a number')",
  '    position += 1',
  '    return token.value',
  '  }',
  '  const power = (): number => {',
  '    const base = primary()',
  "    return takeOp('^') ? base ** power() : base",
  '  }',
  '  const product = (): number => {',
  '    let value = power()',
  '    for (;;) {',
  "      const op = takeOp('*', '/', '%')",
  '      if (!op) return value',
  '      const next = power()',
  "      if ((op === '/' || op === '%') && next === 0) throw new Error('Dividing by zero has no answer')",
  "      value = op === '*' ? value * next : op === '/' ? value / next : value % next",
  '    }',
  '  }',
  '  const sum = (): number => {',
  '    let value = product()',
  '    for (;;) {',
  "      const op = takeOp('+', '-')",
  '      if (!op) return value',
  "      value = op === '+' ? value + product() : value - product()",
  '    }',
  '  }',
  "  if (tokens.length === 0) throw new Error('Type a sum first, for example 2 + 2')",
  '  const value = sum()',
  "  if (position !== tokens.length) throw new Error('That sum does not read cleanly — check it and try again')",
  "  if (!Number.isFinite(value)) throw new Error('That answer is too large to show')",
  '  return value',
  '}',
]

/**
 * Every unit the draft parser allows (FORGE_CONVERTER_UNITS), as a factor
 * to the category base. The previous table held a handful of pairs and
 * keyed temperature 'c'/'f' while the parser allows celsius/fahrenheit/
 * kelvin, so most declared conversions — and every temperature one —
 * reported "unsupported conversion" in a panel Forge had validated.
 * Volume is imperial (pint 568.26125 ml), data is SI (1 kB = 1000 B);
 * temperature goes through Celsius because it has an offset, not a factor.
 */
export const FORGE_CONVERTER_BASE_FACTORS: Record<string, Record<string, number>> = {
  length: {mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344},
  mass: {mg: 0.001, g: 1, kg: 1000, t: 1000000, oz: 28.349523125, lb: 453.59237},
  volume: {ml: 1, l: 1000, cup: 284.130625, pt: 568.26125, qt: 1136.5225, gal: 4546.09},
  time: {ms: 0.001, s: 1, min: 60, h: 3600, day: 86400},
  data: {b: 1, kb: 1000, mb: 1000000, gb: 1000000000, tb: 1000000000000},
}

/**
 * Honest numbers for the generated calculator and converter. Fixed
 * fraction digits render real answers as 0 (1 b = 0 tb, 1e-12 = 0), so
 * formatting keeps significant digits instead: ordinary magnitudes in
 * en-GB locale form, extremes in exponent form with the same significant
 * digits. Zero is the only value that shows as 0.
 */
const SHOW_NUMBER_SOURCE = [
  'function showNumber(value: number, digits = 10): string {',
  "  if (!Number.isFinite(value)) return 'too large to show'",
  '  const rounded = Number(value.toPrecision(digits))',
  "  if (rounded === 0) return '0'",
  '  const magnitude = Math.abs(rounded)',
  '  if (magnitude < 0.0001 || magnitude >= 1e15) {',
  "    const [mantissa, exponent] = rounded.toExponential(digits - 1).split('e')",
  "    return (mantissa ?? '').replace(/\\.?0+$/, '') + 'e' + (exponent ?? '')",
  '  }',
  "  return rounded.toLocaleString('en-GB', {maximumSignificantDigits: digits})",
  '}',
]

const CONVERTER_SOURCE = [
  'function convertUnit(value: number, category: string, from: string, to: string): number {',
  "  if (category === 'temperature') {",
  "    const celsius = from === 'celsius' ? value : from === 'fahrenheit' ? (value - 32) * 5 / 9 : value - 273.15",
  "    return to === 'celsius' ? celsius : to === 'fahrenheit' ? celsius * 9 / 5 + 32 : celsius + 273.15",
  '  }',
  '  const factors = BASE_FACTORS[category]!',
  '  return value * factors[from]! / factors[to]!',
  '}',
]

function panelComponentName(input: ForgeDraftInput): string {
  const slug = input.moduleId.split('.').at(-1) ?? 'panel'
  return slug.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('') + 'Panel'
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export function generateForgePanel(input: ForgeDraftInput): ForgeGeneratedContribution {
  const {moduleId, version, name, description} = input
  const template = input.template
  if (input.permissions.length > 0) {
    throw new Error('Panels declare no permissions')
  }
  const manifest: Record<string, unknown> = {
    manifestVersion: 1,
    moduleId,
    name,
    description,
    version,
    standardVersion: FORGE_STANDARD_VERSION,
    template,
    surface: input.surface ?? 'composer.media-panel',
    ...(input.systemImage !== undefined ? {systemImage: input.systemImage} : {}),
    ...(input.frameHeightPt !== undefined ? {frameHeightPt: input.frameHeightPt} : {}),
    entry: 'src/index.ts',
    entryPoint: 'src/index.ts',
    contributionType: 'panel',
    integrity: {manifestSha256: '', releaseSha256: ''},
    panel: {
      surface: input.surface ?? 'composer.media-panel',
      ...(input.frameHeightPt !== undefined ? {frameHeightPt: input.frameHeightPt} : {}),
      title: name,
    },
    bindings: bindingList(input),
    links: linkList(input),
    ...(input.family ? {family: {...input.family}} : {}),
    ...(input.bindings?.length ? {familyBindings: familyBindingsFor(input)} : {}),
  }
  if (template === 'scratchpad' && input.items) {
    manifest.items = {
      ...(input.items.fields !== undefined
        ? {fields: input.items.fields.map(field => ({name: field.name, type: field.type, ...(field.required ? {required: true} : {})}))}
        : {}),
    }
  }
  if (template === 'glance' && input.glance) {
    manifest.glance = {...input.glance}
  }
  if (template === 'composer' && input.composer) {
    manifest.composer = {...input.composer}
  }
  if (template === 'utility' && input.utility) {
    manifest.utility = {kind: input.utility.kind, spec: JSON.parse(JSON.stringify(input.utility.spec)) as unknown}
  }
  const manifestSha256 = contributionManifestDigest(manifest)
  const source = renderPanelSource(input)
  const sourceBytes = Buffer.from(source, 'utf8')
  const files: ForgeGeneratedFile[] = [
    {path: 'src/index.ts', bytes: sourceBytes, sha256: sha256Hex(sourceBytes)},
  ]
  const packageJson: Record<string, unknown> = {
    name: `@modula-mod/${moduleId.split('.').at(-1)}`,
    version,
    private: true,
    description,
    main: 'src/index.ts',
    license: 'MIT',
    modula: {manifest: './panel.manifest.json'},
  }
  const productManifest = productManifestFor(input, manifestSha256, files)
  const productManifestBytes = Buffer.from(`${JSON.stringify(productManifest, null, 2)}\n`, 'utf8')
  const productManifestSha256 = sha256Hex(productManifestBytes)
  const packageBytes = canonicalPackageBytes(manifest, productManifest, packageJson)
  const packageSha256 = sha256Hex(packageBytes)
  const boundManifest = bindManifestIntegrity(manifest, packageSha256)
  return {
    manifest: boundManifest,
    productManifest,
    productManifestBytes,
    productManifestSha256,
    frontendArtifact: null,
    frontendBytes: null,
    frontendSha256: null,
    packageJson,
    files,
    packageBytes,
    packageSha256,
    templatePin: FORGE_TEMPLATE_PIN,
    templateSourceCommit: FORGE_TEMPLATE_SOURCE_COMMIT,
    contributionType: 'panel',
  }
}

export function validateGeneratedPanel(input: ForgeDraftInput, generated: ForgeGeneratedContribution): ForgeValidationResult {
  const checks: Array<{id: string; name: string; passed: boolean; failures: string[]}> = []
  const check = (id: string, name: string, failures: string[]) => {
    checks.push({id, name, passed: failures.length === 0, failures})
  }
  {
    const failures: string[] = []
    if (generated.manifest.manifestVersion !== 1) failures.push('Panel manifestVersion must be 1')
    if (generated.manifest.moduleId !== input.moduleId) failures.push('Panel manifest moduleId does not match the draft')
    if (generated.manifest.entry !== 'src/index.ts' || generated.manifest.entryPoint !== 'src/index.ts') {
      failures.push('Panel manifest must carry both entry and entryPoint (src/index.ts)')
    }
    if (generated.manifest.surface !== (input.surface ?? 'composer.media-panel')) {
      failures.push('Panel manifest surface does not match the draft')
    }
    if (generated.manifest.template !== input.template) failures.push('Panel manifest template does not match the draft')
    if (input.permissions.length > 0) failures.push('Panels declare no permissions')
    check('panel-manifest', 'Panel manifest shape', failures)
  }
  {
    const failures: string[] = []
    const product = generated.productManifest
    if (product.productStandard !== FORGE_PRODUCT_STANDARD) failures.push(`productStandard must be ${FORGE_PRODUCT_STANDARD}`)
    if (product.schema !== FORGE_PRODUCT_SCHEMA) failures.push(`product schema must be ${FORGE_PRODUCT_SCHEMA}`)
    if ((product.identity as {kind?: unknown} | undefined)?.kind !== 'panel') failures.push('Product manifest identity kind must be panel')
    if (JSON.stringify((product.capabilities as Record<string, unknown> | undefined)?.requires ?? null) !== JSON.stringify(capabilitiesFor(input).requires)) {
      failures.push('Product manifest capabilities.requires does not match the draft bindings')
    }
    check('panel-product', 'MPS 1.0 product contract', failures)
  }
  {
    const failures: string[] = []
    const source = generated.files.find(file => file.path === 'src/index.ts')
    if (!source) {
      failures.push('Panel source src/index.ts is missing')
    } else {
      const text = source.bytes.toString('utf8')
      if (!text.includes(`export default function ${panelComponentName(input)}`)) {
        failures.push('Panel source does not export the generated component')
      }
      if (input.template === 'scratchpad' && !text.includes('FlatList')) failures.push('Scratchpad panel source must render the record list')
      if (input.template === 'glance' && input.glance?.showCount && !text.includes('records.length')) {
        failures.push('Glance panel source must render the record count')
      }
      if (input.template === 'composer' && input.composer && !text.includes(JSON.stringify(input.composer.functionId))) {
        failures.push('Composer panel source must invoke the declared module function')
      }
      if (input.template === 'utility' && input.utility?.kind === 'calculator' && !text.includes('evaluate')) {
        failures.push('Calculator panel source must include the evaluator')
      }
      if (input.template === 'utility' && input.utility?.kind === 'timer' && !text.includes('setInterval')) {
        failures.push('Timer panel source must include the interval')
      }
      if (input.template === 'utility' && input.utility?.kind === 'converter' && !text.includes('UNITS')) {
        failures.push('Converter panel source must include the unit table')
      }
      if (/\beval\s*\(|\bFunction\s*\(|\bfetch\s*\(|XMLHttpRequest|require\s*\(|import\s*\(/.test(text)) {
        failures.push('Panel source must not contain eval, Function, fetch, XMLHttpRequest, require or a dynamic import')
      }
      if (!text.includes('accessibilityRole="header"')) failures.push('Panel source must mark its heading for screen readers')
      if (text.includes('<Pressable') && !text.includes('accessibilityRole="button"')) failures.push('Panel buttons must carry the button role')
      if (!text.includes('minHeight: 44')) failures.push('Panel targets must be at least 44pt')
      if (input.template === 'utility' && input.utility?.kind === 'calculator' && !text.includes('evaluateCalculator')) {
        failures.push('Calculator panel must use the safe parser, never evaluate text as code')
      }
      if (input.template === 'utility' && input.utility?.kind === 'converter') {
        for (const unit of input.utility.spec.units) {
          if (unit.category !== 'temperature' && (!FORGE_CONVERTER_BASE_FACTORS[unit.category]?.[unit.from] || !FORGE_CONVERTER_BASE_FACTORS[unit.category]?.[unit.to])) {
            failures.push(`Converter has no factor for ${unit.category} ${unit.from} to ${unit.to}`)
          }
        }
        if (text.includes('unsupported conversion')) failures.push('Converter must convert every declared pair')
      }
      if (input.template === 'utility' && input.utility?.kind === 'timer' && input.utility.spec.stopwatch && !text.includes('setLaps')) {
        failures.push('A stopwatch panel must count up with laps, not count down')
      }
    }
    const again = generateForgePanel(input)
    if (again.packageSha256 !== generated.packageSha256) {
      failures.push(`Package hash is not stable across generations (${generated.packageSha256} vs ${again.packageSha256})`)
    }
    if (!/^[0-9a-f]{64}$/.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    check('panel-generated-tests', 'Generated-panel tests (source survival, determinism)', failures)
  }
  {
    const failures = validateFamilyMemberSelf(familyMemberFromDraft(input))
    check('family-links', 'Family links (self checks)', failures)
  }
  return {passed: checks.every(c => c.passed), checks, packageSha256: generated.packageSha256}
}
