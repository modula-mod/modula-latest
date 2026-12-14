#!/usr/bin/env node
// Static tier export: signed manifest + plain identity card for shared
// hosting. This is NOT a node: no accounts, database, worker or federation.
// Private keys and env files are never copied.
import {mkdirSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
const [nodeDir, outDir] = process.argv.slice(2)
if (!nodeDir || !outDir) { console.error('usage: static-identity.mjs <node-dir> <out-dir>'); process.exit(1) }
const manifest = JSON.parse(readFileSync(join(resolve(nodeDir), 'node-manifest.json'), 'utf8'))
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
