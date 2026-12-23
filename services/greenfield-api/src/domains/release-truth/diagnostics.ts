import {createHash} from 'node:crypto'

/**
 * Find 473 — a real crawl of what Modula can inspect today: the declared
 * surface stored in a Forge draft (and its generated manifest, when one
 * exists). This deliberately does NOT execute product code, create an
 * account, use a password, make a purchase or claim to have run a device.
 * The images are labelled declared-surface renders, never device
 * screenshots. Runtime crashes, performance and true device screenshots
 * remain a device-lab job; saying so is part of every result.
 */

export type DiagnosticFinding = {
  id: string
  severity: 'error' | 'warning' | 'info'
  path: string
  message: string
}

export type DiagnosticSnapshot = {
  id: string
  title: string
  captureKind: 'declared-surface-render'
  deviceScreenshot: false
  syntheticIdentity: 'Synthetic tester A (no account, no credentials)'
  svg: string
}

const SECTION_KEYS = [
  'blocks', 'dashboard', 'opening', 'tabs', 'widgets', 'panels', 'cards',
  'items', 'glance', 'composer', 'utility', 'game', 'popup', 'screens',
  'views', 'routes', 'actions', 'collections', 'newsroom', 'effects',
  'extensionPoints', 'pageActions',
] as const

const INTERACTIVE = /(button|action|link|toggle|switch|input|field|picker|menu|tab|control|checkbox|radio|slider)/i
const IMAGE = /(image|photo|picture|icon|artwork|media)/i
const MAX_NODES = 2000
const MAX_DEPTH = 14
const MAX_FINDINGS = 200
/** Every visited value counts, primitives included, so a huge flat array cannot walk unbounded. */
const MAX_VALUES = 20000
/** Fingerprint budget: exact below it, an honest refusal above it -- never a truncated hash. */
const MAX_CANONICAL_VALUES = 100000
const MAX_CANONICAL_CHARS = 8_000_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function firstText(node: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = textOf(node[key])
    if (value) return value
  }
  return null
}

export function canonicalJson(value: unknown, budget = {values: 0, chars: 0}): string {
  budget.values += 1
  if (typeof value === 'string') budget.chars += value.length
  if (budget.values > MAX_CANONICAL_VALUES || budget.chars > MAX_CANONICAL_CHARS) {
    throw Object.assign(new Error('This draft is too large to diagnose exactly; split or trim it first'), {code: 'VALIDATION_FAILED'})
  }
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, budget)).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key], budget)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function draftFingerprint(draft: unknown, manifest: unknown): string {
  return createHash('sha256').update(canonicalJson({draft, manifest: manifest ?? null})).digest('hex')
}

export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function hexRgb(value: unknown): [number, number, number] | null {
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^#([0-9a-f]{6})$/i)
  if (!match) return null
  const n = Number.parseInt(match[1] as string, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

export function contrastRatio(foreground: unknown, background: unknown): number | null {
  const fg = hexRgb(foreground)
  const bg = hexRgb(background)
  if (!fg || !bg) return null
  const first = luminance(fg)
  const second = luminance(bg)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

function collectLines(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length >= 8 || depth > 6) return out
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 200)) { if (out.length >= 8) break; collectLines(item, out, depth + 1) }
    return out
  }
  if (!isRecord(value)) return out
  const line = firstText(value, ['title', 'label', 'name', 'heading', 'text', 'description', 'placeholder'])
  if (line && !out.includes(line)) out.push(line.slice(0, 90))
  for (const [key, child] of Object.entries(value)) {
    if (out.length >= 8) break
    if (/(password|secret|token|credential|privateKey)/i.test(key)) continue
    collectLines(child, out, depth + 1)
  }
  return out
}

function renderSnapshot(id: string, title: string, value: unknown): DiagnosticSnapshot {
  const lines = collectLines(value)
  const rows = (lines.length ? lines : ['No declared text in this section'])
    .map((line, index) => `<text x="24" y="${116 + index * 34}" font-family="system-ui,sans-serif" font-size="17" fill="#1c1c1e">${escapeXml(line)}</text>`)
    .join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="390" height="520" viewBox="0 0 390 520" role="img" aria-label="${escapeXml(title)} declared surface render">`
    + '<rect width="390" height="520" rx="28" fill="#f6f6f8"/>'
    + `<text x="24" y="48" font-family="system-ui,sans-serif" font-size="24" font-weight="700" fill="#111114">${escapeXml(title.slice(0, 42))}</text>`
    + '<text x="24" y="78" font-family="system-ui,sans-serif" font-size="12" fill="#5b5b62">Declared-surface render · not a device screenshot</text>'
    + rows
    + '<text x="24" y="492" font-family="system-ui,sans-serif" font-size="11" fill="#5b5b62">Synthetic tester A · seed labels only · no account</text></svg>'
  return {
    id,
    title,
    captureKind: 'declared-surface-render',
    deviceScreenshot: false,
    syntheticIdentity: 'Synthetic tester A (no account, no credentials)',
    svg,
  }
}

export function diagnoseDeclaredSurface(draftInput: unknown, manifestInput?: unknown) {
  const draft = isRecord(draftInput) ? draftInput : {}
  const findings: DiagnosticFinding[] = []
  const seenIds = new Map<string, string>()
  let nodesVisited = 0
  let valuesVisited = 0
  let textNodes = 0
  let interactiveNodes = 0
  let imageNodes = 0
  let truncated = false

  const add = (finding: DiagnosticFinding) => {
    if (findings.length < MAX_FINDINGS) findings.push(finding)
  }

  const visit = (value: unknown, path: string, depth: number): void => {
    valuesVisited += 1
    if (nodesVisited >= MAX_NODES || valuesVisited > MAX_VALUES || depth > MAX_DEPTH) {
      truncated = true
      return
    }
    if (Array.isArray(value)) {
      if (value.length === 0 && SECTION_KEYS.some(key => path.endsWith(`.${key}`))) {
        add({id: 'blank-declared-section', severity: 'warning', path, message: 'This declared section is empty, so it may present as a blank surface.'})
      }
      for (const [index, item] of value.entries()) {
        if (valuesVisited > MAX_VALUES || nodesVisited >= MAX_NODES) { truncated = true; break }
        visit(item, `${path}[${index}]`, depth + 1)
      }
      return
    }
    if (!isRecord(value)) return
    nodesVisited += 1

    const kind = firstText(value, ['type', 'kind', 'component', 'role', 'template']) ?? ''
    const accessibleName = firstText(value, [
      'accessibilityLabel', 'ariaLabel', 'label', 'title', 'name', 'heading', 'text', 'placeholder',
    ])
    if (accessibleName) textNodes += 1

    const id = firstText(value, ['id', 'key', 'slug'])
    if (id) {
      const scopedId = `${path.split('.')[0]}:${id}`
      const previous = seenIds.get(scopedId)
      if (previous && previous !== path) {
        add({id: 'duplicate-declared-id', severity: 'warning', path, message: `Identifier "${id.slice(0, 80)}" is also declared at ${previous}; navigation and assistive technology may not be able to tell them apart.`})
      } else {
        seenIds.set(scopedId, path)
      }
    }

    const interactive = INTERACTIVE.test(kind) || 'action' in value || 'onTap' in value || 'onPress' in value || 'href' in value
    if (interactive) {
      interactiveNodes += 1
      if (!accessibleName) {
        add({id: 'missing-accessible-name', severity: 'error', path, message: 'An interactive element has no label, title or accessibility label.'})
      }
      for (const key of ['height', 'heightPt', 'frameHeightPt', 'touchTargetHeight', 'width', 'widthPt', 'touchTargetWidth']) {
        const size = value[key]
        if (typeof size === 'number' && size > 0 && size < 44) {
          add({id: 'small-touch-target', severity: 'warning', path: `${path}.${key}`, message: `Declared ${key} is ${size}pt, below the 44pt touch-target guidance.`})
        }
      }
    }

    const image = IMAGE.test(kind) || 'imageUrl' in value || 'image' in value || 'artwork' in value
    if (image) {
      imageNodes += 1
      const alt = firstText(value, ['alt', 'altText', 'accessibilityLabel', 'ariaLabel'])
      if (!alt && value.decorative !== true) {
        add({id: 'image-missing-alt-text', severity: 'warning', path, message: 'An image has no alternative text and is not declared decorative.'})
      }
    }

    for (const key of ['title', 'label', 'name', 'heading', 'text', 'description', 'placeholder']) {
      const text = textOf(value[key])
      if (!text) continue
      const longest = Math.max(...text.split(/\s+/).map(word => word.length), 0)
      if (longest > 32 || ((key === 'title' || key === 'label' || key === 'heading') && text.length > 90)) {
        add({id: 'text-overflow-risk', severity: 'warning', path: `${path}.${key}`, message: 'This text is long or contains a long unbroken word; check it at the largest text size on a narrow device.'})
      }
    }

    const ratio = contrastRatio(
      value.color ?? value.foregroundColor ?? value.textColor,
      value.backgroundColor ?? value.background ?? value.surfaceColor,
    )
    if (ratio !== null && ratio < 4.5) {
      add({id: 'low-declared-contrast', severity: 'warning', path, message: `Declared text/background contrast is ${ratio.toFixed(2)}:1, below 4.5:1 for ordinary text.`})
    }

    for (const [key, child] of Object.entries(value)) {
      // Never crawl credential-shaped declarations into findings or renders.
      if (/(password|secret|token|credential|privateKey)/i.test(key)) continue
      visit(child, `${path}.${key}`, depth + 1)
    }
  }

  visit(draft, 'draft', 0)
  if (isRecord(manifestInput)) visit(manifestInput, 'manifest', 0)

  const sections = SECTION_KEYS.filter(key => key in draft && draft[key] !== undefined && draft[key] !== null)
  if (sections.length === 0) {
    add({id: 'no-declared-surface', severity: 'info', path: 'draft', message: 'No declared user-facing section was found to crawl. A server-only contribution may legitimately have none.'})
  }
  if (!isRecord(manifestInput)) {
    add({id: 'manifest-not-generated', severity: 'info', path: 'manifest', message: 'No generated manifest was stored yet, so only the draft declaration was crawled.'})
  }

  const productTitle = firstText(draft, ['name', 'title']) ?? 'Forge draft'
  const snapshots = [
    renderSnapshot('overview', productTitle, {title: productTitle, description: draft.description, sections: sections.map(key => ({title: key}))}),
    ...sections.slice(0, 11).map(key => renderSnapshot(key, `${productTitle} · ${key}`, draft[key])),
  ]

  return {
    diagnosticNotApproval: true as const,
    certified: false as const,
    runtimeExecuted: false as const,
    deviceScreenshotsCaptured: false as const,
    syntheticIdentity: 'synthetic-tester-a' as const,
    findings,
    snapshots,
    coverage: {
      sections,
      nodesVisited,
      textNodes,
      interactiveNodes,
      imageNodes,
      manifestIncluded: isRecord(manifestInput),
      truncated,
      limits: {maxNodes: MAX_NODES, maxValues: MAX_VALUES, maxDepth: MAX_DEPTH, maxFindings: MAX_FINDINGS},
    },
    limitations: [
      'Static crawl of the declared draft and generated manifest only; product code was not executed.',
      'Renders show declared text and structure. They are not device screenshots.',
      'Crashes, blank runtime screens, performance, gestures and real assistive-technology behaviour were not observed and need a device lab or a physical device.',
      'A synthetic label was used. No account, password, purchase, advertisement or real user data was involved.',
      'This diagnostic is not approval, certification, signing or permission to publish.',
    ],
  }
}
