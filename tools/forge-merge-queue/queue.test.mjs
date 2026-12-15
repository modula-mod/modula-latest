import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {runQueue, validateQueue} from './queue.mjs'

function fixture() {
  const repo = mkdtempSync(join(tmpdir(), 'merge-queue-test-'))
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8'}).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Queue Test')
  git('config', 'user.email', 'queue@modula.invalid')
  writeFileSync(join(repo, 'shared.txt'), 'base\n')
  git('add', '-A'); git('commit', '-qm', 'base')
  const branch = (name, file, body) => {
    git('switch', '-qc', name, 'main')
    writeFileSync(join(repo, file), body)
    git('add', '-A'); git('commit', '-qm', name)
    git('switch', '-q', 'main')
  }
  branch('feat/a', 'a.txt', 'a\n')
  branch('feat/b', 'b.txt', 'b\n')
  branch('feat/clash-a', 'shared.txt', 'clash a\n')
  branch('feat/clash-b', 'shared.txt', 'clash b\n')
  branch('feat/broken', 'broken.txt', 'BROKEN\n')
  return {repo, git}
}

test('validateQueue refuses duplicates and option-like refs', () => {
  assert.throws(() => validateQueue([]))
  assert.throws(() => validateQueue([{id: 'x', ref: 'a'}, {id: 'x', ref: 'b'}]))
  assert.throws(() => validateQueue([{id: 'x', ref: '--upload-pack=touch'}]))
})

test('the combination is exact, conflicts leave with a reason, and nothing merges', () => {
  const {repo, git} = fixture()
  try {
    const mainBefore = git('rev-parse', 'main')
    const refsBefore = git('for-each-ref', '--format=%(refname) %(objectname)')
    const result = runQueue({
      repo, base: 'main',
      queue: [
        {id: 'a', ref: 'feat/a'},
        {id: 'clash-a', ref: 'feat/clash-a'},
        {id: 'clash-b', ref: 'feat/clash-b'},
        {id: 'gone', ref: 'feat/does-not-exist'},
        {id: 'b', ref: 'feat/b'},
      ],
    })
    assert.deepEqual(result.accepted.map(entry => entry.id), ['a', 'clash-a', 'b'])
    assert.deepEqual(result.removed.map(entry => [entry.id, entry.reason]),
      [['clash-b', 'conflict'], ['gone', 'ref-not-found']])
    assert.ok(result.removed[0].conflicts.includes('shared.txt'))
    // Later entries were rebuilt without the removed one, and the named
    // tree really holds the combination that was checked.
    const files = git('ls-tree', '--name-only', result.combinedTree).split('\n')
    assert.deepEqual(files.sort(), ['a.txt', 'b.txt', 'shared.txt'])
    assert.equal(git('show', `${result.combinedTree}:shared.txt`), 'clash a')
    assert.equal(result.merged, false)
    assert.equal(result.pushed, false)
    assert.equal(result.concurrency, 1)
    // No ref moved, no ref was created, main is untouched.
    assert.equal(git('rev-parse', 'main'), mainBefore)
    assert.equal(git('for-each-ref', '--format=%(refname) %(objectname)'), refsBefore)
    // The snapshot is single-parent: evidence, not a merge commit.
    assert.equal(git('rev-list', '--parents', '-n', '1', result.combinedHead).split(' ').length, 2)
  } finally {
    rmSync(repo, {recursive: true, force: true})
  }
})

test('a failing check removes that change and rebuilds the rest', () => {
  const {repo, git} = fixture()
  try {
    const result = runQueue({
      repo, base: 'main',
      queue: [{id: 'a', ref: 'feat/a'}, {id: 'broken', ref: 'feat/broken'}, {id: 'b', ref: 'feat/b'}],
      check: 'test ! -f broken.txt',
      timeoutMs: 30_000,
    })
    assert.deepEqual(result.accepted.map(entry => entry.id), ['a', 'b'])
    assert.deepEqual(result.removed.map(entry => [entry.id, entry.reason]), [['broken', 'check-failed']])
    assert.ok(!git('ls-tree', '--name-only', result.combinedTree).includes('broken.txt'))
  } finally {
    rmSync(repo, {recursive: true, force: true})
  }
})

test('the tool contains no merge, push or ref-moving git command', () => {
  const source = readFileSync(new URL('./queue.mjs', import.meta.url), 'utf8')
  for (const banned of ["'merge'", "'push'", "'update-ref'", "'branch'", "'checkout'", "'switch'", "'fetch'"]) {
    assert.ok(!source.includes(banned), `banned git command present: ${banned}`)
  }
})
