#!/usr/bin/env node
// Static tier export: signed manifest + plain identity card for shared
// hosting. This is NOT a node: no accounts, database, worker or federation.
// Private keys and env files are never copied.
import {existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, copyFileSync} from 'node:fs'
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {pathToFileURL} from 'node:url'

// True when child is parent itself or sits inside it. path.relative keeps
// this root-correct: a prefix test would build a double separator for the
// filesystem root and fail to see root as an ancestor of anything, and it
// would also mistake a sibling sharing a name prefix for a child.
function sameOrInside(child, parent) {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

// The export must never be the node directory or contain it (root included),
// and inside the node only the default static/ directory, resolved as
// itself, is allowed. Every other subdirectory is refused: keys/ holds the
// private keys, so exporting beside them and uploading that directory would
// upload exactly what this script promises is absent. The sole caller,
// node.sh static, defaults to that static/ directory or passes an operator
// argument, which stays free anywhere outside the node.
export function isExportDestinationRefused(nodePath, outPath) {
  if (sameOrInside(nodePath, outPath)) return true
  return sameOrInside(outPath, nodePath) && outPath !== join(nodePath, 'static')
}

// Resolve symlinks in the part of a path that exists, then re-attach the
// rest, so a not-yet-created child of a link into the node is still seen
// as inside the node rather than judged by its spelling alone.
function canonical(path) {
  let existing = resolve(path)
  const rest = []
  while (!existsSync(existing)) {
    rest.unshift(basename(existing))
    const parent = dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  return join(realpathSync(existing), ...rest)
}

function main() {
  const [nodeDir, outDir] = process.argv.slice(2)
  if (!nodeDir || !outDir) { console.error('usage: static-identity.mjs <node-dir> <out-dir>'); process.exit(1) }
  const manifest = JSON.parse(readFileSync(join(resolve(nodeDir), 'node-manifest.json'), 'utf8'))
  // Fail closed before writing anything: an identity card must never be
  // exported from an empty or incomplete manifest (it would claim a signed
  // manifest while showing undefined fields). This checks shape, not the
  // signature itself; verification belongs to the directory/peer checks.
  const required = ['short_name', 'node_id', 'digest', 'signature', 'expires_at']
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest) ||
      required.some((field) => typeof manifest[field] !== 'string' || manifest[field].length === 0) ||
      typeof manifest.local_proof !== 'boolean') {
    console.error('static-identity: node-manifest.json is incomplete; refusing to export an identity card from it')
    process.exit(1)
  }
  const nodePath = realpathSync(resolve(nodeDir))
  const outPath = canonical(outDir)
  if (isExportDestinationRefused(nodePath, outPath)) {
    console.error('static-identity: export directory must not be the node directory, contain it, or sit inside it anywhere but the default static directory; keys and env files live there')
    process.exit(1)
  }
  mkdirSync(outPath, {recursive: true})
  copyFileSync(join(nodePath, 'node-manifest.json'), join(outPath, 'node-manifest.json'))
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
  writeFileSync(join(outPath, 'index.html'), `<!doctype html>
<meta charset="utf-8"><title>${esc(manifest.short_name)} — GreenField identity</title>
<h1>${esc(manifest.short_name)}</h1>
<p>Static GreenField identity card. This page is not a running node and holds no accounts or private data.</p>
<dl><dt>Node</dt><dd>${esc(manifest.node_id)}</dd>
<dt>Manifest digest</dt><dd>${esc(manifest.digest)}</dd>
<dt>Expires</dt><dd>${esc(manifest.expires_at)}</dd>
<dt>Local proof</dt><dd>${manifest.local_proof ? 'yes, certification-ineligible' : 'no'}</dd></dl>
<p><a href="node-manifest.json">Signed manifest (JSON)</a></p>
`)
  console.log('Static identity exported to ' + outPath + ' (manifest + index.html, no keys)')
}

if (process.argv[1] && existsSync(resolve(process.argv[1])) &&
    import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  main()
}
