import assert from 'node:assert/strict'
import test from 'node:test'

import {callGreenfieldTool} from '../dist/index.js'

const canonical =
  'GAIA proposes · AKI verifies · Governor authorises · MAR/Modula Runtime executes through the revalidating Command Layer · Ledger remembers'
const superseded = ['GAIA executes', 'Governor controls', 'user-visible execution']

function callJson(name) {
  const result = callGreenfieldTool(name)
  assert.equal(result.isError, undefined)
  return JSON.parse(result.content[0].text)
}

function assertNoSuperseded(value) {
  const text = JSON.stringify(value)
  for (const phrase of superseded) {
    assert.ok(!text.includes(phrase), `superseded phrase still present: ${phrase}`)
  }
}

test('doctor returns the canonical intelligence boundary', () => {
  const doctor = callJson('greenfield.doctor')
  assert.equal(doctor.intelligence.model, canonical)
  assertNoSuperseded(doctor)
})

test('intelligence layers keep execution with MAR and label the Claims Graph honestly', () => {
  const layers = callJson('greenfield.intelligence.layers')
  assert.equal(layers.model, canonical)
  const byName = new Map(layers.layers.map((layer) => [layer.name, layer.role]))
  assert.match(byName.get('GAIA'), /does not execute/)
  assert.match(byName.get('AKI'), /Artificial Knowledge Incubator/)
  assert.match(byName.get('Governor'), /never overrides an AKI rejection/)
  assert.match(
    byName.get('MAR/Modula Runtime'),
    /Executes authorised, registered commands through the revalidating Command Layer/,
  )
  assert.match(byName.get('Command Layer'), /^Revalidates authorised commands/)
  assert.match(byName.get('Claims Graph'), /flag-gated off by default/)
  assert.match(byName.get('Claims Graph'), /Platform and public knowledge remain future work/)
  assertNoSuperseded(layers)
})
