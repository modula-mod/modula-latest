#!/usr/bin/env node
// Static tier export: signed manifest + plain identity card for shared
// hosting. This is NOT a node: no accounts, database, worker or federation.
// Private keys and env files are never copied.
import {existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, copyFileSync} from 'node:fs'
import {join, resolve, sep} from 'node:path'
const [nodeDir, outDir] = process.argv.slice(2)
if (!nodeDir || !outDir) { console.error('usage: static-identity.mjs <node-dir> <out-dir>'); process.exit(1) }
const manifest = JSON.parse(readFileSync(join(resolve(nodeDir), 'node-manifest.json'), 'utf8'))
// Fail closed before writing anything: an identity card must never be
// exported from an empty or incomplete manifest (it would claim a signed
// manifest while showing undefined fields), and the export directory must
// never be the node directory or an ancestor of it, or uploading the
// export would upload the keys and env files it promises are absent.
// A subdirectory of the node (the default static/) stays allowed: it
// holds only the two exported files. This checks shape, not the
// signature itself; verification belongs to the directory/peer checks.
const required = ['short_name', 'node_id', 'digest', 'signature', 'expires_at']
if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest) ||
    required.some((field) => typeof manifest[field] !== 'string' || manifest[field].length === 0) ||
    typeof manifest.local_proof !== 'boolean') {
  console.error('static-identity: node-manifest.json is incomplete; refusing to export an identity card from it')
  process.exit(1)
}
const nodePath = realpathSync(resolve(nodeDir))
const outPath = existsSync(resolve(outDir)) ? realpathSync(resolve(outDir)) : resolve(outDir)
if (outPath === nodePath || nodePath.startsWith(outPath + sep)) {
  console.error('static-identity: export directory must not be the node directory or contain it; keys and env files live there')
  process.exit(1)
}
mkdirSync(resolve(outDir), {recursive: true})
copyFileSync(join(resolve(nodeDir), 'node-manifest.json'), join(resolve(outDir), 'node-manifest.json'))
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
writeFileSync(join(resolve(outDir), 'index.html'), `<!doctype html>
<meta charset="utf-8"><title>${esc(manifest.short_name)} — GreenField identity</title>
<h1>${esc(manifest.short_name)}</h1>
<p>Static GreenField identity card. This page is not a running node and holds no accounts or private data.</p>
<dl><dt>Node</dt><dd>${esc(manifest.node_id)}</dd>
<dt>Manifest digest</dt><dd>${esc(manifest.digest)}</dd>
<dt>Expires</dt><dd>${esc(manifest.expires_at)}</dd>
<dt>Local proof</dt><dd>${manifest.local_proof ? 'yes, certification-ineligible' : 'no'}</dd></dl>
<p><a href="node-manifest.json">Signed manifest (JSON)</a></p>
`)
console.log('Static identity exported to ' + resolve(outDir) + ' (manifest + index.html, no keys)')
