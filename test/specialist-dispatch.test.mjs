import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dispatchSpecialist } from "../src/specialist/dispatch.mjs";
import { loadRegistry, saveRegistry, REGISTRY_SCHEMA } from "../src/specialist/registry.mjs";
import { readEvents } from "../src/specialist/events.mjs";
import { loadState, saveState, emptyState, getHalt } from "../src/specialist/state.mjs";
import { readFieldInputs } from "../src/specialist/field-log.mjs";
import { atomicWriteFileAsync } from "../src/fs-utils.mjs";

function tmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "roleos-specialist-dispatch-"));
  return {
    dir,
    paths: {
      registry: join(dir, "specialists.json"),
      state: join(dir, "state.json"),
      events: join(dir, "events.jsonl"),
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function writeRegistry(path, over = {}) {
  saveRegistry(path, {
    schema: REGISTRY_SCHEMA,
    specialists: [
      {
        role: "Verifier",
        backend_url: "http://127.0.0.1:8000",
        fallback: "claude",
        workload_quota: 0.7,
        active_version: "v1",
        versions: [
          {
            id: "v1",
            adapter_id: "adapter-1",
            base_model: "Qwen/Qwen3-7B",
            gate_threshold: 0.6,
            certified_level: "L1",
            exam_hash: "e",
            field_audit_window: 200,
            created_at: "2026-06-04T00:00:00Z",
            ...(over.versionOver || {}),
          },
        ],
        ...(over.entryOver || {}),
      },
    ],
    ...(over.regOver || {}),
  });
}

/** Drive the gate deterministically — always-pass classifier. */
const PASS = { scoreFn: () => 0.99, oodFn: () => false };

/** A canned httpFn that returns a successful specialist response. */
function specialistOk(verdict = "supported", adapter_id = "adapter-1") {
  return async () => ({
    ok: true,
    status: 200,
    json: { verdict, score: 0.9, adapter_id, base_model: "Qwen/Qwen3-7B", duration_ms: 100 },
    error: null,
  });
}

/** A canned httpFn that errors at the transport layer. */
const specialistErr = async () => ({ ok: false, status: 0, json: null, error: "timeout" });

const NOW = "2026-06-04T00:00:00Z";

// ── Happy path: specialist serves the dispatch ─────────────────────────────────────────────────

describe("dispatchSpecialist — happy path", () => {
  it("routes to specialist; result comes from the backend", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const { result, receipt } = await dispatchSpecialist({
        role: "Verifier",
        input: { claim: "x" },
        claudeFn: async () => { throw new Error("Claude should not be called on happy path"); },
        traceId: "t1",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk("supported"),
      });
      assert.equal(result, "supported");
      assert.equal(receipt.route, "specialist");
      assert.equal(receipt.source, "specialist");
      assert.equal(receipt.specialist_call.ok, true);
      assert.equal(receipt.specialist_call.adapter_id, "adapter-1");
    } finally { cleanup(); }
  });
});

// ── Gate-level fail-open: no specialist call, result from Claude ──────────────────────────────

describe("dispatchSpecialist — gate fails open", () => {
  it("when score is below threshold, calls Claude and never the specialist", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      let httpCalls = 0;
      const httpFn = async () => {
        httpCalls += 1;
        throw new Error("specialist should not be called");
      };
      const { result, receipt } = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn: async () => "claude-said-so",
        traceId: "t1",
        nowIso: NOW,
        paths,
        classifier: { scoreFn: () => 0.1, oodFn: () => false }, // below 0.6 threshold
        httpFn,
      });
      assert.equal(httpCalls, 0);
      assert.equal(result, "claude-said-so");
      assert.equal(receipt.route, "claude");
      assert.equal(receipt.source, "claude");
      assert.equal(receipt.decision.reason, "score_below_threshold");
      assert.equal(receipt.specialist_call, undefined);
    } finally { cleanup(); }
  });

  it("when no registry entry exists, falls open to Claude with reason no_registry_entry", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      // intentionally do NOT write a registry
      const { result, receipt } = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn: async () => "claude",
        traceId: "t1",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk(),
      });
      assert.equal(result, "claude");
      assert.equal(receipt.decision.reason, "no_registry_entry");
    } finally { cleanup(); }
  });
});

// ── Transport-level fail-open: gate routes to specialist, call fails, Claude takes over ───────

describe("dispatchSpecialist — transport fail-open", () => {
  it("specialist call failure → falls open to Claude", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const { result, receipt } = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn: async () => "claude-fallback",
        traceId: "t1",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistErr,
      });
      assert.equal(result, "claude-fallback");
      assert.equal(receipt.route, "specialist"); // gate's decision
      assert.equal(receipt.source, "claude");    // realized
      assert.equal(receipt.specialist_call.ok, false);
      assert.equal(receipt.specialist_call.error, "timeout");
    } finally { cleanup(); }
  });

  it("adapter_id echo mismatch → falls open to Claude", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const httpFn = async () => ({
        ok: true, status: 200, error: null,
        json: { verdict: "OK", adapter_id: "WRONG-ADAPTER", base_model: "Qwen", duration_ms: 10 },
      });
      const { result, receipt } = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn: async () => "claude-safe",
        traceId: "t1",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn,
      });
      assert.equal(result, "claude-safe");
      assert.equal(receipt.source, "claude");
      assert.equal(receipt.specialist_call.error, "adapter_id_mismatch");
    } finally { cleanup(); }
  });
});

// ── Shadow probe firing ───────────────────────────────────────────────────────────────────────

describe("dispatchSpecialist — shadow probe", () => {
  it("fires every K dispatches (K=2 to keep the test small)", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      let claudeCalls = 0;
      const claudeFn = async () => { claudeCalls += 1; return "supported"; };
      for (let i = 0; i < 4; i++) {
        const { shadowProbe } = await dispatchSpecialist({
          role: "Verifier",
          input: {},
          claudeFn,
          traceId: `t${i}`,
          nowIso: NOW,
          paths,
          classifier: PASS,
          httpFn: specialistOk("supported"),
          shadow: { K: 2 },
        });
        if (shadowProbe) await shadowProbe;
      }
      // Dispatches 2 and 4 should fire shadow probes → 2 extra Claude calls
      assert.equal(claudeCalls, 2);
      const probes = readEvents(paths.events, { kind: "shadow-probe" });
      assert.equal(probes.length, 2);
      assert.equal(probes[0].data.agreed, true);
    } finally { cleanup(); }
  });

  it("records disagreement when verdicts differ", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const claudeFn = async () => "unsupported"; // diverges from specialist
      const { shadowProbe } = await dispatchSpecialist({
        role: "Verifier", input: {}, claudeFn, traceId: "t1", nowIso: NOW, paths,
        classifier: PASS, httpFn: specialistOk("supported"), shadow: { K: 1 },
      });
      assert.ok(shadowProbe, "probe settlement handle must be returned");
      const settled = await shadowProbe;
      assert.equal(settled.agreed, false);
      const probes = readEvents(paths.events, { kind: "shadow-probe" });
      assert.equal(probes.length, 1);
      assert.equal(probes[0].data.agreed, false);
    } finally { cleanup(); }
  });

  it("runs shadow probes asynchronously off the response path by default", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      let probeSettled = false;
      const slowClaude = async () => {
        await new Promise((r) => setTimeout(r, 60));
        probeSettled = true;
        return "supported";
      };
      const { result, receipt, shadowProbe } = await dispatchSpecialist({
        role: "Verifier",
        input: { claim: "async-probe" },
        claudeFn: slowClaude,
        traceId: "t-async",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk("supported"),
        shadow: { K: 1 },
      });
      // Specialist verdict returns BEFORE slowClaude settles.
      assert.equal(result, "supported");
      assert.equal(probeSettled, false);
      assert.equal(receipt.shadow.fired, true);
      assert.equal(receipt.shadow.status, "pending");
      assert.ok(shadowProbe);

      const settled = await shadowProbe;
      assert.equal(probeSettled, true);
      assert.equal(settled.status, "settled");
      assert.equal(settled.agreed, true);
      assert.equal(readEvents(paths.events, { kind: "shadow-probe" }).length, 1);
    } finally { cleanup(); }
  });

  it("supports syncShadow: true for deterministic inline settlement", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      let probeSettled = false;
      const claudeFn = async () => {
        await new Promise((r) => setTimeout(r, 15));
        probeSettled = true;
        return "supported";
      };
      const { result, receipt } = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn,
        traceId: "t-sync",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk("supported"),
        shadow: { K: 1 },
        syncShadow: true,
      });
      assert.equal(result, "supported");
      assert.equal(probeSettled, true);
      assert.equal(receipt.shadow.status, "settled");
      assert.equal(receipt.shadow.agreed, true);
    } finally { cleanup(); }
  });

  it("handles incomparable shadow probes without recording a disagreement", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const { shadowProbe } = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn: async () => "abstain",
        agreeFn: () => null,
        traceId: "t-incomp",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk("supported"),
        shadow: { K: 1 },
      });
      const settled = await shadowProbe;
      assert.equal(settled.fired, false);
      assert.equal(settled.skipped, "incomparable");
      assert.equal(readEvents(paths.events, { kind: "shadow-probe" }).length, 0);
    } finally { cleanup(); }
  });
});

// ── Halt after rolling-window disagreement ────────────────────────────────────────────────────

describe("dispatchSpecialist — andon halt", () => {
  it("halts the role after N=5 probes with disagreement > tau", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      // Tiny window: K=1 (every dispatch is a probe), N=5, tau=0.4 → halt when ≥3/5 disagree
      const claudeFn = async () => "unsupported"; // always disagrees
      for (let i = 0; i < 5; i++) {
        const { shadowProbe } = await dispatchSpecialist({
          role: "Verifier", input: {}, claudeFn,
          traceId: `t${i}`, nowIso: NOW, paths,
          classifier: PASS, httpFn: specialistOk("supported"),
          shadow: { K: 1, N: 5, tau: 0.4 },
        });
        if (shadowProbe) await shadowProbe;
      }
      // After 5 disagreements, halt should fire
      const halts = readEvents(paths.events, { kind: "halt" });
      assert.equal(halts.length, 1);
      assert.equal(halts[0].role, "Verifier");
      const state = loadState(paths.state);
      const h = getHalt(state, "Verifier");
      assert.equal(h.halted, true);
      assert.match(h.reason, /halted/);
    } finally { cleanup(); }
  });

  it("after a halt, the gate refuses to route to the specialist (sticky)", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      // Trigger the halt with tight thresholds.
      const claudeFn = async () => "B";
      for (let i = 0; i < 5; i++) {
        const { shadowProbe } = await dispatchSpecialist({
          role: "Verifier", input: {}, claudeFn,
          traceId: `t${i}`, nowIso: NOW, paths,
          classifier: PASS, httpFn: specialistOk("A"), shadow: { K: 1, N: 5, tau: 0.4 },
        });
        if (shadowProbe) await shadowProbe;
      }
      // Now make a new dispatch and ensure the specialist HTTP is NOT called
      let httpCalls = 0;
      const watchedHttp = async () => { httpCalls += 1; return { ok: true, status: 200, json: { verdict: "A", adapter_id: "adapter-1" }, error: null }; };
      const { receipt } = await dispatchSpecialist({
        role: "Verifier", input: {}, claudeFn: async () => "B",
        traceId: "tFinal", nowIso: NOW, paths,
        classifier: PASS, httpFn: watchedHttp, shadow: { K: 1, N: 5, tau: 0.4 },
      });
      assert.equal(httpCalls, 0);
      assert.equal(receipt.decision.reason, "shadow_probe_halt");
      assert.equal(receipt.source, "claude");
    } finally { cleanup(); }
  });

  it("reloads latest state before persisting halt so concurrent dispatches do not drop updates", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry, { entryOver: { workload_quota: 1.0 } });
      let releaseProbe;
      const delayedClaude = () => new Promise((resolve) => { releaseProbe = () => resolve("B"); });

      // First dispatch triggers a slow shadow probe (N=1, K=1 -> will halt upon settlement)
      const first = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn: delayedClaude,
        traceId: "t-halt-1",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk("A"),
        shadow: { K: 1, N: 1, tau: 0.1 },
      });
      // While the probe is still pending, run 3 concurrent dispatches (K=99 so they don't probe)
      await Promise.all([1, 2, 3].map((i) =>
        dispatchSpecialist({
          role: "Verifier",
          input: {},
          claudeFn: async () => "A",
          traceId: `t-conc-${i}`,
          nowIso: NOW,
          paths,
          classifier: PASS,
          httpFn: specialistOk("A"),
          shadow: { K: 99 },
        }),
      ));
      // Now settle the halting probe
      releaseProbe();
      await first.shadowProbe;

      const state = loadState(paths.state);
      assert.equal(getHalt(state, "Verifier").halted, true, "halt must be persisted");
      assert.equal(state.dispatches.length, 4, "all 4 dispatches must be preserved (no lost updates)");
    } finally { cleanup(); }
  });

  it("surfaces STATE_PERSIST_ERROR via shadowProbe rejection and onShadowError hook", async () => {
    const { dir, paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry, { entryOver: { workload_quota: 1.0 } });
      // Place state path under a file blocker so saveState throws on halt persist
      const blocker = join(dir, "state-blocker");
      writeFileSync(blocker, "not-a-dir");
      const badStatePaths = { ...paths, state: join(blocker, "state.json") };

      const hookErrors = [];
      const { result, shadowProbe } = await dispatchSpecialist({
        role: "Verifier",
        input: {},
        claudeFn: async () => "B",
        traceId: "t-persist-err",
        nowIso: NOW,
        paths: badStatePaths,
        classifier: PASS,
        httpFn: specialistOk("A"),
        shadow: { K: 1, N: 1, tau: 0.1 },
        onShadowError: (err) => hookErrors.push(err),
      });
      assert.equal(result, "A");
      await assert.rejects(shadowProbe, (err) => err.code === "STATE_PERSIST_ERROR");
      assert.equal(hookErrors.length, 1);
      assert.equal(hookErrors[0].code, "STATE_PERSIST_ERROR");
    } finally { cleanup(); }
  });
});

// ── Receipt is a stable shape ─────────────────────────────────────────────────────────────────

describe("dispatchSpecialist — receipt shape", () => {
  it("schema, role, ts, trace_id, route, source, decision are present", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const { receipt } = await dispatchSpecialist({
        role: "Verifier", input: {}, claudeFn: async () => "x",
        traceId: "t1", nowIso: NOW, paths,
        classifier: PASS, httpFn: specialistOk(),
      });
      assert.equal(receipt.schema, "roleos-specialist-receipt/v1");
      assert.equal(receipt.role, "Verifier");
      assert.equal(receipt.ts, NOW);
      assert.equal(receipt.trace_id, "t1");
      assert.equal(typeof receipt.route, "string");
      assert.equal(typeof receipt.source, "string");
      assert.equal(typeof receipt.decision, "object");
    } finally { cleanup(); }
  });
});

// ── Field-input logging (S5) ───────────────────────────────────────────────────────────────────

describe("dispatchSpecialist — field-input logging", () => {
  it("logs one field-input observation per dispatch, co-located with the events ledger", async () => {
    const { dir, paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      await dispatchSpecialist({
        role: "Verifier", input: { claim: "alpha" }, claudeFn: async () => "x",
        traceId: "t1", nowIso: NOW, paths, classifier: PASS, httpFn: specialistOk("supported"),
      });
      const rows = readFieldInputs(join(dir, "specialist-field-log.jsonl"), { role: "Verifier" });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].route, "specialist");
      assert.equal(rows[0].source, "specialist");
      assert.match(rows[0].input_sha256, /^[0-9a-f]{64}$/);
      assert.ok(rows[0].input.includes("alpha"));
    } finally { cleanup(); }
  });

  it("logs both routes — a Claude-routed (gate fail-open) dispatch records source=claude", async () => {
    const { dir, paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      await dispatchSpecialist({
        role: "Verifier", input: { claim: "beta" }, claudeFn: async () => "claude-said-so",
        traceId: "t1", nowIso: NOW, paths,
        classifier: { scoreFn: () => 0.1, oodFn: () => false }, httpFn: specialistOk(),
      });
      const rows = readFieldInputs(join(dir, "specialist-field-log.jsonl"));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].route, "claude");
      assert.equal(rows[0].source, "claude");
    } finally { cleanup(); }
  });

  it("a logging failure never breaks a dispatch (best-effort contract)", async () => {
    const { dir, paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      // Point the field log at a path whose parent is a FILE, so mkdir/append throws internally.
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "x");
      const { result } = await dispatchSpecialist({
        role: "Verifier", input: {}, claudeFn: async () => "x",
        traceId: "t1", nowIso: NOW, paths: { ...paths, fieldLog: join(blocker, "field-log.jsonl") },
        classifier: PASS, httpFn: specialistOk("supported"),
      });
      assert.equal(result, "supported"); // dispatch still succeeded despite the logging error
    } finally { cleanup(); }
  });

  it("respects an explicit paths.fieldLog override", async () => {
    const { dir, paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const custom = join(dir, "custom-field-log.jsonl");
      await dispatchSpecialist({
        role: "Verifier", input: {}, claudeFn: async () => "x",
        traceId: "t1", nowIso: NOW, paths: { ...paths, fieldLog: custom },
        classifier: PASS, httpFn: specialistOk(),
      });
      assert.equal(readFieldInputs(custom).length, 1);
      assert.equal(readFieldInputs(join(dir, "specialist-field-log.jsonl")).length, 0);
    } finally { cleanup(); }
  });
});

// ── Corrupt-state fallback preserves sticky halts and routes back to Claude (458bb073) ────────

describe("dispatchSpecialist — corrupt state fallback (458bb073)", () => {
  it("routes to Claude with state_unreadable on corrupt JSON state without calling specialist or wiping state file", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      const corruptRaw = "{ not valid json — sticky halt must not be wiped";
      writeFileSync(paths.state, corruptRaw, "utf8");

      let httpCalled = false;
      const { result, receipt, shadowProbe } = await dispatchSpecialist({
        role: "Verifier",
        input: { claim: "c1" },
        claudeFn: async () => "claude-safe-fallback",
        traceId: "t-corrupt-1",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: async () => {
          httpCalled = true;
          return { ok: true, status: 200, json: { verdict: "bad", adapter_id: "adapter-1" }, error: null };
        },
      });

      assert.equal(httpCalled, false, "specialist backend must never be called when state is corrupt");
      assert.equal(result, "claude-safe-fallback");
      assert.equal(shadowProbe, null);
      assert.equal(receipt.route, "claude");
      assert.equal(receipt.source, "claude");
      assert.equal(receipt.decision.reason, "state_unreadable");
      assert.match(receipt.decision.detail, /STATE_PARSE_ERROR/);
      // Corrupt state file must remain untouched on disk (never silently reset to emptyState)
      const { readFileSync } = await import("node:fs");
      assert.equal(readFileSync(paths.state, "utf8"), corruptRaw);
    } finally { cleanup(); }
  });

  it("routes to Claude with state_unreadable on schema-mismatched state file", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      writeFileSync(paths.state, JSON.stringify({ schema: "wrong-schema/v99", halts: {} }), "utf8");

      const { result, receipt } = await dispatchSpecialist({
        role: "Verifier",
        input: { claim: "c2" },
        claudeFn: async () => "claude-schema-fallback",
        traceId: "t-corrupt-2",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk(),
      });

      assert.equal(result, "claude-schema-fallback");
      assert.equal(receipt.route, "claude");
      assert.equal(receipt.source, "claude");
      assert.equal(receipt.decision.reason, "state_unreadable");
      assert.match(receipt.decision.detail, /STATE_SCHEMA_MISMATCH/);
    } finally { cleanup(); }
  });
});

// ── Caching & async persistence without sacrificing invalidation or fail-closed safety (545236fb)

describe("dispatchSpecialist — cached reads and async state/field persistence (545236fb)", () => {
  it("reuses stat-cached registry & state across repeated dispatches and immediately reflects external edits", async () => {
    const { paths, cleanup } = tmpDir();
    try {
      writeRegistry(paths.registry);
      for (let i = 0; i < 6; i++) {
        const { result, receipt } = await dispatchSpecialist({
          role: "Verifier",
          input: { claim: `c-${i}` },
          claudeFn: async () => "claude-unused",
          traceId: `t-cache-${i}`,
          nowIso: NOW,
          paths,
          classifier: PASS,
          httpFn: specialistOk(`verdict-${i}`),
        });
        assert.equal(result, `verdict-${i}`);
        assert.equal(receipt.source, "specialist");
      }

      const st = loadState(paths.state);
      assert.equal(st.dispatches.length, 6);
      assert.equal(st.roles.Verifier.probe_counter, 6);

      // Registry update via saveRegistry invalidates the cache immediately
      writeRegistry(paths.registry, { entryOver: { active_version: null } });
      const afterDeactivate = await dispatchSpecialist({
        role: "Verifier",
        input: { claim: "after-deactivate" },
        claudeFn: async () => "claude-after-deactivate",
        traceId: "t-cache-deact",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk("should-not-run"),
      });
      assert.equal(afterDeactivate.result, "claude-after-deactivate");
      assert.equal(afterDeactivate.receipt.source, "claude");

      // External state corruption still busts the cache and fails closed
      writeRegistry(paths.registry);
      writeFileSync(paths.state, "{corrupt-after-cache", "utf8");
      const afterCorrupt = await dispatchSpecialist({
        role: "Verifier",
        input: { claim: "after-corrupt" },
        claudeFn: async () => "claude-safe",
        traceId: "t-cache-corrupt",
        nowIso: NOW,
        paths,
        classifier: PASS,
        httpFn: specialistOk("should-not-run"),
      });
      assert.equal(afterCorrupt.result, "claude-safe");
      assert.equal(afterCorrupt.receipt.decision.reason, "state_unreadable");
    } finally { cleanup(); }
  });

  it("covers loadRegistry cache-key/error/ENOENT branches, v1 state caching, and atomicWriteFileAsync overwrite/error cleanup", async () => {
    const { dir, paths, cleanup } = tmpDir();
    try {
      // Missing registry (ENOENT) -> empty without errors
      const missing = loadRegistry(join(dir, "missing-specialists.json"));
      assert.equal(missing.byRole.size, 0);
      assert.equal(missing.errors.length, 0);

      // Corrupt JSON registry -> parse error, not cached
      const badJsonPath = join(dir, "bad-json.json");
      writeFileSync(badJsonPath, "{not-json", "utf8");
      const parsedBad = loadRegistry(badJsonPath);
      assert.ok(parsedBad.errors.length > 0);
      assert.match(parsedBad.errors[0], /parse error/);

      // Schema-invalid registry -> validation errors, not cached
      const badSchemaPath = join(dir, "bad-schema.json");
      writeFileSync(badSchemaPath, JSON.stringify({ schema: "wrong/v0", specialists: [] }), "utf8");
      const invalidReg = loadRegistry(badSchemaPath);
      assert.ok(invalidReg.errors.length > 0);

      // Valid registry with allowedHosts array cache key (miss then hit)
      writeRegistry(paths.registry);
      const r1 = loadRegistry(paths.registry, { allowedHosts: ["127.0.0.1", "localhost"] });
      const r2 = loadRegistry(paths.registry, { allowedHosts: ["localhost", "127.0.0.1"] });
      assert.equal(r1.byRole.size, 1);
      assert.equal(r2.byRole.get("Verifier").active_version, "v1");

      // v1 state migration + cached hit + saveState error eviction
      const v1Path = join(dir, "state-v1.json");
      writeFileSync(
        v1Path,
        JSON.stringify({
          schema: "roleos-specialist-state/v1",
          roles: { Verifier: { dispatch_timestamps: [1000, 2000], probe_counter: 1, halt: null } },
        }),
        "utf8",
      );
      const s1 = loadState(v1Path);
      const s2 = loadState(v1Path);
      assert.equal(s1.dispatches.length, 2);
      assert.equal(s2.dispatches.length, 2);

      // atomicWriteFileAsync create, overwrite, and directory-target failure cleanup
      const targetFile = join(dir, "nested", "out.json");
      await atomicWriteFileAsync(targetFile, '{"v":1}\n');
      await atomicWriteFileAsync(targetFile, '{"v":2}\n');
      assert.equal(readFileSync(targetFile, "utf8"), '{"v":2}\n');

      const dirTarget = join(dir, "cannot-overwrite-dir");
      mkdirSync(dirTarget);
      await assert.rejects(() => atomicWriteFileAsync(dirTarget, "fail"));
      assert.throws(() => saveState(dirTarget, emptyState()));
    } finally { cleanup(); }
  });
});
