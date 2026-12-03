#!/usr/bin/env node
// GF-D00-01 - Decentralisation Atlas generator.
//
// Regenerates docs/architecture/decentralisation-atlas.json from:
//   (a) the up migrations in services/greenfield-api/migrations (table
//       enumeration: CREATE / DROP / ALTER TABLE RENAME, in order), and
//   (b) the api-atlas source scan (tools/api-atlas scanAllTableUsage) for
//       writer evidence, cross-checked against migrationIntroductions().
//
// Usage:
//   node tools/decentralisation-atlas/generate.mjs            # write the atlas
//   node tools/decentralisation-atlas/generate.mjs --check    # fail on drift
//   pnpm decentralisation:atlas          (same as generate)
//   pnpm decentralisation:atlas:verify   (same as --check)
//
// Requires node_modules (tools/api-atlas/lib.mjs imports typescript):
// run `pnpm install --frozen-lockfile` first, as CI does.
//
// Deterministic: the output contains no timestamps. It changes only when the
// migrations, the source tree (writer evidence), or classifications.mjs
// change. The meta.migrationsTreeSha is the git tree SHA of the migrations
// directory, so it is stable across unrelated commits.
import {execFileSync} from "node:child_process";
import {readFileSync, readdirSync, writeFileSync} from "node:fs";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {migrationIntroductions, scanAllTableUsage} from "../api-atlas/lib.mjs";
import {
  NEEDS_DECISIONS,
  OVERRIDES,
  OWNERS,
  PRIVACY,
  REPLICATION,
  RULES,
  RUNNER_TABLES,
  WRITERS,
  WRITER_FALLBACKS,
} from "./classifications.mjs";

const toolDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(toolDir, "../..");
const migrationsDir = join(repoRoot, "services/greenfield-api/migrations");
const outPath = join(repoRoot, "docs/architecture/decentralisation-atlas.json");
const GENERATOR_VERSION = 1;

// Names the api-atlas usage scan sees that are NOT Greenfield Postgres
// tables. *_claim are SQL functions (publisher release runner boundary);
// modula_mailboxes is a MariaDB table in the mail stack (Hestia/Exim),
// not a Greenfield Postgres table. Both are documented exclusions, not drift.
const KNOWN_NON_TABLE_USAGE_NAMES = new Set(["modula_mailboxes"]);
function isKnownNonTable(name) {
  return KNOWN_NON_TABLE_USAGE_NAMES.has(name) || name.endsWith("_claim");
}
function isTableLikeUsageName(name) {
  return /^(greenfield_|intelligence_|nodus_|module_backend_|schema_migrations)/.test(name);
}

function fail(message) {
  console.error("decentralisation-atlas: " + message);
  process.exit(1);
}

function git(args) {
  try {
    return execFileSync("git", args, {cwd: repoRoot, encoding: "utf8"}).trim();
  } catch {
    return "";
  }
}

// --- 1. Enumerate live tables from the up migrations -----------------------
function enumerateMigrations() {
  const files = readdirSync(migrationsDir)
    .filter((name) => /^\d{3}_.+\.sql$/.test(name) && !name.endsWith(".down.sql"))
    .sort();
  if (files.length === 0) fail("no up migrations found in " + migrationsDir);
  const live = new Map(); // table -> introducedIn file
  for (const file of files) {
    const text = readFileSync(join(migrationsDir, file), "utf8");
    // Drop full-line SQL comments so commented-out DDL cannot create tables.
    const clean = text.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
    for (const match of clean.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-zA-Z][a-zA-Z0-9_]*)"?/gi)) {
      const name = match[1].toLowerCase();
      if (!live.has(name)) live.set(name, file);
    }
    for (const match of clean.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:public\.)?"?([a-zA-Z][a-zA-Z0-9_]*)"?/gi)) {
      live.delete(match[1].toLowerCase());
    }
    for (const match of clean.matchAll(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:public\.)?"?([a-zA-Z][a-zA-Z0-9_]*)"?\s+RENAME\s+TO\s+"?([a-zA-Z][a-zA-Z0-9_]*)"?/gi)) {
      const from = match[1].toLowerCase();
      const to = match[2].toLowerCase();
      if (live.has(from)) {
        const introducedIn = live.get(from);
        live.delete(from);
        if (!live.has(to)) live.set(to, introducedIn);
      }
    }
  }
  // Cross-check against the api-atlas enumeration (same CREATE semantics).
  const {introduced} = migrationIntroductions();
  const atlasCreates = new Set(Object.keys(introduced).map((name) => name.toLowerCase()));
  const mine = new Set([...live.keys()]);
  // migrationIntroductions only records CREATEs, so compare against the
  // CREATE set (live + anything dropped/renamed away since creation).
  const created = new Set();
  for (const file of files) {
    const text = readFileSync(join(migrationsDir, file), "utf8");
    for (const match of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-zA-Z][a-zA-Z0-9_]*)"?/gi)) {
      created.add(match[1].toLowerCase());
    }
  }
  const onlyMine = [...created].filter((name) => !atlasCreates.has(name)).sort();
  const onlyAtlas = [...atlasCreates].filter((name) => !created.has(name)).sort();
  if (onlyMine.length > 0 || onlyAtlas.length > 0) {
    fail("migration enumeration disagrees with tools/api-atlas migrationIntroductions()\n" +
      "  only in this generator: " + (onlyMine.join(", ") || "(none)") + "\n" +
      "  only in api-atlas: " + (onlyAtlas.join(", ") || "(none)"));
  }
  const tip = files.at(-1).replace(/\.sql$/, "");
  const treeSha = git(["rev-parse", "HEAD:services/greenfield-api/migrations"]);
  return {live, files, tip, treeSha};
}

// --- 2. Writer evidence from the api-atlas source scan ---------------------
function writerEvidence() {
  const usage = scanAllTableUsage();
  const evidence = new Map(); // table -> {apiWrites, workerWrites}
  for (const [table, entry] of Object.entries(usage)) {
    const apiWrites = entry.writes.filter((file) => file.startsWith("services/greenfield-api/")).length;
    const workerWrites = entry.writes.filter((file) => file.startsWith("services/greenfield-worker/")).length;
    evidence.set(table, {apiWrites, workerWrites});
  }
  // Drift check: a table-like name referenced in source but created by no
  // migration (and not a known function/external) means the atlas is stale
  // or the source references a table that does not exist.
  const live = new Set([...enumerateCache.live.keys(), ...Object.keys(RUNNER_TABLES)]);
  const drift = Object.keys(usage)
    .filter((name) => !live.has(name) && isTableLikeUsageName(name) && !isKnownNonTable(name))
    .sort();
  if (drift.length > 0) {
    fail("api-atlas source scan references table-like names with no migration and no classification: " + drift.join(", "));
  }
  return evidence;
}

function resolveWriter(table, evidence) {
  const observed = evidence.get(table);
  const apiWrites = observed?.apiWrites ?? 0;
  const workerWrites = observed?.workerWrites ?? 0;
  const fallback = WRITER_FALLBACKS[table];
  if (apiWrites > 0 || workerWrites > 0) {
    if (fallback) {
      fail("stale writer fallback for " + table + ": api-atlas now observes writes " +
        "(api=" + apiWrites + ", worker=" + workerWrites + "); remove the WRITER_FALLBACKS entry.");
    }
    if (apiWrites > 0 && workerWrites > 0) return {writer: "api+worker", writerSource: "api-atlas-usage"};
    if (apiWrites > 0) return {writer: "greenfield-api", writerSource: "api-atlas-usage"};
    return {writer: "greenfield-worker", writerSource: "api-atlas-usage"};
  }
  if (!fallback) {
    fail("no writer evidence for " + table + ": api-atlas observes no application writes " +
      "and there is no WRITER_FALLBACKS entry. Add a fallback with its evidence.");
  }
  if (!WRITERS.includes(fallback.writer)) fail("invalid fallback writer for " + table + ": " + fallback.writer);
  return {writer: fallback.writer, writerSource: "fallback", writerFallbackReason: fallback.reason};
}

// --- 3. Classification ------------------------------------------------------
function matchRule(table) {
  for (const rule of RULES) {
    if (rule.exact !== undefined && rule.exact === table) return rule;
    if (rule.prefix !== undefined && table.startsWith(rule.prefix)) return rule;
  }
  return null;
}

function classify(table) {
  const rule = matchRule(table);
  if (!rule) fail("unclassified table " + table + ": no RULES entry matches. Add a rule or override in classifications.mjs.");
  const override = OVERRIDES[table] ?? {};
  const entry = {
    owner: override.owner ?? rule.owner,
    privacy: override.privacy ?? rule.privacy,
    replication: override.replication ?? rule.replication,
  };
  if (!OWNERS.includes(entry.owner)) fail("invalid owner for " + table + ": " + entry.owner);
  if (!(entry.privacy in PRIVACY)) fail("invalid privacy class for " + table + ": " + entry.privacy);
  if (!(entry.replication in REPLICATION)) fail("invalid replication class for " + table + ": " + entry.replication);
  if (entry.privacy === "secret" && entry.replication !== "non-replicable") {
    fail("invariant violated for " + table + ": secret tables must be non-replicable.");
  }
  if (entry.replication === "replicable" && entry.privacy === "secret") {
    fail("invariant violated for " + table + ": secret tables must never be replicable.");
  }
  const needsDecision = override.needsDecision ?? rule.needsDecision ?? null;
  if (needsDecision !== null && !(needsDecision in NEEDS_DECISIONS)) {
    fail("unknown needsDecision for " + table + ": " + needsDecision);
  }
  const notes = override.notes ?? rule.notes ?? null;
  const rowLevel = override.rowLevel ?? rule.rowLevel ?? null;
  return {
    ...entry,
    classificationRule: rule.id,
    classificationSource: table in OVERRIDES ? "override" : "rule",
    ...(rowLevel !== null ? {rowLevel} : {}),
    ...(needsDecision !== null ? {needsDecision} : {}),
    ...(notes !== null ? {notes} : {}),
  };
}

// --- main -------------------------------------------------------------------
const enumerateCache = enumerateMigrations();
const evidence = writerEvidence();

const tables = [];
for (const table of [...enumerateCache.live.keys()].sort()) {
  const {writer, writerSource, writerFallbackReason} = resolveWriter(table, evidence);
  const classified = classify(table);
  tables.push({
    table,
    introducedIn: enumerateCache.live.get(table),
    source: "migration",
    owner: classified.owner,
    writer,
    writerSource,
    ...(writerFallbackReason !== undefined ? {writerFallbackReason} : {}),
    privacy: classified.privacy,
    replication: classified.replication,
    classificationRule: classified.classificationRule,
    classificationSource: classified.classificationSource,
    ...(classified.rowLevel !== undefined ? {rowLevel: classified.rowLevel} : {}),
    ...(classified.needsDecision !== undefined ? {needsDecision: classified.needsDecision} : {}),
    ...(classified.notes !== undefined ? {notes: classified.notes} : {}),
  });
}
for (const table of Object.keys(RUNNER_TABLES).sort()) {
  const runner = RUNNER_TABLES[table];
  tables.push({
    table,
    introducedIn: runner.introducedIn,
    source: runner.source,
    owner: runner.owner,
    writer: runner.writer,
    writerSource: "runner",
    privacy: runner.privacy,
    replication: runner.replication,
    classificationRule: "runner-managed",
    classificationSource: "runner",
    notes: runner.notes,
  });
}
tables.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0));

// Every needsDecision must be used by exactly the tables it lists.
for (const [key, decision] of Object.entries(NEEDS_DECISIONS)) {
  const flagged = tables.filter((entry) => entry.needsDecision === key).map((entry) => entry.table).sort();
  const listed = [...decision.tables].sort();
  if (JSON.stringify(flagged) !== JSON.stringify(listed)) {
    fail("needsDecision " + key + " mismatch: flagged tables [" + flagged.join(", ") +
      "] do not equal NEEDS_DECISIONS tables [" + listed.join(", ") + "].");
  }
}
// Every override / fallback must refer to a real table.
for (const table of Object.keys(OVERRIDES)) {
  if (!tables.some((entry) => entry.table === table)) fail("stale OVERRIDES entry for unknown table " + table);
}
for (const table of Object.keys(WRITER_FALLBACKS)) {
  if (!tables.some((entry) => entry.table === table)) fail("stale WRITER_FALLBACKS entry for unknown table " + table);
}

const counts = {
  tables: tables.length,
  byPrivacy: Object.fromEntries(Object.keys(PRIVACY).map((key) => [key, tables.filter((entry) => entry.privacy === key).length])),
  byReplication: Object.fromEntries(Object.keys(REPLICATION).map((key) => [key, tables.filter((entry) => entry.replication === key).length])),
  byWriter: Object.fromEntries(WRITERS.map((key) => [key, tables.filter((entry) => entry.writer === key).length])),
  byOwner: Object.fromEntries(OWNERS.map((key) => [key, tables.filter((entry) => entry.owner === key).length]).filter(([, count]) => count > 0)),
  withRowLevel: tables.filter((entry) => entry.rowLevel !== undefined).length,
  withNeedsDecision: tables.filter((entry) => entry.needsDecision !== undefined).length,
  writerFromFallback: tables.filter((entry) => entry.writerSource === "fallback").length,
};

const atlas = {
  schemaVersion: 1,
  mission: "GF-D00-01",
  title: "Greenfield Decentralisation Atlas - authority / privacy / replication register",
  meta: {
    generator: "tools/decentralisation-atlas/generate.mjs",
    generatorVersion: GENERATOR_VERSION,
    migrationsTreeSha: enumerateCache.treeSha,
    migrationTip: enumerateCache.tip,
    migrationCount: enumerateCache.files.length,
    counts,
    sources: [
      "services/greenfield-api/migrations (table enumeration)",
      "tools/api-atlas migrationIntroductions + scanAllTableUsage (cross-check + writer evidence)",
      "MODULA_MASTER_ARCHITECTURE v2026.12.03.2 (founder-accepted direction)",
      "V3 founder brief 2026-12-03 20:00 + Andrei decision 2026-12-03 20:01 (address continuity guaranteed)",
      "In-app MX-00 copy (Settings M-01)",
    ],
    exclusions: [
      "modula_mailboxes is a MariaDB table in the mail stack (Hestia/Exim), not a Greenfield Postgres table; it is out of scope here.",
      "Names ending in _claim (e.g. greenfield_signing_runner_claim) are SQL functions, not tables.",
    ],
  },
  definitions: {
    privacy: PRIVACY,
    replication: REPLICATION,
    writers: {
      "greenfield-api": "Written by services/greenfield-api.",
      "greenfield-worker": "Written by services/greenfield-worker.",
      "api+worker": "Written by both services.",
      system: "No application-service writer observed; written by migrations, seeds, DB functions/triggers, or the migrator/runner.",
    },
    owners: OWNERS,
    rowLevel: "Per-row visibility note. Only rows matching the stated condition replicate; all other rows are treated as non-replicable. The transfer implementation (D05+) must enforce the condition per row - the table-level class alone is not sufficient.",
    invariants: [
      "Secret tables are always non-replicable.",
      "Private messages, private notes (incl. Vault Notes module records), secrets, and private media are non-replicable.",
      "Replicable rows are only ever public content, the account-owned graph/preferences, or explicitly approved account-owned data; secrets never replicate.",
    ],
  },
  needsDecisions: NEEDS_DECISIONS,
  tables,
};

const rendered = JSON.stringify(atlas, null, 2) + "\n";
const checkMode = process.argv.includes("--check");
if (checkMode) {
  const committed = readFileSync(outPath, "utf8");
  if (committed !== rendered) {
    const committedLines = committed.split("\n");
    const renderedLines = rendered.split("\n");
    const diffs = [];
    for (let index = 0; index < Math.max(committedLines.length, renderedLines.length); index += 1) {
      if (committedLines[index] !== renderedLines[index]) {
        diffs.push("line " + (index + 1) + ": committed=" + JSON.stringify(committedLines[index]) + " generated=" + JSON.stringify(renderedLines[index]));
        if (diffs.length >= 10) break;
      }
    }
    fail("committed atlas is stale: regenerate with `pnpm decentralisation:atlas` and commit the result.\n" + diffs.join("\n"));
  }
  console.log("decentralisation-atlas: OK (" + tables.length + " tables, " + enumerateCache.files.length + " migrations, tip " + enumerateCache.tip + ")");
} else {
  writeFileSync(outPath, rendered);
  console.log("decentralisation-atlas: wrote " + outPath + " (" + tables.length + " tables, " + enumerateCache.files.length + " migrations, tip " + enumerateCache.tip + ")");
  console.log("  privacy: " + JSON.stringify(counts.byPrivacy));
  console.log("  replication: " + JSON.stringify(counts.byReplication));
  console.log("  writers: " + JSON.stringify(counts.byWriter));
  console.log("  row-level notes: " + counts.withRowLevel + ", needs-decision tables: " + counts.withNeedsDecision + ", writer fallbacks: " + counts.writerFromFallback);
}
