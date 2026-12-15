#!/usr/bin/env node
// Find 502 — a Forge merge queue tested as the combination that will land,
// as a local tool first.
//
// Each queued change is checked against the target plus everything ahead
// of it that survived. A change that conflicts, or whose combined tree
// fails the check command, leaves the queue with a reason and everything
// after it is rebuilt without it. The result names the exact combined
// tree and snapshot, so "green" always refers to one precise thing.
//
// Hard limits, by design:
// - It NEVER merges anything into a branch, never creates or moves a ref,
//   never pushes and never talks to GitHub. Combination happens with
//   git merge-tree (a tree, not a branch) and a single-parent snapshot
//   commit object that no ref points at.
// - It never replaces review or, for native work, Andrei's Mac compile
//   plus fresh independent review rule. A green queue is evidence about
//   a combination, not permission to land it.
// - No webhooks, no server state and no audit log yet: this is the local
//   core those would wrap, and it does not pretend otherwise.
//
// Usage:
//   node tools/forge-merge-queue/queue.mjs --repo . --base origin/main \
//     --queue queue.json [--check "pnpm typecheck"] [--timeout-ms 600000]
// queue.json: [{"id": "pr-511", "ref": "feat/x", "title": "..."}]

import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

export const QUEUE_MAX_ENTRIES = 50

export function validateQueue(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > QUEUE_MAX_ENTRIES) {
    throw new Error(`Queue must hold 1 to ${QUEUE_MAX_ENTRIES} entries`)
  }
  const seen = new Set()
  return value.map(entry => {
    if (!entry || typeof entry !== 'object') throw new Error('Queue entry must be an object')
    const {id, ref, title} = entry
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(id)) throw new Error(`Bad queue id: ${String(id)}`)
    if (seen.has(id)) throw new Error(`Duplicate queue id: ${id}`)
    seen.add(id)
    // A ref is passed to git as one argument; refuse option-like values.
    if (typeof ref !== 'string' || ref.startsWith('-') || /\s/.test(ref) || ref.length > 200) {
      throw new Error(`Bad ref for ${id}`)
    }
    return {id, ref, title: typeof title === 'string' ? title.slice(0, 200) : null}
  })
}

function git(repo, args, options = {}) {
  return execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options}).trim()
}

function resolve(repo, ref) {
  return git(repo, ['rev-parse', '--verify', `${ref}^{commit}`])
}

/** Combined tree of two commits, or the conflicting paths. No ref moves. */
export function combineTrees(repo, currentSha, entrySha) {
  const result = spawnSync('git', ['-C', repo, 'merge-tree', '--write-tree', '--name-only', currentSha, entrySha],
    {encoding: 'utf8'})
  const lines = (result.stdout ?? '').split('\n')
  if (result.status === 0) return {ok: true, tree: lines[0].trim()}
  if (result.status === 1) {
    // --name-only: tree oid, then conflicting paths, then a blank line.
    const conflicts = []
    for (const line of lines.slice(1)) {
      if (!line.trim()) break
      conflicts.push(line.trim())
    }
    return {ok: false, reason: 'conflict', conflicts}
  }
  throw new Error(`git merge-tree failed: ${(result.stderr ?? '').trim() || result.status}`)
}

/** Single-parent snapshot of a combined tree. Not a merge, pointed at by no ref. */
function snapshot(repo, tree, parentSha, label) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Modula merge queue', GIT_AUTHOR_EMAIL: 'merge-queue@modula.invalid',
    GIT_COMMITTER_NAME: 'Modula merge queue', GIT_COMMITTER_EMAIL: 'merge-queue@modula.invalid',
  }
  return git(repo, ['commit-tree', tree, '-p', parentSha, '-m', `queue snapshot: ${label}`], {env})
}

function runCheck(repo, tree, check, timeoutMs) {
  const dir = mkdtempSync(join(tmpdir(), 'modula-merge-queue-'))
  try {
    const archive = spawnSync('git', ['-C', repo, 'archive', tree], {maxBuffer: 512 * 1024 * 1024})
    if (archive.status !== 0) return {ok: false, reason: 'archive-failed'}
    const untar = spawnSync('tar', ['-x', '-C', dir], {input: archive.stdout})
    if (untar.status !== 0) return {ok: false, reason: 'archive-failed'}
    const result = spawnSync(check, {cwd: dir, shell: true, encoding: 'utf8', timeout: timeoutMs})
    if (result.error?.code === 'ETIMEDOUT') return {ok: false, reason: 'check-timeout'}
    if (result.status !== 0) {
      return {ok: false, reason: 'check-failed', output: `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-2000)}
    }
    return {ok: true}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

/**
 * Run the queue serially. Serial is the concurrency limit of the local
 * tool, stated rather than hidden: one combination at a time, so the
 * machine running it is never stampeded by its own queue.
 */
export function runQueue({repo, base, queue, check = null, timeoutMs = 600_000}) {
  const entries = validateQueue(queue)
  const baseSha = resolve(repo, base)
  let currentSha = baseSha
  let currentTree = git(repo, ['rev-parse', `${baseSha}^{tree}`])
  const accepted = []
  const removed = []
  for (const entry of entries) {
    let entrySha
    try {
      entrySha = resolve(repo, entry.ref)
    } catch {
      removed.push({...entry, sha: null, reason: 'ref-not-found'})
      continue
    }
    const combined = combineTrees(repo, currentSha, entrySha)
    if (!combined.ok) {
      removed.push({...entry, sha: entrySha, reason: combined.reason, conflicts: combined.conflicts})
      continue
    }
    if (check) {
      const checked = runCheck(repo, combined.tree, check, timeoutMs)
      if (!checked.ok) {
        removed.push({...entry, sha: entrySha, reason: checked.reason, output: checked.output ?? null})
        continue
      }
    }
    currentSha = snapshot(repo, combined.tree, currentSha, entry.id)
    currentTree = combined.tree
    accepted.push({...entry, sha: entrySha, combinedTree: currentTree, combinedHead: currentSha})
  }
  return {
    base, baseSha,
    combinedHead: currentSha,
    combinedTree: currentTree,
    accepted, removed,
    concurrency: 1,
    merged: false,
    pushed: false,
    note: 'Evidence about one exact combination. Not a merge, and never a substitute for review or the native Mac compile plus review rule.',
  }
}

function main(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) args[argv[i]?.replace(/^--/, '')] = argv[i + 1]
  if (!args.repo || !args.base || !args.queue) {
    console.error('Usage: queue.mjs --repo <path> --base <ref> --queue <queue.json> [--check <command>] [--timeout-ms <ms>]')
    process.exit(2)
  }
  const result = runQueue({
    repo: args.repo, base: args.base,
    queue: JSON.parse(readFileSync(args.queue, 'utf8')),
    check: args.check ?? null,
    timeoutMs: args['timeout-ms'] ? Number(args['timeout-ms']) : 600_000,
  })
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.removed.length > 0 ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
