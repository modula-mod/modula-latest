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
  // Stacked pair: stack-c is a direct descendant of stack-a, changing
  // the same line again. Landing a then c is clean in real git.
  git('switch', '-qc', 'feat/stack-a', 'main')
  writeFileSync(join(repo, 'shared.txt'), 'a\n')
  git('add', '-A'); git('commit', '-qm', 'stack a')
  git('switch', '-qc', 'feat/stack-c')
  writeFileSync(join(repo, 'shared.txt'), 'c\n')
  git('add', '-A'); git('commit', '-qm', 'stack c')
  git('switch', '-q', 'main')
  // An entry can introduce export-ignore; the checked tree must still
  // be the exact combined tree, secret.txt included.
  git('switch', '-qc', 'feat/ignored', 'main')
  writeFileSync(join(repo, '.gitattributes'), 'secret.txt export-ignore\n')
  writeFileSync(join(repo, 'secret.txt'), 'present\n')
  git('add', '-A'); git('commit', '-qm', 'ignored')
  git('switch', '-q', 'main')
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
    // The snapshot is unreferenced evidence carrying both parents (the
    // previous snapshot and the accepted entry), so ancestry survives.
    const parents = git('rev-list', '--parents', '-n', '1', result.combinedHead).split(' ')
    assert.equal(parents.length, 3)
    assert.equal(parents[2], git('rev-parse', 'feat/b'))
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

test('a stacked descendant combines cleanly, exactly as landing in order would', () => {
  const {repo, git} = fixture()
  try {
    const refsBefore = git('for-each-ref', '--format=%(refname) %(objectname)')
    const result = runQueue({
      repo, base: 'main',
      queue: [{id: 'stack-a', ref: 'feat/stack-a'}, {id: 'stack-c', ref: 'feat/stack-c'}],
    })
    assert.deepEqual(result.accepted.map(entry => entry.id), ['stack-a', 'stack-c'])
    assert.deepEqual(result.removed, [])
    assert.equal(git('show', `${result.combinedTree}:shared.txt`), 'c')
    assert.equal(git('for-each-ref', '--format=%(refname) %(objectname)'), refsBefore)
  } finally {
    rmSync(repo, {recursive: true, force: true})
  }
})

test('large passing check output is not a failure, and the cap has its own reason', () => {
  const {repo} = fixture()
  try {
    // 2,000,000 bytes, exit 0: past Node's old default buffer.
    const loud = 'node -e "process.stdout.write(\'x\'.repeat(2000000))"'
    const passed = runQueue({repo, base: 'main', queue: [{id: 'a', ref: 'feat/a'}], check: loud, timeoutMs: 30_000})
    assert.deepEqual(passed.accepted.map(entry => entry.id), ['a'])
    assert.deepEqual(passed.removed, [])
    const capped = runQueue({
      repo, base: 'main', queue: [{id: 'a', ref: 'feat/a'}],
      check: loud, timeoutMs: 30_000, checkMaxBufferBytes: 1024,
    })
    assert.deepEqual(capped.removed.map(entry => [entry.id, entry.reason]), [['a', 'check-output-limit']])
  } finally {
    rmSync(repo, {recursive: true, force: true})
  }
})

test('the checked tree is exact: export-ignore files are present', () => {
  const {repo} = fixture()
  try {
    const result = runQueue({
      repo, base: 'main', queue: [{id: 'ignored', ref: 'feat/ignored'}],
      check: 'test -f secret.txt && test -f .gitattributes', timeoutMs: 30_000,
    })
    assert.deepEqual(result.accepted.map(entry => entry.id), ['ignored'])
    assert.deepEqual(result.removed, [])
  } finally {
    rmSync(repo, {recursive: true, force: true})
  }
})

test('timeout and buffer inputs are validated before anything runs', () => {
  const queue = [{id: 'a', ref: 'feat/a'}]
  for (const timeoutMs of [Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => runQueue({repo: '.', base: 'main', queue, timeoutMs}), /timeoutMs must be a positive integer/)
  }
  assert.throws(() => runQueue({repo: '.', base: 'main', queue, checkMaxBufferBytes: 0}), /checkMaxBufferBytes/)
})
