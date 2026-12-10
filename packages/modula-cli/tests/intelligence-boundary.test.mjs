import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const execFileAsync = promisify(execFile)
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const canonical =
  'GAIA proposes · AKI verifies · Governor authorises · MAR/Modula Runtime executes through the revalidating Command Layer · Ledger remembers'
const superseded = [
  'GAIA executes',
  'Governor controls',
  'Executes user-facing plans',
  'Controls goals',
]

async function runCli(args) {
  const {stdout} = await execFileAsync(process.execPath, [cliPath, ...args])
  return stdout
}

function assertNoSuperseded(text) {
  for (const phrase of superseded) {
    assert.ok(!text.includes(phrase), `superseded phrase still present: ${phrase}`)
  }
}

test('doctor checklist states the canonical intelligence boundary', async () => {
  const text = await runCli(['doctor'])
  for (const line of [
    '[x] GAIA proposes',
    '[x] AKI verifies',
    '[x] Governor authorises',
    '[x] MAR/Modula Runtime executes through the revalidating Command Layer',
    '[x] Ledger remembers',
  ]) {
    assert.ok(text.includes(line), `missing checklist line: ${line}`)
  }
  assertNoSuperseded(text)
})

test('intelligence layers state who proposes, verifies, authorises and executes', async () => {
  const text = await runCli(['intelligence', 'layers'])
  assert.ok(text.includes(canonical))
  assert.ok(text.includes('Proposes plans and actions. It does not execute them.'))
  assert.ok(text.includes('Artificial Knowledge Incubator'))
  assert.ok(text.includes('never overrides an'))
  assert.ok(text.includes('revalidating'))
  assertNoSuperseded(text)
})
