/**
 * Forge extension generator (universal generator, v6).
 *
 * A standalone MV3 browser extension — distinct from the module-nested
 * browserExtensions of v5. The MV3 manifest stays pure (no `integrity`
 * key is added — it must not risk breaking real browsers); digests ride
 * in the MPS product manifest's provenance instead.
 *
 * Deterministic: pure function of the draft + pin. No model, no
 * network, no randomness, no timestamps. No remote fetches anywhere:
 * the content script and popup never fetch, and dark-mode CSS forbids
 * @import and url().
 */
import {
  mpsFamilyId,
  FORGE_PRODUCT_SCHEMA,
  FORGE_PRODUCT_STANDARD,
  FORGE_PUBLISHER_DISPLAY_NAME,
  FORGE_PUBLISHER_ID,
  FORGE_PUBLISHER_WEBSITE,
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

const SHA256 = /^[0-9a-f]{64}$/

function productManifestFor(input: ForgeDraftInput, manifestSha256: string, files: ForgeGeneratedFile[]): Record<string, unknown> {
  const {moduleId, version, name, description} = input
  const product: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    identity: {id: moduleId, kind: 'extension', version, displayName: {default: name}, slug: moduleId.split('.').at(-1), description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: input.sourceRepository ?? 'modula-mod/modula-latest', commit: FORGE_TEMPLATE_SOURCE_COMMIT, manifestPath: 'manifest.json'},
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {
      channel: 'development',
      builder: 'forge-codegen',
      provenance: {
        manifestSha256,
        files: files.map(file => ({path: file.path, sha256: file.sha256, sizeBytes: file.bytes.length})),
      },
    },
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['web']},
    permissions: (input.browserPermissions ?? []).map(permission => ({id: permission, category: 'browser', required: true})),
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

function renderBackgroundSource(input: ForgeDraftInput): string {
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated extension background service worker: ${input.moduleId}.`)
  lines.push(` *`)
  lines.push(` * MV3, no remote fetches, no eval. Forge codegen output.`)
  lines.push(` */`)
  lines.push(`'use strict';`)
  lines.push(``)
  lines.push(`const STORAGE_KEY = ${JSON.stringify(input.storageKey ?? input.moduleId)};`)
  lines.push(``)
  if (input.template === 'cleaner') {
    const cleaner = input.cleaner!
    lines.push(`const TRACKING_PARAMS = ${JSON.stringify(cleaner.params)};`)
    lines.push(`const KEEP_PARAMS = ${JSON.stringify(cleaner.keepParams ?? [])};`)
    lines.push(``)
    lines.push(`function cleanUrl(raw) {`)
    lines.push(`  let url;`)
    lines.push(`  try { url = new URL(raw); } catch { return raw; }`)
    lines.push(`  for (const param of [...url.searchParams.keys()]) {`)
    lines.push(`    if (TRACKING_PARAMS.includes(param) && !KEEP_PARAMS.includes(param)) url.searchParams.delete(param);`)
    lines.push(`  }`)
    lines.push(`  return url.toString();`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`chrome.webNavigation.onBeforeNavigate.addListener((details) => {`)
    lines.push(`  if (details.frameId !== 0) return;`)
    lines.push(`  const cleaned = cleanUrl(details.url);`)
    lines.push(`  if (cleaned !== details.url) chrome.tabs.update(details.tabId, {url: cleaned});`)
    lines.push(`});`)
  } else if (input.template === 'dark-mode') {
    lines.push(`chrome.runtime.onInstalled.addListener(() => {`)
    lines.push(`  chrome.storage.local.set({[STORAGE_KEY]: {enabled: true}});`)
    lines.push(`});`)
  } else {
    lines.push(`chrome.runtime.onInstalled.addListener(() => {`)
    lines.push(`  chrome.storage.local.set({[STORAGE_KEY]: {}});`)
    lines.push(`});`)
  }
  lines.push(``)
  lines.push(`chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {`)
  lines.push(`  if (message && message.type === 'ping') sendResponse({ok: true});`)
  lines.push(`  return false;`)
  lines.push(`});`)
  return lines.join('\n')
}

function renderContentSource(input: ForgeDraftInput): string {
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated extension content script: ${input.moduleId}.`)
  lines.push(` *`)
  lines.push(` * Runs on the declared matches only. No remote fetches, no eval.`)
  lines.push(` */`)
  lines.push(`'use strict';`)
  lines.push(`(function () {`)
  if (input.template === 'reader' && input.readerSpec) {
    lines.push(`  const FONT_SIZES = ${JSON.stringify(input.readerSpec.fontSizes)};`)
    lines.push(`  const THEMES = ${JSON.stringify(input.readerSpec.themes)};`)
    lines.push(`  let fontIndex = 1;`)
    lines.push(`  let themeIndex = 0;`)
    lines.push(`  function applyReader() {`)
    lines.push(`    const root = document.querySelector('article') || document.body;`)
    lines.push(`    if (!root) return;`)
    lines.push(`    root.style.fontSize = FONT_SIZES[fontIndex] + 'px';`)
    lines.push(`    root.style.lineHeight = '1.7';`)
    lines.push(`    root.dataset.readerTheme = THEMES[themeIndex];`)
    lines.push(`  }`)
    lines.push(`  chrome.runtime.onMessage.addListener((message) => {`)
    lines.push(`    if (message.type === 'reader-larger') { fontIndex = Math.min(FONT_SIZES.length - 1, fontIndex + 1); applyReader(); }`)
    lines.push(`    if (message.type === 'reader-smaller') { fontIndex = Math.max(0, fontIndex - 1); applyReader(); }`)
    lines.push(`    if (message.type === 'reader-theme') { themeIndex = (themeIndex + 1) % THEMES.length; applyReader(); }`)
    lines.push(`  });`)
    lines.push(`  applyReader();`)
  } else if (input.template === 'dark-mode' && input.darkMode) {
    lines.push(`  const style = document.createElement('style');`)
    lines.push(`  style.textContent = ${JSON.stringify(input.darkMode.css)};`)
    lines.push(`  document.documentElement.appendChild(style);`)
  } else if (input.css) {
    lines.push(`  const style = document.createElement('style');`)
    lines.push(`  style.textContent = ${JSON.stringify(input.css)};`)
    lines.push(`  document.documentElement.appendChild(style);`)
  }
  // Page actions (open_url / share_to_modula) are host actions declared
  // in the manifest; they execute nothing in the content script.
  lines.push(`})();`)
  return lines.join('\n')
}

function blockToHtml(block: ForgeDraftBlock): string {
  const label = block.label ?? ''
  const escaped = label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  switch (block.kind) {
    case 'heading':
      return `    <h1>${escaped}</h1>`
    case 'text':
      return `    <p>${escaped}</p>`
    case 'list':
      return `    <ul id="popup-list"></ul>`
    case 'form':
      return `    <form id="popup-form"><input id="popup-input" type="text" placeholder="${escaped}" /><button type="submit">Save</button></form>`
    case 'button':
      return `    <button id="popup-action" type="button">${escaped || 'Continue'}</button>`
    default:
      return `    <p>${escaped}</p>`
  }
}

function renderPopupHtml(input: ForgeDraftInput): string {
  const blocks = input.popup?.blocks ?? []
  const lines: string[] = []
  lines.push(`<!doctype html>`)
  lines.push(`<html>`)
  lines.push(`  <head>`)
  lines.push(`    <meta charset="utf-8" />`)
  lines.push(`    <title>${input.name.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</title>`)
  lines.push(`    <style>body { font-family: system-ui, sans-serif; width: 320px; padding: 12px; } input, button { font: inherit; } button { cursor: pointer; }</style>`)
  lines.push(`  </head>`)
  lines.push(`  <body>`)
  for (const block of blocks) lines.push(blockToHtml(block))
  lines.push(`    <script src="popup.js"></script>`)
  lines.push(`  </body>`)
  lines.push(`</html>`)
  return lines.join('\n')
}

function renderPopupSource(input: ForgeDraftInput): string {
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated extension popup: ${input.moduleId}.`)
  lines.push(` *`)
  lines.push(` * Local storage only, no remote fetches. Forge codegen output.`)
  lines.push(` */`)
  lines.push(`'use strict';`)
  lines.push(``)
  lines.push(`const STORAGE_KEY = ${JSON.stringify(input.storageKey ?? input.moduleId)};`)
  lines.push(``)
  if (input.template === 'password' && input.password) {
    const password = input.password
    lines.push(`const CHARSETS = {`)
    lines.push(`  lower: 'abcdefghijklmnopqrstuvwxyz',`)
    lines.push(`  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',`)
    lines.push(`  digits: '0123456789',`)
    lines.push(`  symbols: '!@#$%^&*()-_=+[]{};:,.<>?',`)
    lines.push(`};`)
    lines.push(`const ENABLED = ${JSON.stringify(password.charsets)};`)
    lines.push(`const MIN_LENGTH = ${password.minLength};`)
    lines.push(`const MAX_LENGTH = ${password.maxLength};`)
    lines.push(``)
    lines.push(`function generatePassword(length) {`)
    lines.push(`  const pool = ENABLED.map((name) => CHARSETS[name]).join('');`)
    lines.push(`  const bytes = new Uint8Array(length);`)
    lines.push(`  crypto.getRandomValues(bytes);`)
    lines.push(`  let out = '';`)
    lines.push(`  for (let i = 0; i < length; i++) out += pool[bytes[i] % pool.length];`)
    lines.push(`  for (const name of ENABLED) {`)
    lines.push(`    const set = CHARSETS[name];`)
    lines.push(`    if (![...out].some((ch) => set.includes(ch))) out = set[bytes[0] % set.length] + out.slice(1);`)
    lines.push(`  }`)
    lines.push(`  return out;`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`document.addEventListener('DOMContentLoaded', () => {`)
    lines.push(`  const input = document.querySelector('#popup-input');`)
    lines.push(`  const button = document.querySelector('#popup-action');`)
    lines.push(`  const form = document.querySelector('#popup-form');`)
    lines.push(`  const show = () => { if (input) input.value = generatePassword(Math.min(MAX_LENGTH, Math.max(MIN_LENGTH, 16))); };`)
    lines.push(`  if (button) button.addEventListener('click', show);`)
    lines.push(`  if (form) form.addEventListener('submit', (event) => { event.preventDefault(); show(); });`)
    lines.push(`  show();`)
    lines.push(`});`)
  } else if (input.template === 'notes') {
    lines.push(`document.addEventListener('DOMContentLoaded', () => {`)
    lines.push(`  const list = document.querySelector('#popup-list');`)
    lines.push(`  const form = document.querySelector('#popup-form');`)
    lines.push(`  const input = document.querySelector('#popup-input');`)
    lines.push(`  const render = (notes) => {`)
    lines.push(`    if (!list) return;`)
    lines.push(`    list.innerHTML = '';`)
    lines.push(`    for (const note of notes) {`)
    lines.push(`      const li = document.createElement('li');`)
    lines.push(`      li.textContent = String(note);`)
    lines.push(`      list.appendChild(li);`)
    lines.push(`    }`)
    lines.push(`  };`)
    lines.push(`  chrome.storage.local.get([STORAGE_KEY], (stored) => { render(Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : []); });`)
    lines.push(`  if (form) form.addEventListener('submit', (event) => {`)
    lines.push(`    event.preventDefault();`)
    lines.push(`    const value = input ? input.value.trim() : '';`)
    lines.push(`    if (!value) return;`)
    lines.push(`    chrome.storage.local.get([STORAGE_KEY], (stored) => {`)
    lines.push(`      const notes = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];`)
    lines.push(`      notes.push(value);`)
    lines.push(`      chrome.storage.local.set({[STORAGE_KEY]: notes}, () => { render(notes); if (input) input.value = ''; });`)
    lines.push(`    });`)
    lines.push(`  });`)
    lines.push(`});`)
  } else {
    lines.push(`document.addEventListener('DOMContentLoaded', () => {`)
    lines.push(`  chrome.storage.local.get([STORAGE_KEY], () => {});`)
    lines.push(`});`)
  }
  return lines.join('\n')
}

/**
 * Map a declared host pattern to its MV3 URL-pattern form. The draft
 * carries host patterns (the live registry validator's contract);
 * a real browser needs URL patterns in host_permissions and
 * content_scripts.matches.
 */
export function mv3MatchPattern(hostPattern: string): string {
  if (hostPattern === '*') return '*://*/*'
  if (hostPattern.startsWith('*.')) return `*://${hostPattern}/*`
  return `*://${hostPattern}/*`
}

export function generateForgeExtension(input: ForgeDraftInput): ForgeGeneratedContribution {
  const {moduleId, version, name, description} = input
  const template = input.template
  const hasPopup = input.popup !== undefined
  const manifest: Record<string, unknown> = {
    manifest_version: 3,
    name,
    version,
    description,
    contributionType: 'extension',
    permissions: [...(input.browserPermissions ?? [])],
    host_permissions: [...(input.matches ?? [])],
    ...(hasPopup ? {action: {default_popup: 'popup/popup.html', default_title: name}} : {}),
    background: {service_worker: 'background.js'},
    content_scripts: [
      {
        matches: [...(input.matches ?? [])],
        js: ['content.js'],
        ...(input.css !== undefined || (template === 'dark-mode' && input.darkMode) ? {css: ['content.css']} : {}),
        run_at: 'document_idle',
      },
    ],
    ...(input.blockRules !== undefined ? {declarative_net_request: {rule_resources: [{id: 'rules', enabled: true, path: 'rules.json'}]}} : {}),
    ...(input.family ? {family: {...input.family}} : {}),
    ...(input.bindings?.length ? {familyBindings: familyBindingsFor(input)} : {}),
    bindings: (input.bindings ?? []).map(binding => ({
      collection: binding.collection,
      mode: binding.mode,
      via: binding.via,
      ...(binding.functionId !== undefined ? {functionId: binding.functionId} : {}),
      ...(binding.actionId !== undefined ? {actionId: binding.actionId} : {}),
      capabilities: [...binding.capabilities],
    })),
    links: (input.links ?? []).map(link => ({
      target: link.target,
      route: link.route,
      label: link.label,
      deepLink: deepLinkFor(link.target, link.route, link.context),
      ...(link.context !== undefined ? {context: {...link.context}} : {}),
    })),
  }
  const files: ForgeGeneratedFile[] = []
  const addFile = (path: string, text: string): void => {
    const bytes = Buffer.from(text, 'utf8')
    files.push({path, bytes, sha256: sha256Hex(bytes)})
  }
  addFile('background.js', renderBackgroundSource(input))
  addFile('content.js', renderContentSource(input))
  if (input.css !== undefined) addFile('content.css', input.css)
  if (template === 'dark-mode' && input.darkMode) addFile('content.css', input.darkMode.css)
  if (input.blockRules !== undefined) {
    addFile('rules.json', JSON.stringify({rules: input.blockRules}, null, 2))
  }
  if (hasPopup) {
    addFile('popup/popup.html', renderPopupHtml(input))
    addFile('popup/popup.js', renderPopupSource(input))
  }
  const manifestSha256 = contributionManifestDigest(manifest)
  const productManifest = productManifestFor(input, manifestSha256, files)
  const productManifestBytes = Buffer.from(`${JSON.stringify(productManifest, null, 2)}\n`, 'utf8')
  const productManifestSha256 = sha256Hex(productManifestBytes)
  const packageJson: Record<string, unknown> = {
    name: `@modula-mod/${moduleId.split('.').at(-1)}`,
    version,
    private: true,
    description,
    main: 'background.js',
    license: 'MIT',
    modula: {manifest: './manifest.json'},
  }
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
    contributionType: 'extension',
  }
}

export function validateGeneratedExtension(input: ForgeDraftInput, generated: ForgeGeneratedContribution): ForgeValidationResult {
  const checks: Array<{id: string; name: string; passed: boolean; failures: string[]}> = []
  const check = (id: string, name: string, failures: string[]) => {
    checks.push({id, name, passed: failures.length === 0, failures})
  }
  {
    const failures: string[] = []
    if (generated.manifest.manifest_version !== 3) failures.push('Extension manifest_version must be 3')
    if (generated.manifest.name !== input.name) failures.push('Extension manifest name does not match the draft')
    if (generated.manifest.version !== input.version) failures.push('Extension manifest version does not match the draft')
    if ('integrity' in generated.manifest) failures.push('The MV3 manifest must stay pure (no integrity key)')
    const expectedMatches = [...(input.matches ?? [])]
    const hostPermissions = generated.manifest.host_permissions as unknown[] | undefined
    if (JSON.stringify(hostPermissions ?? null) !== JSON.stringify(expectedMatches)) {
      failures.push('Extension host_permissions do not match the draft matches (MV3 URL patterns, normalized at parse time)')
    }
    const contentScripts = generated.manifest.content_scripts as Array<{matches?: unknown}> | undefined
    if (JSON.stringify(contentScripts?.[0]?.matches ?? null) !== JSON.stringify(expectedMatches)) {
      failures.push('Extension content_scripts.matches do not match the draft matches (MV3 URL patterns, normalized at parse time)')
    }
    if (JSON.stringify(generated.manifest.permissions ?? null) !== JSON.stringify(input.browserPermissions ?? null)) {
      failures.push('Extension permissions do not match the draft browserPermissions')
    }
    for (const permission of input.browserPermissions ?? []) {
      if (!['activeTab', 'storage', 'scripting', 'contextMenus'].includes(permission)) {
        failures.push(`Extension permission '${permission}' is outside the MV3 allowlist`)
      }
    }
    if (input.popup !== undefined && !(generated.manifest.action as {default_popup?: unknown} | undefined)?.default_popup) {
      failures.push('Extension with a popup must declare action.default_popup')
    }
    check('extension-manifest', 'MV3 manifest shape', failures)
  }
  {
    const failures: string[] = []
    const product = generated.productManifest
    if (product.productStandard !== FORGE_PRODUCT_STANDARD) failures.push(`productStandard must be ${FORGE_PRODUCT_STANDARD}`)
    if (product.schema !== FORGE_PRODUCT_SCHEMA) failures.push(`product schema must be ${FORGE_PRODUCT_SCHEMA}`)
    if ((product.identity as {kind?: unknown} | undefined)?.kind !== 'extension') failures.push('Product manifest identity kind must be extension')
    const provenance = (product.release as {provenance?: {files?: Array<{path?: unknown; sha256?: unknown}>}} | undefined)?.provenance
    for (const file of generated.files) {
      const entry = (provenance?.files ?? []).find(candidate => candidate.path === file.path)
      if (!entry) failures.push(`Product manifest provenance is missing file ${file.path}`)
      else if (entry.sha256 !== file.sha256) failures.push(`Product manifest provenance sha256 for ${file.path} does not match`)
    }
    check('extension-product', 'MPS 1.0 product contract', failures)
  }
  {
    const failures: string[] = []
    const background = generated.files.find(file => file.path === 'background.js')
    const content = generated.files.find(file => file.path === 'content.js')
    if (!background) failures.push('Extension background.js is missing')
    if (!content) failures.push('Extension content.js is missing')
    for (const file of generated.files) {
      const text = file.bytes.toString('utf8')
      if (/fetch\s*\(|XMLHttpRequest|eval\s*\(|new Function\(/.test(text)) {
        failures.push(`Extension file ${file.path} must not contain fetch, XMLHttpRequest, eval or Function`)
      }
      if (file.path.endsWith('.css') && /@import|url\s*\(/i.test(text)) {
        failures.push(`Extension file ${file.path} must not contain @import or url()`)
      }
    }
    if (input.template === 'password' && input.password) {
      const popup = generated.files.find(file => file.path === 'popup/popup.js')
      if (!popup || !popup.bytes.toString('utf8').includes('crypto.getRandomValues')) {
        failures.push('Password extension popup must use crypto.getRandomValues')
      }
    }
    if (input.template === 'cleaner' && input.cleaner) {
      if (!background || !background.bytes.toString('utf8').includes('cleanUrl')) {
        failures.push('Cleaner extension background must include cleanUrl')
      }
    }
    if (input.template === 'dark-mode' && input.darkMode) {
      const css = generated.files.find(file => file.path === 'content.css')
      if (!css || css.bytes.toString('utf8') !== input.darkMode.css) {
        failures.push('Dark-mode extension content.css must match the draft css')
      }
    }
    const again = generateForgeExtension(input)
    if (again.packageSha256 !== generated.packageSha256) {
      failures.push(`Package hash is not stable across generations (${generated.packageSha256} vs ${again.packageSha256})`)
    }
    if (!SHA256.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    check('extension-generated-tests', 'Generated-extension tests (source survival, determinism)', failures)
  }
  {
    const failures = validateFamilyMemberSelf(familyMemberFromDraft(input))
    check('family-links', 'Family links (self checks)', failures)
  }
  return {passed: checks.every(c => c.passed), checks, packageSha256: generated.packageSha256}
}
