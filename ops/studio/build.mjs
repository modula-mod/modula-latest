// Run offline against the approved generator checkout. Only the output
// directory is mounted read-only in the API. No request runs Metro or npm.
import {execFileSync} from 'node:child_process'
import {copyFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {resolve, join} from 'node:path'
import {pathToFileURL} from 'node:url'

const pin = '65cbb22ebc985bdaa799f3954f13b26b7d438e0f'
if (process.argv.length !== 6) throw Error('Expected generator checkout, fresh destination, reviewed package lock and playwright-core directory')
const generator = resolve(process.argv[2])
const output = resolve(process.argv[3])
const run = (cwd, bin, ...args) => execFileSync(bin, args, {cwd, stdio: 'inherit'})
const git = (...args) => execFileSync('git', args, {cwd: generator, encoding: 'utf8'}).trim()
if (git('rev-parse', 'HEAD') !== pin || git('status', '--porcelain')) throw Error('Expected clean approved generator revision ' + pin)
const {createModule, normalizeConfig} = await import(pathToFileURL(join(generator, 'packages/generator-core/dist/index.js')))
const root = join(output, 'source')
const cfg = normalizeConfig({name: 'Studio Checklist', moduleId: 'digital.modula.studio-checklist', publisher: 'modula',
  contributionType: 'module', template: 'react-native', targetDir: root})
const created = createModule(cfg)
if (!created.result) throw new Error(created.diagnostics.map(d => d.message).join('\n'))
copyFileSync(new URL('./checklist.tsx.in', import.meta.url), join(root, 'frontend/react-native/src/index.tsx'))
writeFileSync(join(root, 'frontend/react-native/src/messages.ts'), 'export const reset = "Start again"\n')
copyFileSync(resolve(process.argv[4]), join(root, 'package-lock.json'))
run(root, 'npm', 'ci', '--no-audit', '--no-fund', '--ignore-scripts')
run(root, 'npm', 'run', 'typecheck')
run(generator, 'node', 'packages/cli/bin/modula.mjs', 'build', root)
const raw = JSON.parse(readFileSync(join(root, 'dist/modula.product.json'), 'utf8'))
const files = Object.fromEntries(raw.frontend.reactNative.files.map(({path}) => [path, readFileSync(join(root, path)).toString('base64')]))
// Capture the real, content-independent Help screen in a temporary host.
// Run with a dedicated offline build user, never in the API process.
const {chromium} = await import(pathToFileURL(resolve(process.argv[5], 'index.mjs')))
const browser = await chromium.launch()
try {
  const page = await browser.newPage({viewport: {width: 390, height: 480}, deviceScaleFactor: 2})
  await page.route('**/*', route => route.abort())
  await page.setContent('<main id="root"></main>')
  const host = join(root, 'host.tsx')
  writeFileSync(host, `import {AppRegistry} from 'react-native'
import './frontend/react-native/src/web-entry'
AppRegistry.runApplication('ModulaContributionRoot', {rootTag: document.getElementById('root')})`)
  const esbuild = await import(pathToFileURL(join(root, 'node_modules/esbuild/lib/main.js')))
  const result = await esbuild.build({absWorkingDir: root, entryPoints: [host], bundle: true, write: false, minify: true,
    alias: {'react-native': 'react-native-web'}, jsx: 'automatic', define: {__DEV__: 'false', 'process.env.NODE_ENV': '"production"'}})
  const demo = encodeURIComponent(JSON.stringify({title: 'Checklist', items: ['Review the package']}))
  await page.addScriptTag({content: result.outputFiles[0].text.replace('MODULA_STUDIO_CHECKLIST_1', demo)})
  await page.getByText('Review the package').click()
  await page.getByText(/1 of 1 complete/).waitFor()
  await page.getByText('How to use').click()
  await page.getByText('Using your checklist').waitFor()
  files['assets/help.png'] = (await page.screenshot()).toString('base64')
  await page.getByText('Back to list').click()
  await page.getByText('Start again').click()
  await page.getByText(/0 of 1 complete/).waitFor()
} finally { await browser.close() }
for (const [name, size] of [['icon', '512x512'], ['cover', '1200x630']]) {
  const dest = join(output, name + '.png')
  run(root, 'convert', '-background', 'none', new URL('./checklist.svg', import.meta.url).pathname, '-resize', size,
    '-gravity', 'center', '-background', '#16392d', '-extent', size, '-strip', 'PNG24:' + dest)
  files['assets/' + name + '.png'] = readFileSync(dest).toString('base64')
}
files.LICENSE = readFileSync(join(root, 'LICENSE')).toString('base64')
const bytes = JSON.stringify({pin, raw, files})
mkdirSync(join(output, 'template'), {recursive: true})
writeFileSync(join(output, 'template/checklist.json'), bytes)
console.log('MODULA_STUDIO_TEMPLATE_SHA256=' + createHash('sha256').update(bytes).digest('hex'))
