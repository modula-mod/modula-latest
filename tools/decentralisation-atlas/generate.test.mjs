// GF-D00-01 - tests for the Decentralisation Atlas generator/classification.
// Run: node --test tools/decentralisation-atlas/generate.test.mjs
// (CI runs this in the decentralisation-atlas job.)
import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readdirSync, readFileSync} from "node:fs";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {migrationIntroductions, scanAllTableUsage} from "../api-atlas/lib.mjs";
import {
  NEEDS_DECISIONS,
  OVERRIDES,
  OWNERS,
  PRIVACY,
  REPLICATION,
  WRITERS,
  WRITER_FALLBACKS,
  RUNNER_TABLES,
} from "./classifications.mjs";

const toolDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(toolDir, "../..");
const atlasPath = join(repoRoot, "docs/architecture/decentralisation-atlas.json");

function loadAtlas() {
  return JSON.parse(readFileSync(atlasPath, "utf8"));
}

// Live tables, derived independently of the generator: replay the up
// migrations in order, applying CREATE / DROP / ALTER TABLE RENAME — the
// same semantics as tools/decentralisation-atlas/generate.mjs. Building the
// expected set from migrationIntroductions() alone (CREATEs only) would
// false-fail on the first future DROP/RENAME.
function liveMigrationTables() {
  const migrationsDir = join(repoRoot, "services/greenfield-api/migrations");
  const files = readdirSync(migrationsDir)
    .filter((name) => /^\d{3}_.+\.sql$/.test(name) && !name.endsWith(".down.sql"))
    .sort();
  const live = new Map(); // table -> introducedIn file
  const created = new Set();
  for (const file of files) {
    const text = readFileSync(join(migrationsDir, file), "utf8");
    // Drop full-line SQL comments so commented-out DDL cannot create tables.
    const clean = text.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
    for (const match of clean.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-zA-Z][a-zA-Z0-9_]*)"?/gi)) {
      const name = match[1].toLowerCase();
      created.add(name);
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
  // Cross-check the CREATE set against the api-atlas enumeration.
  const {introduced} = migrationIntroductions();
  const atlasCreates = new Set(Object.keys(introduced).map((name) => name.toLowerCase()));
  assert.deepEqual([...created].sort(), [...atlasCreates].sort(), "migration CREATE set disagrees with migrationIntroductions()");
  return live;
}

test("every migration table is classified and no atlas entry is stale", () => {
  const atlas = loadAtlas();
  const live = liveMigrationTables();
  const atlasTables = new Set(atlas.tables.map((entry) => entry.table));
  const expected = new Set([...live.keys(), ...Object.keys(RUNNER_TABLES)]);
  const missing = [...expected].filter((name) => !atlasTables.has(name)).sort();
  const stale = [...atlasTables].filter((name) => !expected.has(name)).sort();
  assert.deepEqual(missing, [], "tables in migrations with no atlas classification: " + missing.join(", "));
  assert.deepEqual(stale, [], "atlas entries with no migration table: " + stale.join(", "));
  assert.equal(atlas.tables.length, expected.size, "atlas entry count should equal live migration tables + runner tables");
});

test("no unknown classes in any atlas entry", () => {
  const atlas = loadAtlas();
  for (const entry of atlas.tables) {
    assert.ok(entry.privacy in PRIVACY, entry.table + " has unknown privacy " + entry.privacy);
    assert.ok(entry.replication in REPLICATION, entry.table + " has unknown replication " + entry.replication);
    assert.ok(OWNERS.includes(entry.owner), entry.table + " has unknown owner " + entry.owner);
    assert.ok(WRITERS.includes(entry.writer), entry.table + " has unknown writer " + entry.writer);
    // The runner ledger table is created by the migrator, not by a migration,
    // so its introducedIn is null by design; every other entry must name one.
    assert.ok(entry.introducedIn || entry.source === "runner", entry.table + " is missing introducedIn");
    assert.ok(entry.classificationRule, entry.table + " is missing classificationRule");
  }
});

test("secret tables are always non-replicable", () => {
  const atlas = loadAtlas();
  const violations = atlas.tables.filter((entry) => entry.privacy === "secret" && entry.replication !== "non-replicable");
  assert.deepEqual(violations.map((entry) => entry.table), [], "secret tables that are not non-replicable");
  const secrets = atlas.tables.filter((entry) => entry.privacy === "secret");
  assert.ok(secrets.length >= 20, "expected at least 20 secret tables, found " + secrets.length);
});

const NON_REPLICABLE = [
  // Private messages and everything message-adjacent.
  "greenfield_conversation_messages",
  "greenfield_message_attachments",
  "greenfield_message_edits",
  "greenfield_message_mentions",
  "greenfield_message_pins",
  "greenfield_message_reactions",
  "greenfield_saved_messages",
  "greenfield_scheduled_messages",
  // Private notes live in module records (Vault Notes is a module).
  "greenfield_module_records",
  "greenfield_module_record_media_bindings",
  // Secrets.
  "greenfield_moliboo_genesis_dna",
  "greenfield_passkeys",
  "greenfield_sessions",
  // Mailbox.
  "greenfield_mail_messages",
  "greenfield_mail_identities",
  // Private media.
  "attachments",
  "attachment_upload_sessions",
];

test("private messages, notes, secrets and private media are non-replicable", () => {
  const atlas = loadAtlas();
  const byName = new Map(atlas.tables.map((entry) => [entry.table, entry]));
  for (const name of NON_REPLICABLE) {
    const entry = byName.get(name);
    assert.ok(entry, "expected table " + name + " to exist in the atlas");
    assert.equal(entry.replication, "non-replicable", name + " must be non-replicable, got " + entry.replication);
  }
});

test("rowLevel tables replicate only the stated rows", () => {
  const atlas = loadAtlas();
  const rowLevel = atlas.tables.filter((entry) => entry.rowLevel !== undefined);
  assert.ok(rowLevel.length >= 20, "expected at least 20 rowLevel tables, found " + rowLevel.length);
  for (const entry of rowLevel) {
    assert.ok(entry.rowLevel.length > 10, entry.table + " rowLevel note is too short to be a condition");
    if (entry.replication === "non-replicable") {
      // A non-replicable table may carry a rowLevel note only to state that
      // no rows replicate by default (with any future exception spelled out).
      assert.match(entry.rowLevel, /no rows replicate/, entry.table + " rowLevel on a non-replicable table must state that no rows replicate");
    } else {
      // A replicable or metadata-only table with rowLevel replicates only
      // the rows matching the stated condition.
      assert.ok(entry.replication === "replicable" || entry.replication === "metadata-only", entry.table + " has unexpected replication " + entry.replication);
    }
  }
  // The two mixed-visibility media tables must carry their condition.
  const byName = new Map(atlas.tables.map((entry) => [entry.table, entry]));
  assert.match(byName.get("post_media").rowLevel, /public posts/);
  assert.match(byName.get("profile_media").rowLevel, /public profiles/);
  assert.match(byName.get("posts").rowLevel, /audience public/);
  assert.match(byName.get("profiles").rowLevel, /visibility public/);
});

test("writer fallbacks are consistent with observed writes", () => {
  const atlas = loadAtlas();
  const usage = scanAllTableUsage();
  const byName = new Map(atlas.tables.map((entry) => [entry.table, entry]));
  for (const [table, fallback] of Object.entries(WRITER_FALLBACKS)) {
    assert.ok(byName.has(table), "fallback for unknown table " + table);
    const observed = usage[table];
    const writes = observed?.writes ?? [];
    const apiWrites = writes.filter((file) => file.startsWith("services/greenfield-api/")).length;
    const workerWrites = writes.filter((file) => file.startsWith("services/greenfield-worker/")).length;
    assert.equal(apiWrites + workerWrites, 0, "stale fallback for " + table + ": api-atlas now observes writes");
    assert.equal(byName.get(table).writer, fallback.writer, table + " writer does not match its fallback");
    assert.equal(byName.get(table).writerSource, "fallback", table + " should be marked writerSource fallback");
    assert.ok(fallback.reason.length > 10, table + " fallback reason is too short to be evidence");
  }
  // Every table with no observed writes must have a fallback or be the runner table.
  for (const entry of atlas.tables) {
    if (entry.source === "runner") continue;
    const observed = usage[entry.table];
    const writes = observed?.writes ?? [];
    if (writes.length === 0) {
      assert.ok(entry.table in WRITER_FALLBACKS, entry.table + " has no observed writes and no fallback");
    }
  }
});

test("every needsDecision key is defined and used consistently", () => {
  const atlas = loadAtlas();
  const byName = new Map(atlas.tables.map((entry) => [entry.table, entry]));
  for (const entry of atlas.tables) {
    if (entry.needsDecision === undefined) continue;
    assert.ok(entry.needsDecision in NEEDS_DECISIONS, entry.table + " has unknown needsDecision " + entry.needsDecision);
    const decision = NEEDS_DECISIONS[entry.needsDecision];
    assert.ok(decision.question.length > 10, entry.needsDecision + " has no question");
    assert.ok(decision.tables.includes(entry.table), entry.table + " is flagged " + entry.needsDecision + " but not listed in its tables");
  }
  for (const [key, decision] of Object.entries(NEEDS_DECISIONS)) {
    for (const table of decision.tables) {
      assert.ok(byName.has(table), "needsDecision " + key + " lists unknown table " + table);
      assert.equal(byName.get(table).needsDecision, key, table + " is listed under " + key + " but flagged differently");
    }
  }
  assert.deepEqual(Object.keys(NEEDS_DECISIONS).sort(), ["creator-ledger", "mailbox", "moliboo-certificate", "moliboo-identity", "principal-format"]);
});

test("every override refers to a real table", () => {
  const atlas = loadAtlas();
  const names = new Set(atlas.tables.map((entry) => entry.table));
  for (const table of Object.keys(OVERRIDES)) {
    assert.ok(names.has(table), "stale OVERRIDES entry for unknown table " + table);
  }
});

test("generator output matches the committed atlas file", () => {
  // Runs the generator in --check mode: it regenerates in memory and fails
  // on any drift from the committed file. This test fails if the committed
  // atlas is stale relative to the migrations, source tree or classifications.
  const output = execFileSync("node", [join(toolDir, "generate.mjs"), "--check"], {cwd: repoRoot, encoding: "utf8"});
  assert.match(output, /decentralisation-atlas: OK/);
});
