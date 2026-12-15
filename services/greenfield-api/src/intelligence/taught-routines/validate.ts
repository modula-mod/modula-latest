/**
 * Teach Moliboo once (X find 499) -- closed-shape capture validation.
 *
 * Capture is ONLY declared module verbs: a step is
 * {moduleId, functionId, functionVersion, inputBindings} and nothing
 * else. There is no field in which a screen, keystroke, coordinate,
 * clipboard, cookie or credential could even be expressed -- unknown
 * fields are refused, not stripped. Credential-named targets/inputs and
 * secret-looking literals are refused too.
 *
 * Plain-language card text (narration, approvals, success) is DATA. It is
 * stored for the user to read and edit and is never parsed for steps,
 * permissions or authority, so recorded content cannot inject an action.
 */
export class TaughtError extends Error {
  constructor(readonly code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT', message: string) {
    super(message)
    this.name = 'TaughtError'
  }
}
export function fail(code: TaughtError['code'], message: string): never { throw new TaughtError(code, message) }

const CREDENTIAL_NAME = /(password|passwd|secret|token|credential|api[_-]?key|authorization|cookie|otp|one[_-]?time|private[_-]?key|session|pin\b)/i
const SECRET_LOOKING = /(bearer\s+[a-z0-9._-]{12,}|-----begin|sk-[a-z0-9]{16,}|gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{16,}|akia[0-9a-z]{16}|xox[baprs]-[a-z0-9-]{10,}|eyj[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,})/i
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION_FAILED', 'Expected an object')
  return value as Record<string, unknown>
}
function closed(input: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) fail('VALIDATION_FAILED', `Unknown field: ${key}`)
}
function text(input: Record<string, unknown>, key: string, max: number, required = true): string | null {
  const value = input[key]
  if (value === undefined || value === null) {
    if (required) fail('VALIDATION_FAILED', `${key} is required`)
    return null
  }
  if (typeof value !== 'string' || value.trim().length === 0 || [...value].length > max || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(value)) {
    fail('VALIDATION_FAILED', `${key} must be 1 to ${max} characters`)
  }
  // Every stored text field goes through here (title, narration, whenToUse,
  // approvals, exceptionNotes, successCriteria, expectedResult), so free
  // text gets the same secret-pattern scan as literals and trial inputs.
  // Patterns cannot detect a plain password; the API copy says so.
  if (SECRET_LOOKING.test(value)) fail('VALIDATION_FAILED', `${key} looks like a secret; secrets are never captured`)
  return value.trim()
}
function textList(input: Record<string, unknown>, key: string, maxItems: number, maxLen: number): string[] {
  const value = input[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maxItems) fail('VALIDATION_FAILED', `${key} must be an array of at most ${maxItems}`)
  return value.map((item, i) => text({v: item}, 'v', maxLen) ?? fail('VALIDATION_FAILED', `${key}[${i}] invalid`))
}

export type InputBinding =
  | {target: string; source: {kind: 'routineInput'; name: string}}
  | {target: string; source: {kind: 'literal'; value: string | number | boolean | null}}
  | {target: string; source: {kind: 'localDate'}}

export interface TaughtStep {
  moduleId: string; functionId: string; functionVersion: string; inputBindings: InputBinding[]
}
export interface RoutineCard {
  title: string; whenToUse: string | null; narration: string | null
  approvals: string[]; successCriteria: string; exceptionNotes: string | null
  inputs: string[]; steps: TaughtStep[]
}

function safeName(value: unknown, what: string): string {
  if (typeof value !== 'string' || !NAME.test(value) || value === 'constructor' || value === 'prototype') {
    fail('VALIDATION_FAILED', `${what} is not a valid name`)
  }
  if (CREDENTIAL_NAME.test(value)) fail('VALIDATION_FAILED', `${what} looks like a credential; credentials are never captured`)
  return value
}

function binding(value: unknown, inputs: string[]): InputBinding {
  const input = record(value)
  closed(input, ['target', 'source'])
  const target = safeName(input.target, 'target')
  const source = record(input.source)
  if (source.kind === 'routineInput') {
    closed(source, ['kind', 'name'])
    const name = safeName(source.name, 'routine input')
    if (!inputs.includes(name)) fail('VALIDATION_FAILED', `Routine input ${name} is not declared`)
    return {target, source: {kind: 'routineInput', name}}
  }
  if (source.kind === 'localDate') { closed(source, ['kind']); return {target, source: {kind: 'localDate'}} }
  if (source.kind === 'literal') {
    closed(source, ['kind', 'value'])
    const v = source.value
    if (!(v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 500))) {
      fail('VALIDATION_FAILED', 'Literal must be a scalar (string up to 500, finite number, boolean or null)')
    }
    if (typeof v === 'string' && SECRET_LOOKING.test(v)) fail('VALIDATION_FAILED', 'Literal looks like a secret; secrets are never captured')
    return {target, source: {kind: 'literal', value: v as string | number | boolean | null}}
  }
  return fail('VALIDATION_FAILED', 'Binding source must be routineInput, literal or localDate')
}

export function parseRoutineCard(value: unknown): RoutineCard {
  const input = record(value)
  closed(input, ['title', 'whenToUse', 'narration', 'approvals', 'successCriteria', 'exceptionNotes', 'inputs', 'steps'])
  const rawInputs = input.inputs === undefined ? [] : input.inputs
  if (!Array.isArray(rawInputs) || rawInputs.length > 24) fail('VALIDATION_FAILED', 'inputs must be an array of at most 24 names')
  const inputs = rawInputs.map(v => safeName(v, 'routine input'))
  if (new Set(inputs).size !== inputs.length) fail('VALIDATION_FAILED', 'inputs must be distinct')
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 20) {
    fail('VALIDATION_FAILED', 'steps must be 1 to 20 declared module verbs')
  }
  const steps = input.steps.map(raw => {
    const step = record(raw)
    closed(step, ['moduleId', 'functionId', 'functionVersion', 'inputBindings'])
    const moduleId = text(step, 'moduleId', 200)!
    const functionId = text(step, 'functionId', 200)!
    const functionVersion = text(step, 'functionVersion', 80)!
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(moduleId)) fail('VALIDATION_FAILED', 'moduleId is invalid')
    // Same shape as the governed function.invoke contract: local id, or
    // qualified under the step's own module. Another product's namespace
    // is refused here; exact declaration is checked against the installed
    // release in the service.
    const local = /^[a-z][a-z0-9-]*$/.test(functionId)
    const qualified = functionId.startsWith(`${moduleId}.function.`)
      && functionId.slice(moduleId.length + 10).split('.').every(s => /^[a-z][a-z0-9-]+$/.test(s))
    if (!local && !qualified) fail('VALIDATION_FAILED', 'functionId must be a local id or qualified under its own module')
    if (!SEMVER.test(functionVersion)) fail('VALIDATION_FAILED', 'functionVersion must be exact semver, never a range or latest')
    if (!Array.isArray(step.inputBindings) || step.inputBindings.length > 24) fail('VALIDATION_FAILED', 'inputBindings must be an array of at most 24')
    const bindings = step.inputBindings.map(b => binding(b, inputs))
    if (new Set(bindings.map(b => b.target)).size !== bindings.length) fail('VALIDATION_FAILED', 'Binding targets must be distinct per step')
    return {moduleId, functionId, functionVersion, inputBindings: bindings}
  })
  return {
    title: text(input, 'title', 160)!, whenToUse: text(input, 'whenToUse', 500, false),
    narration: text(input, 'narration', 2000, false), approvals: textList(input, 'approvals', 10, 300),
    successCriteria: text(input, 'successCriteria', 500)!, exceptionNotes: text(input, 'exceptionNotes', 1000, false),
    inputs, steps,
  }
}

export interface TrialInput {
  kind: 'fresh' | 'exception'; expectedOutcome: 'valid' | 'invalid'
  expectedResult: string; inputs: Record<string, string | number | boolean | null>
}

export function parseTrial(value: unknown): TrialInput {
  const input = record(value)
  closed(input, ['kind', 'expectedOutcome', 'expectedResult', 'inputs'])
  if (input.kind !== 'fresh' && input.kind !== 'exception') fail('VALIDATION_FAILED', 'kind must be fresh or exception')
  if (input.expectedOutcome !== 'valid' && input.expectedOutcome !== 'invalid') fail('VALIDATION_FAILED', 'expectedOutcome must be valid or invalid')
  // Trial kinds have fixed meanings, or ready proves nothing: a fresh-input
  // trial must show assembled inputs SATISFY the declarations (valid), and
  // an exception trial must show a bad input is refused (invalid). Two
  // invalid trials can never mark a revision ready.
  if (input.kind === 'fresh' && input.expectedOutcome !== 'valid') fail('VALIDATION_FAILED', 'A fresh-input trial must expect valid: it proves the inputs satisfy the declarations')
  if (input.kind === 'exception' && input.expectedOutcome !== 'invalid') fail('VALIDATION_FAILED', 'An exception trial must expect invalid: it proves a bad input is refused')
  const raw = input.inputs === undefined ? {} : record(input.inputs)
  if (Object.keys(raw).length > 24) fail('VALIDATION_FAILED', 'Too many trial inputs')
  const inputs: TrialInput['inputs'] = {}
  for (const [key, v] of Object.entries(raw)) {
    safeName(key, 'trial input')
    if (!(v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 2000))) {
      fail('VALIDATION_FAILED', 'Trial inputs must be scalars')
    }
    if (typeof v === 'string' && SECRET_LOOKING.test(v)) fail('VALIDATION_FAILED', 'Trial input looks like a secret')
    inputs[key] = v as string | number | boolean | null
  }
  return {
    kind: input.kind, expectedOutcome: input.expectedOutcome,
    // Required, and stored with the trial: the expectation is written
    // before the trial runs, never fitted afterwards.
    expectedResult: text(input, 'expectedResult', 500)!, inputs,
  }
}

/** Assemble one step's input from bindings only. Missing input = invalid. */
export function assembleStepInput(step: TaughtStep, inputs: TrialInput['inputs'], localDate: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const b of step.inputBindings) {
    if (b.source.kind === 'literal') out[b.target] = b.source.value
    else if (b.source.kind === 'localDate') out[b.target] = localDate
    else {
      if (!(b.source.name in inputs)) fail('VALIDATION_FAILED', `Missing routine input ${b.source.name}`)
      out[b.target] = inputs[b.source.name]
    }
  }
  return out
}
