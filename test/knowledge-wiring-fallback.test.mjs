import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  applyFallbackPolicy,
  autoConfigureKnowledge,
  configureKnowledge,
  isKnowledgeConfigured,
  resetKnowledgeConfiguration,
  retrieveForDispatch,
} from "../src/knowledge/index.mjs";
import { buildDispatchManifest } from "../src/dispatch.mjs";
import { createPersistentRun, generateReport, reroute, refreshStepKnowledge } from "../src/run.mjs";
import { runCommand, rerouteCommand } from "../src/run-cmd.mjs";

const TMP_DIR = join(tmpdir(), `roleos-test-f29fb5f3-${process.pid}`);

function makeChunk(overrides = {}) {
  return {
    chunk_id: overrides.chunk_id ?? "c1",
    document_id: "doc-1",
    source_id: "src-1",
    source_type: "internal-document",
    title: overrides.title ?? "Evidence",
    content: overrides.content ?? "Relevant evidence text.",
    content_type: "paragraph",
    scores: { lexical: 0.8, semantic: 0.5, metadata: 1.0, rerank: 0.4, final: 0.75 },
    reasons_selected: ["match"],
    overlay_hits: [],
    metadata: {
      trust_tier: overrides.trust_tier ?? "authoritative",
      freshness: { status: overrides.freshness ?? "fresh", updated_at: "2027-01-01T00:00:00Z" },
      tags: ["test"],
      document_type: "guide",
      domain: "engineering",
    },
    citation: { reference: overrides.citation ?? "Evidence [src-1]", locator: "c1" },
  };
}

function makeBundle(overrides = {}) {
  return {
    version: "1.0",
    role_id: overrides.role_id ?? "security-reviewer",
    query: { task_text: "test", lexical_query: [], semantic_query: [], applied_overlay_rules: [], applied_filters: [], generated_at: "2027-01-01T00:00:00Z" },
    summary: {
      total_candidates: 4,
      selected_count: 2,
      stale_count: 0,
      forbidden_hits: 0,
      trust_tier_breakdown: { authoritative: 2, preferred: 0, general: 0, untrusted: 0 },
      source_breakdown: {},
      rerank_strategy: "overlay-weighted",
      ...(overrides.summary ?? {}),
    },
    selected: overrides.selected ?? [makeChunk({ chunk_id: "c1" }), makeChunk({ chunk_id: "c2" })],
    rejected: [],
    provenance: {
      source_ids: ["src-1"],
      document_ids: ["doc-1"],
      trust_posture: "strong",
      freshness_posture: "fresh",
      ...(overrides.provenance ?? {}),
    },
    warnings: overrides.warnings ?? [],
    diagnostics: { latency_ms: 1, candidate_pool_size: 4, deduped_count: 0, dropped_forbidden_count: 0, dropped_stale_count: 0 },
  };
}

describe("f29fb5f3: applyFallbackPolicy stale ratio and forbidden-hit masking", () => {
  const overlay = { version: "1.0", role_id: "security-reviewer" };

  it("detects stale_dominant when all selected chunks are stale (no double-counting denominator)", () => {
    // Previously 2 / (2 + 2) === 0.5 failed the > 0.5 check!
    const minimalBundle = makeBundle({
      selected: [{ chunk_id: "c1" }, { chunk_id: "c2" }],
      summary: { selected_count: 2, stale_count: 2, forbidden_hits: 0 },
      provenance: { trust_posture: "strong", freshness_posture: "mixed" },
    });
    const res1 = applyFallbackPolicy(minimalBundle, overlay);
    assert.equal(res1.state, "stale_dominant");
    assert.equal(res1.action, "warn");

    // 3 of 4 selected stale without per-chunk metadata
    const threeOfFour = makeBundle({
      selected: [{ chunk_id: "c1" }, { chunk_id: "c2" }, { chunk_id: "c3" }, { chunk_id: "c4" }],
      summary: { selected_count: 4, stale_count: 3, forbidden_hits: 0 },
      provenance: { trust_posture: "strong", freshness_posture: "mixed" },
    });
    assert.equal(applyFallbackPolicy(threeOfFour, overlay).state, "stale_dominant");

    // Per-chunk freshness metadata: 2 of 3 selected chunks stale
    const metadataStale = makeBundle({
      selected: [
        makeChunk({ chunk_id: "c1", freshness: "stale" }),
        makeChunk({ chunk_id: "c2", freshness: "stale" }),
        makeChunk({ chunk_id: "c3", freshness: "fresh" }),
      ],
      summary: { selected_count: 3, stale_count: 2, forbidden_hits: 0 },
      provenance: { trust_posture: "strong", freshness_posture: "mixed" },
    });
    assert.equal(applyFallbackPolicy(metadataStale, overlay).state, "stale_dominant");

    // Per-chunk freshness metadata: only 1 of 3 selected chunks stale → healthy
    const mostlyFresh = makeBundle({
      selected: [
        makeChunk({ chunk_id: "c1", freshness: "stale" }),
        makeChunk({ chunk_id: "c2", freshness: "fresh" }),
        makeChunk({ chunk_id: "c3", freshness: "fresh" }),
      ],
      summary: { selected_count: 3, stale_count: 1, forbidden_hits: 0 },
      provenance: { trust_posture: "strong", freshness_posture: "mixed" },
    });
    assert.equal(applyFallbackPolicy(mostlyFresh, overlay).state, "healthy");
  });

  it("never lets forbidden_hits mask weak, stale, or conflicting evidence", () => {
    // Weak + forbidden_hits → weak (no_strong_match), NOT forbidden_hit/strong
    const weakForbidden = makeBundle({
      summary: { selected_count: 2, stale_count: 0, forbidden_hits: 2 },
      provenance: { trust_posture: "weak", freshness_posture: "fresh" },
    });
    const weakRes = applyFallbackPolicy(weakForbidden, overlay);
    assert.equal(weakRes.state, "no_strong_match");
    assert.equal(weakRes.action, "warn");
    assert.match(weakRes.message, /2 forbidden source\(s\) also removed/);

    // Stale + forbidden_hits → stale_dominant, NOT forbidden_hit/strong
    const staleForbidden = makeBundle({
      selected: [
        makeChunk({ chunk_id: "c1", freshness: "stale" }),
        makeChunk({ chunk_id: "c2", freshness: "stale" }),
      ],
      summary: { selected_count: 2, stale_count: 2, forbidden_hits: 1 },
      provenance: { trust_posture: "weak", freshness_posture: "stale" },
    });
    const staleRes = applyFallbackPolicy(staleForbidden, overlay);
    assert.equal(staleRes.state, "stale_dominant");
    assert.equal(staleRes.action, "warn");

    // Conflicting + forbidden_hits → conflicting, NOT forbidden_hit/strong
    const conflictForbidden = makeBundle({
      summary: { selected_count: 2, stale_count: 0, forbidden_hits: 1 },
      warnings: [{ code: "CONFLICTING_EVIDENCE", message: "Sources disagree" }],
    });
    assert.equal(applyFallbackPolicy(conflictForbidden, overlay).state, "conflicting");

    // Healthy strong fresh + forbidden_hits → forbidden_hit (continue)
    const healthyForbidden = makeBundle({
      summary: { selected_count: 2, stale_count: 0, forbidden_hits: 2 },
      provenance: { trust_posture: "strong", freshness_posture: "fresh" },
    });
    const healthyRes = applyFallbackPolicy(healthyForbidden, overlay);
    assert.equal(healthyRes.state, "forbidden_hit");
    assert.equal(healthyRes.action, "continue");
  });

  it("retrieveForDispatch maps degraded forbidden-hit bundles to weak/stale rather than strong", async () => {
    configureKnowledge({
      store: { id: "fake-store" },
      retrieve: async ({ roleId }) =>
        makeBundle({
          role_id: roleId,
          selected: [
            makeChunk({ chunk_id: "c1", freshness: "stale", trust_tier: "general" }),
            makeChunk({ chunk_id: "c2", freshness: "stale", trust_tier: "general" }),
          ],
          summary: { selected_count: 2, stale_count: 2, forbidden_hits: 3 },
          provenance: { trust_posture: "weak", freshness_posture: "stale" },
        }),
    });

    try {
      const res = await retrieveForDispatch({
        roleId: "security-reviewer",
        taskText: "audit auth",
      });
      assert.notEqual(res.status, "strong");
      assert.ok(res.status === "stale" || res.status === "weak");
    } finally {
      resetKnowledgeConfiguration();
    }
  });
});

describe("f29fb5f3: CLI autoConfigureKnowledge and per-step role-scoped retrieval", () => {
  beforeEach(() => {
    resetKnowledgeConfiguration();
    rmSync(TMP_DIR, { recursive: true, force: true });
    mkdirSync(join(TMP_DIR, ".claude", "knowledge"), { recursive: true });
  });

  afterEach(() => {
    resetKnowledgeConfiguration();
    rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it("autoConfigureKnowledge discovers local .claude/knowledge/corpus.db and corpus.json", async () => {
    // No corpus files present → gracefully unconfigured
    const none = await autoConfigureKnowledge({ cwd: TMP_DIR });
    assert.equal(none.configured, false);
    assert.equal(none.source, "no-corpus");

    // Local corpus.json with injected fake coreModule
    const corpusJson = join(TMP_DIR, ".claude", "knowledge", "corpus.json");
    writeFileSync(corpusJson, JSON.stringify({ documents: [] }), "utf-8");
    const ingested = [];
    const fakeCore = {
      CorpusStore: class FakeStore {
        constructor(path) { this.path = path; }
      },
      ingestFixtureCorpus: (store, path) => { ingested.push({ store, path }); },
      retrieve: async ({ roleId }) => makeBundle({ role_id: roleId }),
    };

    const fromFixture = await autoConfigureKnowledge({ cwd: TMP_DIR, coreModule: fakeCore });
    assert.equal(fromFixture.configured, true);
    assert.equal(fromFixture.source, "fixture");
    assert.equal(isKnowledgeConfigured(), true);
    assert.equal(ingested.length, 1);

    // Second call returns already-configured without re-ingesting
    const again = await autoConfigureKnowledge({ cwd: TMP_DIR, coreModule: fakeCore });
    assert.equal(again.configured, true);
    assert.equal(again.source, "already-configured");

    // Local corpus.db takes precedence when force=true
    const corpusDb = join(TMP_DIR, ".claude", "knowledge", "corpus.db");
    writeFileSync(corpusDb, "sqlite-placeholder", "utf-8");
    const fromDb = await autoConfigureKnowledge({ cwd: TMP_DIR, coreModule: fakeCore, force: true });
    assert.equal(fromDb.configured, true);
    assert.equal(fromDb.source, "db");
  });

  it("createPersistentRun retrieves distinct role-scoped bundles per step instead of broadcasting step 0", async () => {
    const retrievedRoles = [];
    const fakeCore = {
      CorpusStore: class FakeStore {
        constructor(path) { this.path = path; }
      },
      ingestFixtureCorpus: () => {},
      retrieve: async ({ roleId }) => {
        retrievedRoles.push(roleId);
        return makeBundle({
          role_id: roleId,
          selected: [makeChunk({ chunk_id: `chunk-${roleId}`, title: `Evidence for ${roleId}` })],
        });
      },
    };
    writeFileSync(join(TMP_DIR, ".claude", "knowledge", "corpus.db"), "db", "utf-8");

    const run = await createPersistentRun(
      "Investigate and harden the payment webhook signature verification",
      TMP_DIR,
      { knowledgeCoreModule: fakeCore },
    );

    assert.ok(run.steps.length >= 2, "multi-step chain expected");
    const distinctStepRoles = new Set(run.steps.map((s) => s.role.toLowerCase().replace(/\s+/g, "-")));
    assert.ok(distinctStepRoles.size >= 2, "expected multiple distinct specialist roles");

    // Every step received its OWN role's bundle, not step 0's bundle
    for (const step of run.steps) {
      const expectedRoleId = step.role.toLowerCase().replace(/\s+/g, "-");
      assert.ok(step.knowledge, `step ${step.index} (${step.role}) should have knowledge attached`);
      assert.equal(step.knowledge.retrieval_bundle.role_id, expectedRoleId);
      assert.equal(step.knowledge.retrieval_bundle.selected[0].chunk_id, `chunk-${expectedRoleId}`);
    }
    assert.equal(retrievedRoles.length, distinctStepRoles.size);

    const report = generateReport(run);
    assert.equal(report.steps[0].knowledge.role_id, run.steps[0].role.toLowerCase().replace(/\s+/g, "-"));
    assert.equal(report.steps[1].knowledge.role_id, run.steps[1].role.toLowerCase().replace(/\s+/g, "-"));
  });

  it("buildDispatchManifest scopes per-role knowledge and never broadcasts step 0's role bundle to another role", () => {
    const chainRoles = [
      { role: { name: "Security Reviewer", pack: "security" } },
      { role: { name: "Critic Reviewer", pack: "core" } },
    ];
    const secBundle = {
      retrieval_bundle: makeBundle({
        role_id: "security-reviewer",
        selected: [makeChunk({ chunk_id: "sec-1", content: "Security Only Evidence" })],
      }),
      status: "strong",
    };
    const criticBundle = {
      retrieval_bundle: makeBundle({
        role_id: "critic-reviewer",
        selected: [makeChunk({ chunk_id: "critic-1", content: "Critic Only Evidence" })],
      }),
      status: "strong",
    };

    // Single role-scoped packetKnowledge does NOT leak to Critic Reviewer
    const singleManifest = buildDispatchManifest({
      packetFile: "test.md",
      packetContent: "Packet",
      chainRoles,
      cwd: TMP_DIR,
      packetKnowledge: secBundle,
    });
    assert.ok(singleManifest.steps[0].systemPrompt.includes("Security Only Evidence"));
    assert.ok(singleManifest.steps[0].knowledge !== null);
    assert.ok(!singleManifest.steps[1].systemPrompt.includes("Security Only Evidence"));
    assert.equal(singleManifest.steps[1].knowledge, null);

    // knowledgeByRole routes each role its own bundle
    const multiManifest = buildDispatchManifest({
      packetFile: "test.md",
      packetContent: "Packet",
      chainRoles,
      cwd: TMP_DIR,
      knowledgeByRole: {
        "Security Reviewer": secBundle,
        "critic-reviewer": criticBundle,
      },
    });
    assert.ok(multiManifest.steps[0].systemPrompt.includes("Security Only Evidence"));
    assert.ok(!multiManifest.steps[0].systemPrompt.includes("Critic Only Evidence"));
    assert.ok(multiManifest.steps[1].systemPrompt.includes("Critic Only Evidence"));
    assert.ok(!multiManifest.steps[1].systemPrompt.includes("Security Only Evidence"));

    // Explicit entry.knowledge wins over knowledgeByRole, and missing roles in knowledgeByRole resolve to null
    const overrideManifest = buildDispatchManifest({
      packetFile: "test.md",
      packetContent: "Packet",
      chainRoles: [
        { role: { name: "Security Reviewer", pack: "security" }, knowledge: criticBundle },
        { role: { name: "Critic Reviewer", pack: "core" } },
      ],
      cwd: TMP_DIR,
      knowledgeByRole: { "Security Reviewer": secBundle },
    });
    assert.ok(overrideManifest.steps[0].systemPrompt.includes("Critic Only Evidence"));
    assert.equal(overrideManifest.steps[1].knowledge, null);
  });

  it("autoConfigureKnowledge degrades cleanly on missing engine/ingester and loads via corePath, and runCommand wires CLI flags", async () => {
    const corpusFile = join(TMP_DIR, "fixture.json");
    writeFileSync(corpusFile, JSON.stringify({ documents: [] }), "utf8");

    // Missing ingestFixtureCorpus -> no-ingester
    const noIngest = await autoConfigureKnowledge({
      cwd: TMP_DIR,
      corpusPath: corpusFile,
      coreModule: { CorpusStore: class {}, retrieve: () => ({}) },
    });
    assert.equal(noIngest.configured, false);
    assert.equal(noIngest.source, "no-ingester");

    // Invalid coreModule -> no-engine
    const noEngine = await autoConfigureKnowledge({
      cwd: TMP_DIR,
      corpusPath: corpusFile,
      coreModule: {},
    });
    assert.equal(noEngine.configured, false);
    assert.equal(noEngine.source, "no-engine");

    // Real dynamic ESM import via corePath
    const fakeCorePath = join(TMP_DIR, "fake-knowledge-core.mjs");
    writeFileSync(
      fakeCorePath,
      `export class CorpusStore { constructor(p) { this.path = p; } }
       export function ingestFixtureCorpus(store, file) { store.loaded = file; }
       export async function retrieve({ roleId }) {
         return {
           version: "1.0",
           role_id: roleId,
           summary: { selected_count: 1, stale_count: 0, forbidden_hits: 1 },
           selected: [{
             chunk_id: "dyn-1",
             content: "Dynamic core evidence",
             metadata: { trust_tier: "authoritative", freshness: { status: "fresh" } },
             citation: { reference: "Dynamic [1]" },
           }],
           provenance: { trust_posture: "strong", freshness_posture: "fresh" },
           warnings: [{ code: "FORBIDDEN_SOURCE_HIT", message: "Filtered" }],
         };
       }`,
      "utf8",
    );
    const loadedViaPath = await autoConfigureKnowledge({
      cwd: TMP_DIR,
      corpusPath: corpusFile,
      corePath: fakeCorePath,
      force: true,
    });
    assert.equal(loadedViaPath.configured, true);
    assert.equal(loadedViaPath.source, "fixture");

    // Exercise deriveStatus forbidden_hit strong path via live retrieveForDispatch with an overlay
    const rolesDir = join(TMP_DIR, "roles");
    mkdirSync(rolesDir, { recursive: true });
    writeFileSync(
      join(rolesDir, "security-reviewer.json"),
      JSON.stringify({ version: "1.0", role_id: "security-reviewer" }),
      "utf8",
    );
    const prevRolesDir = process.env.ROLEOS_KNOWLEDGE_ROLES;
    process.env.ROLEOS_KNOWLEDGE_ROLES = rolesDir;
    try {
      const res = await retrieveForDispatch({ roleId: "security-reviewer", taskText: "audit" });
      assert.equal(res.fallback.state, "forbidden_hit");
      assert.equal(res.status, "strong");
    } finally {
      if (prevRolesDir === undefined) delete process.env.ROLEOS_KNOWLEDGE_ROLES;
      else process.env.ROLEOS_KNOWLEDGE_ROLES = prevRolesDir;
    }

    // Exercise runCommand CLI flag parsing (--knowledge-db & --knowledge-corpus)
    const prevCwd = process.cwd();
    const dbFile = join(TMP_DIR, "cli-corpus.db");
    writeFileSync(dbFile, "", "utf8");
    const origLog = console.log;
    console.log = () => {};
    try {
      process.chdir(TMP_DIR);
      await runCommand([
        `--knowledge-db=${dbFile}`,
        `--knowledge-corpus=${corpusFile}`,
        "Review authentication boundaries",
      ]);
    } finally {
      console.log = origLog;
      process.chdir(prevCwd);
    }
  });

  it("48878eac: corrupt local DB or fixture degrades cleanly during autoConfigureKnowledge and createPersistentRun", async () => {
    const corpusDb = join(TMP_DIR, ".claude", "knowledge", "corpus.db");
    writeFileSync(corpusDb, "not-a-valid-sqlite-database", "utf8");
    const throwingDbCore = {
      CorpusStore: class BrokenDbStore {
        constructor() { throw new Error("SQLITE_NOTADB: file is not a database"); }
      },
      ingestFixtureCorpus: () => {},
      retrieve: async () => makeBundle(),
    };

    const dbRes = await autoConfigureKnowledge({ cwd: TMP_DIR, coreModule: throwingDbCore });
    assert.equal(dbRes.configured, false);
    assert.equal(dbRes.source, "corrupt-corpus");
    assert.match(dbRes.error, /SQLITE_NOTADB/);
    assert.equal(isKnowledgeConfigured(), false);

    // createPersistentRun degrades cleanly without throwing when corpus.db is corrupt
    const runWithCorruptDb = await createPersistentRun(
      "Investigate payment webhook failures",
      TMP_DIR,
      { knowledgeCoreModule: throwingDbCore },
    );
    assert.ok(runWithCorruptDb.id.startsWith("run-"));
    assert.equal(runWithCorruptDb.knowledge, null);

    // Corrupt JSON fixture also degrades cleanly
    rmSync(corpusDb, { force: true });
    const corpusJson = join(TMP_DIR, ".claude", "knowledge", "corpus.json");
    writeFileSync(corpusJson, "{ invalid json", "utf8");
    const throwingFixtureCore = {
      CorpusStore: class MemStore {},
      ingestFixtureCorpus: () => { throw new SyntaxError("Unexpected token i in JSON"); },
      retrieve: async () => makeBundle(),
    };
    const fixtureRes = await autoConfigureKnowledge({ cwd: TMP_DIR, coreModule: throwingFixtureCore });
    assert.equal(fixtureRes.configured, false);
    assert.equal(fixtureRes.source, "corrupt-corpus");
    assert.match(fixtureRes.error, /Unexpected token/);
  });

  it("48878eac: reroute invalidates stale role knowledge and refreshStepKnowledge re-retrieves for the new role", async () => {
    const fakeCore = {
      CorpusStore: class FakeStore {
        constructor(path) { this.path = path; }
      },
      ingestFixtureCorpus: () => {},
      retrieve: async ({ roleId }) => makeBundle({
        role_id: roleId,
        selected: [makeChunk({ chunk_id: `chunk-${roleId}`, title: `Evidence for ${roleId}` })],
      }),
    };
    writeFileSync(join(TMP_DIR, ".claude", "knowledge", "corpus.db"), "db", "utf8");

    const run = await createPersistentRun(
      "Investigate and harden the payment webhook signature verification",
      TMP_DIR,
      { knowledgeCoreModule: fakeCore },
    );
    const origRole0 = run.steps[0].role;
    const origRoleId0 = origRole0.toLowerCase().replace(/\s+/g, "-");
    assert.equal(run.steps[0].knowledge.retrieval_bundle.role_id, origRoleId0);
    assert.equal(run.knowledge.retrieval_bundle.role_id, origRoleId0);

    // Sync reroute clears stale step.knowledge and run.knowledge (for step 0) immediately
    const targetRole = origRole0 === "Test Engineer" ? "Critic Reviewer" : "Test Engineer";
    const targetRoleId = targetRole.toLowerCase().replace(/\s+/g, "-");
    reroute(run, 0, targetRole, "Need specialized focus", TMP_DIR);
    assert.equal(run.steps[0].role, targetRole);
    assert.equal(run.steps[0].knowledge, null);
    assert.equal(run.knowledge, null);

    // Async refreshStepKnowledge attaches the NEW role's bundle (and updates run.knowledge for step 0)
    const refreshed = await refreshStepKnowledge(run, 0, TMP_DIR, { knowledgeCoreModule: fakeCore });
    assert.ok(refreshed);
    assert.equal(refreshed.retrieval_bundle.role_id, targetRoleId);
    assert.equal(run.steps[0].knowledge.retrieval_bundle.role_id, targetRoleId);
    assert.equal(run.knowledge.retrieval_bundle.role_id, targetRoleId);

    // CLI rerouteCommand also refreshes step knowledge when configured
    const prevCwd = process.cwd();
    const origLog = console.log;
    console.log = () => {};
    try {
      process.chdir(TMP_DIR);
      const nextRole = targetRole === "Test Engineer" ? "Critic Reviewer" : "Test Engineer";
      await rerouteCommand(["0", nextRole, "CLI reroute refresh"]);
    } finally {
      console.log = origLog;
      process.chdir(prevCwd);
    }

    // refreshStepKnowledge returns null cleanly when no corpus is configured
    resetKnowledgeConfiguration();
    rmSync(join(TMP_DIR, ".claude", "knowledge", "corpus.db"), { force: true });
    assert.equal(await refreshStepKnowledge(run, 0, TMP_DIR), null);
    assert.equal(await refreshStepKnowledge(run, 999, TMP_DIR), null);
  });
});
