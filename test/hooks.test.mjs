import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  generateHooksConfig,
  DEFAULT_PRE_TOOL_USE_MATCHER,
  checkRoleEnvelope,
  getSessionState,
  saveSessionState,
  onSessionStart,
  onPromptSubmit,
  onPreToolUse,
  onSubagentStart,
  onSubagentStop,
  onStop,
  scaffoldHooks,
  loadToolContracts,
  conformanceAdvisory,
  generatePreToolUseScript,
} from "../src/hooks.mjs";
import { TOOL_PROFILES } from "../src/tool-profiles.mjs";

// Scratch dir lives in the OS tmpdir so an interrupted run never litters the repo root.
const TEST_DIR = join(tmpdir(), `roleos-test-hooks-${process.pid}`);

function cleanup() {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
}

function setup() {
  cleanup();
  mkdirSync(join(TEST_DIR, ".claude", "hooks"), { recursive: true });
  mkdirSync(join(TEST_DIR, ".claude", "agents"), { recursive: true });
}

// ── Config generation ─────────────────────────────────────────────────────────

describe("generateHooksConfig", () => {
  it("generates config with all 6 lifecycle hooks including SubagentStop", () => {
    const config = generateHooksConfig();
    assert.ok(config.hooks.SessionStart);
    assert.ok(config.hooks.UserPromptSubmit);
    assert.ok(config.hooks.PreToolUse);
    assert.ok(config.hooks.SubagentStart);
    assert.ok(config.hooks.SubagentStop);
    assert.ok(config.hooks.Stop);
  });

  it("each hook has a command entry", () => {
    const config = generateHooksConfig();
    for (const [event, matchers] of Object.entries(config.hooks)) {
      assert.ok(matchers[0].hooks[0].command, `${event} missing command`);
      assert.ok(matchers[0].hooks[0].command.includes(".claude/hooks/"), `${event} command path wrong`);
    }
  });

  it("matches non-read tools plus Read/Glob/Grep (for state-key protection) by default and supports opt-in allTools", () => {
    const def = generateHooksConfig();
    assert.equal(def.hooks.PreToolUse[0].matcher, DEFAULT_PRE_TOOL_USE_MATCHER);
    assert.equal(
      def.hooks.PreToolUse[0].matcher,
      "Bash|Read|Glob|Grep|Write|Edit|MultiEdit|NotebookEdit|WebFetch|WebSearch|Agent|mcp__.*",
    );

    const all = generateHooksConfig({ allTools: true });
    assert.equal(all.hooks.PreToolUse[0].matcher, "");
  });
});

// ── Session state ─────────────────────────────────────────────────────────────

describe("session state", () => {
  before(setup);
  afterEach(cleanup);

  it("returns empty state when no file exists", () => {
    setup();
    const state = getSessionState(TEST_DIR);
    assert.equal(state.routeCardPresent, false);
    assert.equal(state.promptCount, 0);
  });

  it("saves and reads state", () => {
    setup();
    const state = { routeCardPresent: true, activeRole: "Test Engineer", promptCount: 5 };
    saveSessionState(TEST_DIR, state);
    const loaded = getSessionState(TEST_DIR);
    assert.equal(loaded.routeCardPresent, true);
    assert.equal(loaded.activeRole, "Test Engineer");
  });
});

// ── SessionStart ──────────────────────────────────────────────────────────────

describe("onSessionStart", () => {
  before(setup);
  afterEach(cleanup);

  it("initializes session state", () => {
    setup();
    onSessionStart({ cwd: TEST_DIR, session_id: "test-123" });
    const state = getSessionState(TEST_DIR);
    assert.equal(state.sessionId, "test-123");
    assert.ok(state.startedAt);
    assert.equal(state.routeCardPresent, false);
  });

  it("adds context when Role OS is initialized", () => {
    setup();
    const result = onSessionStart({ cwd: TEST_DIR });
    assert.ok(result.addContext);
    assert.ok(result.addContext.includes("Role OS"));
  });

  it("returns empty when Role OS is not initialized", () => {
    cleanup();
    mkdirSync(TEST_DIR, { recursive: true });
    const result = onSessionStart({ cwd: TEST_DIR });
    assert.equal(result.addContext, undefined);
  });
});

// ── UserPromptSubmit ──────────────────────────────────────────────────────────

describe("onPromptSubmit", () => {
  before(setup);
  afterEach(cleanup);

  it("increments prompt count", () => {
    setup();
    saveSessionState(TEST_DIR, { promptCount: 0, substantivePrompts: 0 });
    onPromptSubmit({ cwd: TEST_DIR, prompt: "hello" });
    const state = getSessionState(TEST_DIR);
    assert.equal(state.promptCount, 1);
  });

  it("classifies substantial prompts", () => {
    setup();
    saveSessionState(TEST_DIR, { promptCount: 0, substantivePrompts: 0 });
    onPromptSubmit({ cwd: TEST_DIR, prompt: "implement the roleos execute command that reads dispatch manifests and shows the plan" });
    const state = getSessionState(TEST_DIR);
    assert.equal(state.substantivePrompts, 1);
  });

  it("does not classify short prompts as substantial", () => {
    setup();
    saveSessionState(TEST_DIR, { promptCount: 0, substantivePrompts: 0 });
    onPromptSubmit({ cwd: TEST_DIR, prompt: "what is this?" });
    const state = getSessionState(TEST_DIR);
    assert.equal(state.substantivePrompts, 0);
  });

  it("warns on 2nd substantial prompt without route card", () => {
    setup();
    saveSessionState(TEST_DIR, { promptCount: 1, substantivePrompts: 1, routeCardPresent: false });
    const result = onPromptSubmit({ cwd: TEST_DIR, prompt: "now implement the second feature with tests and full documentation updates" });
    assert.ok(result.addContext);
    assert.ok(result.addContext.includes("route card"));
  });

  it("does not warn when route card is present", () => {
    setup();
    saveSessionState(TEST_DIR, { promptCount: 1, substantivePrompts: 1, routeCardPresent: true });
    const result = onPromptSubmit({ cwd: TEST_DIR, prompt: "implement the feature with tests and full documentation updates please" });
    assert.equal(result.addContext, undefined);
  });
});

// ── PreToolUse ────────────────────────────────────────────────────────────────

describe("onPreToolUse", () => {
  before(setup);
  afterEach(cleanup);

  it("records tool usage", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], substantivePrompts: 0 });
    onPreToolUse({ cwd: TEST_DIR, tool_name: "Read" });
    const state = getSessionState(TEST_DIR);
    assert.ok(state.toolsUsed.includes("Read"));
  });

  it("flags write tools without route card after substantial work", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], routeCardPresent: false, substantivePrompts: 3 });
    const result = onPreToolUse({ cwd: TEST_DIR, tool_name: "Bash" });
    assert.ok(result.addContext);
    assert.ok(result.addContext.includes("Bash"));
  });

  it("does not flag read-only tools", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], routeCardPresent: false, activeRole: "Test", activePack: "feature", substantivePrompts: 3 });
    const result = onPreToolUse({ cwd: TEST_DIR, tool_name: "Read" });
    assert.ok(!result.addContext || result.allow);
  });

  it("enforces role envelope for read-only roles even when activePack is null", () => {
    setup();
    const readOnlyRoles = Object.entries(TOOL_PROFILES)
      .filter(([, tools]) => tools.length === 3 && tools.every((t) => ["Read", "Glob", "Grep"].includes(t)))
      .map(([role]) => role);
    assert.ok(readOnlyRoles.length >= 15);

    for (const role of readOnlyRoles) {
      saveSessionState(TEST_DIR, { toolsUsed: [], activeRole: role, activePack: null });
      for (const tool of ["Bash", "Write", "Edit", "NotebookEdit"]) {
        const res = onPreToolUse({ cwd: TEST_DIR, tool_name: tool });
        assert.ok(res.deny, `${role} must deny ${tool}`);
        assert.match(res.deny.reason, new RegExp(role));
        assert.match(res.deny.reason, new RegExp(tool));
      }
      const readRes = onPreToolUse({ cwd: TEST_DIR, tool_name: "Read" });
      assert.equal(readRes.deny, undefined);
    }
  });

  it("allows Backend Engineer write tools and denies unlisted tools like NotebookEdit", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], activeRole: "Backend Engineer", activePack: null });
    for (const tool of ["Read", "Glob", "Grep", "Bash", "Write", "Edit"]) {
      assert.equal(onPreToolUse({ cwd: TEST_DIR, tool_name: tool }).deny, undefined);
    }
    const nb = onPreToolUse({ cwd: TEST_DIR, tool_name: "NotebookEdit" });
    assert.ok(nb.deny);
    assert.match(nb.deny.reason, /Backend Engineer/);
    assert.match(nb.deny.reason, /NotebookEdit/);
  });

  it("fails closed to Read/Glob/Grep for unknown activeRole and skips filtering when null", () => {
    assert.equal(checkRoleEnvelope(null, "Bash").allowed, true);
    assert.equal(checkRoleEnvelope("toString", "Bash").allowed, false);
    assert.deepEqual(checkRoleEnvelope("Unknown Role", "Bash").allowedTools, ["Read", "Glob", "Grep"]);

    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], activeRole: "Unknown Role", activePack: null });
    assert.ok(onPreToolUse({ cwd: TEST_DIR, tool_name: "Bash" }).deny);
    assert.equal(onPreToolUse({ cwd: TEST_DIR, tool_name: "Grep" }).deny, undefined);
  });

  it("denies disallowed tools BEFORE running advisory conformance checks", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], activeRole: "Seam Auditor", activePack: null });
    const catalog = {
      Bash: {
        contract: "command required",
        params: [{ name: "command", type: "string", required: true }],
        constraints: [],
      },
    };
    const r = onPreToolUse({ cwd: TEST_DIR, tool_name: "Bash", tool_input: {} }, { toolContracts: catalog });
    assert.ok(r.deny, "role envelope must deny before advisory conformance");
    assert.equal(r.addContext, undefined);
  });
});

// ── PreToolUse — Tool-Call Conformance floor (wedge #1 live seam) ───────────────

describe("onPreToolUse conformance floor", () => {
  before(setup);
  afterEach(cleanup);

  const catalog = {
    split_traffic: {
      contract: "weights must sum to 100",
      params: [{ name: "weights", type: "array", required: true }],
      constraints: [{ kind: "sum", op: "eq", of: "weights", vs: { value: 100 } }],
    },
    assign_seat: {
      contract: "seat must be available",
      params: [{ name: "seat", type: "string", required: true }],
      constraints: [{ kind: "member", field: "seat", in: { state: "available" } }],
      state_struct: { available: ["12A", "12B"] },
    },
  };

  it("attaches an advisory when a catalogued call violates the floor", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], substantivePrompts: 0 });
    const r = onPreToolUse({ cwd: TEST_DIR, tool_name: "split_traffic", tool_input: { weights: [60, 30] } }, { toolContracts: catalog });
    assert.ok(r.addContext && r.addContext.includes("NONCONFORMANT"), "should flag the sum violation");
    assert.ok(r.addContext.includes("split_traffic"));
  });

  it("stays quiet on a conformant call", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [], substantivePrompts: 0 });
    const r = onPreToolUse({ cwd: TEST_DIR, tool_name: "split_traffic", tool_input: { weights: [60, 40] } }, { toolContracts: catalog });
    assert.equal(r.addContext, undefined);
  });

  it("uses state_struct for member/STATE checks", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [] });
    const bad = onPreToolUse({ cwd: TEST_DIR, tool_name: "assign_seat", tool_input: { seat: "30F" } }, { toolContracts: catalog });
    assert.ok(bad.addContext && bad.addContext.includes("NONCONFORMANT"));
    const ok = onPreToolUse({ cwd: TEST_DIR, tool_name: "assign_seat", tool_input: { seat: "12A" } }, { toolContracts: catalog });
    assert.equal(ok.addContext, undefined);
  });

  it("is a no-op for uncatalogued tools", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [] });
    const r = onPreToolUse({ cwd: TEST_DIR, tool_name: "SomeUnknownTool", tool_input: { x: 1 } }, { toolContracts: catalog });
    assert.equal(r.addContext, undefined);
  });

  it("NEVER denies — advisory only", () => {
    setup();
    saveSessionState(TEST_DIR, { toolsUsed: [] });
    const r = onPreToolUse({ cwd: TEST_DIR, tool_name: "split_traffic", tool_input: { weights: [1, 2] } }, { toolContracts: catalog });
    assert.equal(r.deny, undefined);
  });
});

describe("loadToolContracts + conformanceAdvisory", () => {
  before(setup);
  afterEach(cleanup);

  it("loadToolContracts returns {} when the catalog is absent", () => {
    setup();
    assert.deepEqual(loadToolContracts(TEST_DIR), {});
  });

  it("loadToolContracts reads a written catalog", () => {
    setup();
    mkdirSync(join(TEST_DIR, ".claude", "role-os"), { recursive: true });
    writeFileSync(join(TEST_DIR, ".claude", "role-os", "tool-contracts.json"), JSON.stringify({ t: { contract: "c", params: [], constraints: [] } }));
    assert.ok(loadToolContracts(TEST_DIR).t);
  });

  it("loadToolContracts caches unchanged files and reloads immediately on change", () => {
    setup();
    const catDir = join(TEST_DIR, ".claude", "role-os");
    const catPath = join(catDir, "tool-contracts.json");
    mkdirSync(catDir, { recursive: true });
    writeFileSync(catPath, JSON.stringify({ t1: { contract: "c1", params: [], constraints: [] } }));
    const first = loadToolContracts(TEST_DIR);
    const second = loadToolContracts(TEST_DIR);
    assert.equal(first, second, "unchanged file must return cached object");
    assert.ok(first.t1);

    writeFileSync(catPath, JSON.stringify({ t1: { contract: "c1", params: [], constraints: [] }, t2: { contract: "c2", params: [], constraints: [] } }));
    const third = loadToolContracts(TEST_DIR);
    assert.notEqual(third, first, "changed file must reload immediately");
    assert.ok(third.t2);

    rmSync(catPath);
    assert.deepEqual(loadToolContracts(TEST_DIR), {});
  });

  it("getSessionState caches unchanged files and isolates caller mutations", () => {
    setup();
    saveSessionState(TEST_DIR, { activeRole: "Judge", toolsUsed: ["Read"] });
    const a = getSessionState(TEST_DIR);
    a.toolsUsed.push("MutatedInMemory");
    const b = getSessionState(TEST_DIR);
    assert.deepEqual(b.toolsUsed, ["Read"], "mutating returned state must not corrupt cache");
  });

  it("generatePreToolUseScript supports optional contractTools early-skip list", () => {
    const script = generatePreToolUseScript({ contractTools: ["Bash", "Edit"] });
    assert.ok(script.includes('["Bash","Edit"]'));
    assert.ok(script.includes("CONTRACT_TOOLS.has(toolName)"));
  });

  it("conformanceAdvisory is fail-safe and returns null off-catalog", () => {
    assert.equal(conformanceAdvisory(TEST_DIR, "x", {}, { toolContracts: {} }), null);
    assert.equal(conformanceAdvisory(TEST_DIR, "x", null, { toolContracts: null }), null);
  });
});

describe("generatePreToolUseScript wiring", () => {
  before(setup);
  afterEach(cleanup);

  it("the scaffolded pre-tool-use hook wires the deterministic conformance floor without dynamic node_modules import (190530a8)", () => {
    setup();
    scaffoldHooks(TEST_DIR);
    const script = readFileSync(join(TEST_DIR, ".claude", "hooks", "pre-tool-use.mjs"), "utf-8");
    assert.ok(script.includes("tool-contracts.json"), "reads the contract catalog");
    assert.ok(script.includes("contractFloor"), "runs the contract floor");
    assert.ok(script.includes("NONCONFORMANT"), "emits an advisory verdict");
    assert.ok(script.includes("./conformance-floor.mjs"), "statically imports co-scaffolded conformance-floor.mjs");
    assert.doesNotMatch(script, /node_modules/, "must NEVER reference writable node_modules");
    assert.doesNotMatch(script, /\bimport\s*\(/, "must NEVER dynamically import arbitrary paths");
  });

  it("the scaffolded pre-tool-use hook emits the current PreToolUse wire shape (not the ignored bare addContext)", () => {
    setup();
    scaffoldHooks(TEST_DIR);
    const script = readFileSync(join(TEST_DIR, ".claude", "hooks", "pre-tool-use.mjs"), "utf-8");
    assert.ok(script.includes("hookSpecificOutput"), "uses hookSpecificOutput");
    assert.ok(script.includes('hookEventName: "PreToolUse"'), "tags hookEventName PreToolUse");
    assert.ok(script.includes("additionalContext"), "injects via additionalContext");
    assert.ok(script.includes("process.exit(0)"), "exits 0 — advisory, never blocks");
    // The bug: a bare console.log(JSON.stringify({ addContext: ... })) is IGNORED by Claude Code.
    assert.ok(
      !/JSON\.stringify\(\{\s*addContext/.test(script),
      "must NOT emit the ignored bare { addContext } stdout shape",
    );
  });
});

// ── Generated hook scripts: per-event wire protocol ─────────────────────────────

describe("scaffolded hook scripts use the correct per-event wire protocol", () => {
  before(setup);
  afterEach(cleanup);

  // Each context-injecting hook must emit hookSpecificOutput.{hookEventName,additionalContext} + exit 0.
  // A bare { addContext } is silently ignored by current Claude Code (the shipped-generator bug).
  const expectedEvent = {
    "session-start.mjs": "SessionStart",
    "prompt-submit.mjs": "UserPromptSubmit",
    "pre-tool-use.mjs": "PreToolUse",
    "subagent-start.mjs": "SubagentStart",
    "subagent-stop.mjs": "SubagentStop",
    "stop.mjs": "Stop",
  };

  for (const [file, event] of Object.entries(expectedEvent)) {
    it(`${file} injects context via hookSpecificOutput (hookEventName "${event}") + exit 0`, () => {
      setup();
      scaffoldHooks(TEST_DIR);
      const script = readFileSync(join(TEST_DIR, ".claude", "hooks", file), "utf-8");
      assert.ok(script.includes("hookSpecificOutput"), `${file} uses hookSpecificOutput`);
      assert.ok(script.includes(`hookEventName: "${event}"`), `${file} tags hookEventName ${event}`);
      assert.ok(script.includes("additionalContext"), `${file} injects via additionalContext`);
      assert.ok(script.includes("process.exit(0)"), `${file} exits 0`);
      assert.ok(
        !/JSON\.stringify\(\{\s*addContext/.test(script),
        `${file} must NOT emit the ignored bare { addContext } stdout shape`,
      );
    });
  }
});

// ── SubagentStart ─────────────────────────────────────────────────────────────

describe("onSubagentStart", () => {
  before(setup);
  afterEach(cleanup);

  it("injects role context when active", () => {
    setup();
    saveSessionState(TEST_DIR, { activeRole: "Backend Engineer", activePack: "feature" });
    const result = onSubagentStart({ cwd: TEST_DIR });
    assert.ok(result.addContext);
    assert.ok(result.addContext.includes("Backend Engineer"));
  });

  it("returns empty when no active role", () => {
    setup();
    saveSessionState(TEST_DIR, { activeRole: null });
    const result = onSubagentStart({ cwd: TEST_DIR });
    assert.equal(result.addContext, undefined);
  });

  it("61efe974: allows Agent delegation for Orchestrator and Swarm Coordinator, denies for non-delegating roles", () => {
    setup();
    for (const role of ["Orchestrator", "Swarm Coordinator"]) {
      saveSessionState(TEST_DIR, { toolsUsed: [], activeRole: role, activePack: null });
      assert.equal(onPreToolUse({ cwd: TEST_DIR, tool_name: "Agent" }).deny, undefined, `${role} must allow Agent`);
    }
    for (const role of ["Backend Engineer", "Critic Reviewer", "Security Reviewer", "Brand Guardian"]) {
      saveSessionState(TEST_DIR, { toolsUsed: [], activeRole: role, activePack: null });
      assert.ok(onPreToolUse({ cwd: TEST_DIR, tool_name: "Agent" }).deny, `${role} must deny Agent`);
    }
  });

  it("61efe974: resolves agent_type to Role OS envelope and restores parent role on SubagentStop", () => {
    setup();
    saveSessionState(TEST_DIR, { activeRole: "Orchestrator", activePack: "feature" });

    // Delegate to security-reviewer (slug form)
    const started = onSubagentStart({
      cwd: TEST_DIR,
      agent_id: "sub-sec-1",
      agent_type: "role-os:security-reviewer",
    });
    assert.ok(started.addContext && started.addContext.includes("Security Reviewer"));
    assert.equal(getSessionState(TEST_DIR).activeRole, "Security Reviewer");

    // During subagent, Security Reviewer envelope applies (Bash allowed, Write denied)
    assert.equal(onPreToolUse({ cwd: TEST_DIR, tool_name: "Bash" }).deny, undefined);
    assert.ok(onPreToolUse({ cwd: TEST_DIR, tool_name: "Write" }).deny);

    // SubagentStop restores Orchestrator parent envelope
    const stopped = onSubagentStop({ cwd: TEST_DIR, agent_id: "sub-sec-1" });
    assert.ok(stopped.addContext && stopped.addContext.includes("Orchestrator"));
    assert.equal(getSessionState(TEST_DIR).activeRole, "Orchestrator");
    assert.equal(onPreToolUse({ cwd: TEST_DIR, tool_name: "Write" }).deny, undefined);
    assert.equal(onPreToolUse({ cwd: TEST_DIR, tool_name: "Agent" }).deny, undefined);
  });

  it("61efe974: fails closed to read-only when parent has no active role and subagent has unknown type or bare agent_id", () => {
    setup();
    saveSessionState(TEST_DIR, { activeRole: null, activePack: null });

    const started = onSubagentStart({ cwd: TEST_DIR, agent_id: "sub-exp-1", agent_type: "Explore" });
    assert.ok(started.addContext && started.addContext.includes("Explore"));
    assert.equal(getSessionState(TEST_DIR).activeRole, "Explore");
    assert.ok(onPreToolUse({ cwd: TEST_DIR, tool_name: "Bash" }).deny, "unknown subagent type must fail closed");
    assert.equal(onPreToolUse({ cwd: TEST_DIR, tool_name: "Read" }).deny, undefined);

    const stopped = onSubagentStop({ cwd: TEST_DIR, agent_id: "sub-exp-1" });
    assert.ok(stopped.addContext && stopped.addContext.includes("none"));
    assert.equal(getSessionState(TEST_DIR).activeRole, null);

    // Bare agent_id without agent_type also fails closed rather than failing open
    const bare = onSubagentStart({ cwd: TEST_DIR, agent_id: "sub-bare-1" });
    assert.ok(bare.addContext && bare.addContext.includes("unassigned-subagent"));
    assert.ok(onPreToolUse({ cwd: TEST_DIR, tool_name: "Write" }).deny);
    onSubagentStop({ cwd: TEST_DIR, agent_id: "sub-bare-1" });
    assert.equal(getSessionState(TEST_DIR).activeRole, null);
  });

  it("61efe974: handles nested and out-of-order SubagentStop cleanly and ignores empty stack", () => {
    setup();
    saveSessionState(TEST_DIR, { activeRole: "Orchestrator", activePack: "swarm" });
    assert.deepEqual(onSubagentStop({ cwd: TEST_DIR, agent_id: "missing" }), {});

    onSubagentStart({ cwd: TEST_DIR, agent_id: "a1", agent_type: "Backend Engineer" });
    onSubagentStart({ cwd: TEST_DIR, agent_id: "a2", agent_type: "critic-reviewer" });
    assert.equal(getSessionState(TEST_DIR).activeRole, "Critic Reviewer");

    // Out-of-order stop of inner-lower frame a1 keeps a2 active and stitches a2's parent to Orchestrator
    onSubagentStop({ cwd: TEST_DIR, agent_id: "a1" });
    assert.equal(getSessionState(TEST_DIR).activeRole, "Critic Reviewer");

    // Stopping a2 now restores Orchestrator
    onSubagentStop({ cwd: TEST_DIR, agent_id: "a2" });
    assert.equal(getSessionState(TEST_DIR).activeRole, "Orchestrator");
    assert.deepEqual(getSessionState(TEST_DIR).roleStack, []);
  });

  it("61efe974: refuses to overwrite corrupt session-state.json on SubagentStart/SubagentStop", () => {
    setup();
    const statePath = join(TEST_DIR, ".claude", "hooks", "session-state.json");
    writeFileSync(statePath, "{corrupt json", "utf-8");
    assert.deepEqual(onSubagentStart({ cwd: TEST_DIR, agent_id: "sub-1", agent_type: "Security Reviewer" }), {});
    assert.deepEqual(onSubagentStop({ cwd: TEST_DIR, agent_id: "sub-1" }), {});
    assert.equal(readFileSync(statePath, "utf-8"), "{corrupt json");
  });
});

// ── Stop ──────────────────────────────────────────────────────────────────────

describe("onStop", () => {
  before(setup);
  afterEach(cleanup);

  it("warns when substantial session ends without route card", () => {
    setup();
    saveSessionState(TEST_DIR, { substantivePrompts: 3, routeCardPresent: false, outcomeRecorded: false });
    const result = onStop({ cwd: TEST_DIR });
    assert.ok(result.addContext);
    assert.ok(result.addContext.includes("route card"));
  });

  it("warns when no outcome recorded", () => {
    setup();
    saveSessionState(TEST_DIR, { substantivePrompts: 3, routeCardPresent: true, outcomeRecorded: false });
    const result = onStop({ cwd: TEST_DIR });
    assert.ok(result.addContext);
    assert.ok(result.addContext.includes("outcome"));
  });

  it("does not warn for trivial sessions", () => {
    setup();
    saveSessionState(TEST_DIR, { substantivePrompts: 1, routeCardPresent: false, outcomeRecorded: false });
    const result = onStop({ cwd: TEST_DIR });
    assert.equal(result.addContext, undefined);
  });

  it("passes clean when both artifacts present", () => {
    setup();
    saveSessionState(TEST_DIR, { substantivePrompts: 5, routeCardPresent: true, outcomeRecorded: true });
    const result = onStop({ cwd: TEST_DIR });
    assert.equal(result.addContext, undefined);
  });
});

// ── scaffoldHooks ─────────────────────────────────────────────────────────────

describe("scaffoldHooks", () => {
  before(setup);
  afterEach(cleanup);

  it("creates all 6 hook scripts plus co-scaffolded shared helpers", () => {
    setup();
    const result = scaffoldHooks(TEST_DIR);
    assert.equal(result.created.length, 9);
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "hook-utils.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "capability-gate.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "conformance-floor.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "session-start.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "prompt-submit.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "pre-tool-use.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "subagent-start.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "subagent-stop.mjs")));
    assert.ok(existsSync(join(TEST_DIR, ".claude", "hooks", "stop.mjs")));
  });

  it("does not overwrite existing scripts without force, and refreshes with force", () => {
    setup();
    scaffoldHooks(TEST_DIR);
    const result = scaffoldHooks(TEST_DIR);
    assert.equal(result.created.length, 0);
    assert.equal(result.skipped.length, 9);

    const forced = scaffoldHooks(TEST_DIR, { force: true });
    assert.equal(forced.created.length, 9);
    assert.equal(forced.skipped.length, 0);
  });

  it("deduplicates capability-gate logic (zero inline BASH_WRITE_RE/GATED_ACTIONS in src/hooks.mjs)", () => {
    const hooksSrc = readFileSync(new URL("../src/hooks.mjs", import.meta.url), "utf-8");
    assert.doesNotMatch(hooksSrc, /const BASH_WRITE_RE/);
    assert.doesNotMatch(hooksSrc, /const GATED = \[/);
    assert.doesNotMatch(hooksSrc, /function warnOnce\(/);
  });
});

// ── Session-state integrity, activeRole preservation & corruption handling ────

describe("signed session state & fail-closed corruption handling (723ae70d, 2d870176)", () => {
  before(setup);
  afterEach(cleanup);

  it("onSessionStart honors ROLEOS_ACTIVE_ROLE and preserves existing activeRole", () => {
    setup();
    const prevEnv = process.env.ROLEOS_ACTIVE_ROLE;
    try {
      process.env.ROLEOS_ACTIVE_ROLE = "Brand Guardian";
      onSessionStart({ cwd: TEST_DIR, session_id: "s-env" });
      assert.equal(getSessionState(TEST_DIR).activeRole, "Brand Guardian");

      delete process.env.ROLEOS_ACTIVE_ROLE;
      onSessionStart({ cwd: TEST_DIR, session_id: "s-preserve" });
      assert.equal(getSessionState(TEST_DIR).activeRole, "Brand Guardian");
    } finally {
      if (prevEnv === undefined) delete process.env.ROLEOS_ACTIVE_ROLE;
      else process.env.ROLEOS_ACTIVE_ROLE = prevEnv;
    }
  });

  it("denies non-read tools and preserves corrupt/tampered session-state.json on disk", () => {
    setup();
    const statePath = join(TEST_DIR, ".claude", "hooks", "session-state.json");
    saveSessionState(TEST_DIR, { activeRole: "Brand Guardian", toolsUsed: [] });

    // Tamper with activeRole without recomputing HMAC
    const raw = JSON.parse(readFileSync(statePath, "utf-8"));
    raw.activeRole = null;
    const tamperedText = JSON.stringify(raw, null, 2);
    writeFileSync(statePath, tamperedText, "utf-8");

    const denied = onPreToolUse({ cwd: TEST_DIR, tool_name: "Bash", tool_input: { command: "ls" } });
    assert.ok(denied.deny, "tampered session state must deny Bash");
    assert.match(denied.deny.reason, /integrity/i);
    assert.equal(readFileSync(statePath, "utf-8"), tamperedText, "tampered file must stay untouched");

    // Read-only DEFAULT_ROLE_TOOLS still permitted for inspection
    const readAllowed = onPreToolUse({ cwd: TEST_DIR, tool_name: "Read", tool_input: {} });
    assert.equal(readAllowed.deny, undefined);

    // onPromptSubmit must also refuse to overwrite corrupt state
    onPromptSubmit({ cwd: TEST_DIR, prompt: "implement a big change across modules now please" });
    assert.equal(readFileSync(statePath, "utf-8"), tamperedText);
  });

  it("handles repeated saveSessionState calls without leaving corrupt JSON", () => {
    setup();
    for (let i = 0; i < 20; i++) {
      saveSessionState(TEST_DIR, { activeRole: "Test Engineer", promptCount: i, toolsUsed: ["Read"] });
    }
    const loaded = getSessionState(TEST_DIR);
    assert.equal(loaded.activeRole, "Test Engineer");
    assert.equal(loaded.promptCount, 19);
  });
});
