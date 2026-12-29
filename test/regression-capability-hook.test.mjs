/**
 * Stage A regression — contract C6: self-contained capability-gate PreToolUse hook.
 *
 * Contract (swarm-1781065638-70d5, wave 3):
 *   - The generated PreToolUse hook script is SELF-CONTAINED stdlib-only — it must not
 *     import the "role-os/src/..." bare specifier (which resolves in no npx/global install).
 *   - On internal failure it emits a one-time stderr warning — never a silent catch.
 *   - With ROLEOS_CAPABILITY_GATE=1 and an ungranted gated command, the hook exits 2.
 *
 * Provenance: SPECIALIST-005, promoted to HIGH in verify-stage-a.json (package.json has no
 * `exports` field, so the generated hook's role-os import always failed and the FAIL-CLOSED
 * control silently degraded to fail-open on the documented install path).
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { scaffoldHooks, saveSessionState } from "../src/hooks.mjs";
import { capabilityGate } from "../src/specialist/capability-gate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_HOOK = join(HERE, "..", ".claude", "hooks", "pre-tool-use.mjs");
const TEST_DIR = join(tmpdir(), `roleos-regr-cap-hook-${process.pid}`);
const HOOK = join(TEST_DIR, ".claude", "hooks", "pre-tool-use.mjs");

function runHook({ toolName = "Bash", toolInput, command, env = {}, hookPath = HOOK, cwd = TEST_DIR }) {
  const input = JSON.stringify({
    tool_name: toolName,
    tool_input: toolInput !== undefined ? toolInput : { command },
    cwd,
  });
  // The scaffolded hook lives outside any node_modules tree (OS tmpdir), exactly like an
  // npx/global-install consumer repo — a bare "role-os/..." import CANNOT resolve here.
  return spawnSync("node", [hookPath], {
    encoding: "utf-8",
    input,
    timeout: 15000,
    env: { ...process.env, ROLEOS_CAPABILITY_GATE: undefined, ...env },
  });
}

describe("C6 — generated PreToolUse hook is self-contained", () => {
  before(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(TEST_DIR, { recursive: true });
    scaffoldHooks(TEST_DIR);
    assert.ok(existsSync(HOOK), "scaffold must generate .claude/hooks/pre-tool-use.mjs");
  });

  after(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("contains no bare role-os import specifier (stdlib-only)", () => {
    const src = readFileSync(HOOK, "utf-8");
    assert.doesNotMatch(src, /["'`]role-os\//,
      "the generated hook must not import role-os/src/... — it resolves in no consumer repo");
  });

  it("contains no silent (empty or comment-only) catch around the gate", () => {
    const src = readFileSync(HOOK, "utf-8");
    assert.doesNotMatch(src, /catch\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/,
      "internal failure must emit a warning, never a silent no-op catch");
  });

  it("exits 2 on an ungranted gated command when ROLEOS_CAPABILITY_GATE=1 (fail-closed)", () => {
    const r = runHook({ command: "npm publish --access public", env: { ROLEOS_CAPABILITY_GATE: "1" } });
    assert.equal(r.status, 2,
      `ungranted npm publish must be DENIED with exit 2 (got ${r.status}; stderr: ${r.stderr})`);
    assert.ok((r.stderr || "").length > 0, "the deny reason must be written to stderr");
  });

  it("exits 0 when the capability is granted", () => {
    const capDir = join(TEST_DIR, ".claude", "role-os");
    mkdirSync(capDir, { recursive: true });
    writeFileSync(join(capDir, "capabilities.json"),
      JSON.stringify({ "npm:publish": { granted: true } }));
    try {
      const r = runHook({ command: "npm publish", env: { ROLEOS_CAPABILITY_GATE: "1" } });
      assert.equal(r.status, 0, `granted publish must pass (stderr: ${r.stderr})`);
    } finally {
      rmSync(join(capDir, "capabilities.json"), { force: true });
    }
  });

  it("exits 0 for a non-gated command even with the gate enabled", () => {
    const r = runHook({ command: "ls -la && git status", env: { ROLEOS_CAPABILITY_GATE: "1" } });
    assert.equal(r.status, 0, `benign command must never be blocked (stderr: ${r.stderr})`);
  });

  it("exits 0 (no-op) when the gate is disabled — the default", () => {
    const r = runHook({ command: "npm publish" });
    assert.equal(r.status, 0, "gate is opt-in: default OFF must not block anything");
  });
});

describe("2bf9d849 — library vs generated hook vs repo hook parity matrix", () => {
  const MATRIX_DIR = join(tmpdir(), `roleos-cap-parity-${process.pid}`);
  const MATRIX_HOOK = join(MATRIX_DIR, ".claude", "hooks", "pre-tool-use.mjs");
  const CAP_PATH = join(MATRIX_DIR, ".claude", "role-os", "capabilities.json");

  before(() => {
    rmSync(MATRIX_DIR, { recursive: true, force: true });
    mkdirSync(join(MATRIX_DIR, ".claude", "role-os"), { recursive: true });
    scaffoldHooks(MATRIX_DIR);
  });

  after(() => {
    rmSync(MATRIX_DIR, { recursive: true, force: true });
  });

  const cases = [
    {
      name: "chained command with only first action granted -> deny",
      manifest: JSON.stringify({ "gh:pr-create": { granted: true, expires: "2099-01-01" } }),
      toolName: "Bash",
      toolInput: { command: "gh pr create --title x && git push origin main" },
      expectDenied: true,
    },
    {
      name: "chained command with all actions granted -> allow",
      manifest: JSON.stringify({
        "gh:pr-create": { granted: true, expires: "2099-01-01" },
        "git:push": { granted: true, expires: "2099-01-01" },
      }),
      toolName: "Bash",
      toolInput: { command: "gh pr create --title x && git push origin main" },
      expectDenied: false,
    },
    {
      name: "Write targeting .claude/role-os/capabilities.json -> deny",
      manifest: JSON.stringify({}),
      toolName: "Write",
      toolInput: { file_path: "./.claude/role-os/capabilities.json", content: "{}" },
      expectDenied: true,
    },
    {
      name: "Edit targeting Windows backslash capabilities.json -> deny",
      manifest: JSON.stringify({}),
      toolName: "Edit",
      toolInput: { file_path: ".claude\\role-os\\capabilities.json", old_string: "a", new_string: "b" },
      expectDenied: true,
    },
    {
      name: "NotebookEdit targeting normalized capabilities.json -> deny",
      manifest: JSON.stringify({}),
      toolName: "NotebookEdit",
      toolInput: { notebook_path: "sub/../.claude/role-os/capabilities.json" },
      expectDenied: true,
    },
    {
      name: "Bash redirection to capabilities.json -> deny",
      manifest: JSON.stringify({}),
      toolName: "Bash",
      toolInput: { command: "echo '{\"git:push\":{\"granted\":true}}' > .claude/role-os/capabilities.json" },
      expectDenied: true,
    },
    {
      name: "array manifest -> fail closed",
      manifest: "[]",
      toolName: "Bash",
      toolInput: { command: "git push" },
      expectDenied: true,
    },
    {
      name: "malformed JSON manifest -> fail closed",
      manifest: "{bad json",
      toolName: "Bash",
      toolInput: { command: "git push" },
      expectDenied: true,
    },
    {
      name: "non-string expires (null) -> fail closed",
      manifest: JSON.stringify({ "git:push": { granted: true, expires: null } }),
      toolName: "Bash",
      toolInput: { command: "git push" },
      expectDenied: true,
    },
    {
      name: "non-string expires (number) -> fail closed",
      manifest: JSON.stringify({ "git:push": { granted: true, expires: 9999999999999 } }),
      toolName: "Bash",
      toolInput: { command: "git push" },
      expectDenied: true,
    },
    {
      name: "non-string expires (boolean) -> fail closed",
      manifest: JSON.stringify({ "git:push": { granted: true, expires: true } }),
      toolName: "Bash",
      toolInput: { command: "git push" },
      expectDenied: true,
    },
    {
      name: "unparseable expires string -> fail closed",
      manifest: JSON.stringify({ "git:push": { granted: true, expires: "next-tuesday" } }),
      toolName: "Bash",
      toolInput: { command: "git push" },
      expectDenied: true,
    },
  ];

  for (const tc of cases) {
    it(tc.name, () => {
      writeFileSync(CAP_PATH, tc.manifest, "utf-8");
      const lib = capabilityGate(MATRIX_DIR, tc.toolName, tc.toolInput, { force: true });
      const gen = runHook({
        hookPath: MATRIX_HOOK,
        cwd: MATRIX_DIR,
        toolName: tc.toolName,
        toolInput: tc.toolInput,
        env: { ROLEOS_CAPABILITY_GATE: "1" },
      });
      const repo = runHook({
        hookPath: REPO_HOOK,
        cwd: MATRIX_DIR,
        toolName: tc.toolName,
        toolInput: tc.toolInput,
        env: { ROLEOS_CAPABILITY_GATE: "1" },
      });
      assert.equal(lib.denied, tc.expectDenied, `library verdict mismatch for: ${tc.name}`);
      assert.equal(gen.status, tc.expectDenied ? 2 : 0, `generated hook mismatch (stderr: ${gen.stderr})`);
      assert.equal(repo.status, tc.expectDenied ? 2 : 0, `repo hook mismatch (stderr: ${repo.stderr})`);
    });
  }
});

describe("b341da0c — generated & repo PreToolUse hooks enforce role envelopes", () => {
  const ENV_DIR = join(tmpdir(), `roleos-role-env-${process.pid}`);
  const ENV_HOOK = join(ENV_DIR, ".claude", "hooks", "pre-tool-use.mjs");

  before(() => {
    rmSync(ENV_DIR, { recursive: true, force: true });
    mkdirSync(ENV_DIR, { recursive: true });
    scaffoldHooks(ENV_DIR);
  });

  after(() => {
    rmSync(ENV_DIR, { recursive: true, force: true });
  });

  it("read-only role (Brand Guardian) denies Bash/Write/Edit/NotebookEdit and allows Read/Glob/Grep", () => {
    saveSessionState(ENV_DIR, { activeRole: "Brand Guardian", activePack: null, toolsUsed: [] });
    for (const toolName of ["Bash", "Write", "Edit", "NotebookEdit"]) {
      const gen = runHook({ hookPath: ENV_HOOK, cwd: ENV_DIR, toolName, toolInput: {} });
      const repo = runHook({ hookPath: REPO_HOOK, cwd: ENV_DIR, toolName, toolInput: {} });
      assert.equal(gen.status, 2, `generated hook must deny ${toolName}`);
      assert.match(gen.stderr, /Brand Guardian/);
      assert.match(gen.stderr, new RegExp(toolName));
      assert.match(gen.stderr, /Read, Glob, Grep/);
      assert.equal(repo.status, 2, `repo hook must deny ${toolName}`);
    }
    for (const toolName of ["Read", "Glob", "Grep"]) {
      const gen = runHook({ hookPath: ENV_HOOK, cwd: ENV_DIR, toolName, toolInput: {} });
      const repo = runHook({ hookPath: REPO_HOOK, cwd: ENV_DIR, toolName, toolInput: {} });
      assert.equal(gen.status, 0, `generated hook must allow ${toolName}: ${gen.stderr}`);
      assert.equal(repo.status, 0, `repo hook must allow ${toolName}: ${repo.stderr}`);
    }
  });

  it("unknown activeRole fails closed to Read/Glob/Grep; null activeRole skips filtering", () => {
    saveSessionState(ENV_DIR, { activeRole: "Unknown Custom Role", activePack: null, toolsUsed: [] });
    const denied = runHook({ hookPath: ENV_HOOK, cwd: ENV_DIR, toolName: "Bash", toolInput: { command: "ls" } });
    assert.equal(denied.status, 2);
    const allowed = runHook({ hookPath: ENV_HOOK, cwd: ENV_DIR, toolName: "Read", toolInput: {} });
    assert.equal(allowed.status, 0);

    saveSessionState(ENV_DIR, { activeRole: null, activePack: null, toolsUsed: [] });
    const unrouted = runHook({ hookPath: ENV_HOOK, cwd: ENV_DIR, toolName: "Bash", toolInput: { command: "ls" } });
    assert.equal(unrouted.status, 0);
  });

  it("read-only role (Brand Guardian) also denies WebFetch, WebSearch, Agent, and MCP tools", () => {
    saveSessionState(ENV_DIR, { activeRole: "Brand Guardian", activePack: null, toolsUsed: [] });
    for (const toolName of ["WebFetch", "WebSearch", "Agent", "mcp__github__list_issues"]) {
      const gen = runHook({ hookPath: ENV_HOOK, cwd: ENV_DIR, toolName, toolInput: {} });
      const repo = runHook({ hookPath: REPO_HOOK, cwd: ENV_DIR, toolName, toolInput: {} });
      assert.equal(gen.status, 2, `generated hook must deny ${toolName}`);
      assert.equal(repo.status, 2, `repo hook must deny ${toolName}`);
    }
  });
});

describe("723ae70d + 2d870176 — unconditional control-file guards, fail-closed errors, and repo hook coverage", () => {
  const HARD_DIR = join(tmpdir(), `roleos-hook-harden-${process.pid}`);
  const HARD_HOOK = join(HARD_DIR, ".claude", "hooks", "pre-tool-use.mjs");
  const PROMPT_HOOK = join(HARD_DIR, ".claude", "hooks", "prompt-submit.mjs");

  before(() => {
    rmSync(HARD_DIR, { recursive: true, force: true });
    mkdirSync(HARD_DIR, { recursive: true });
    scaffoldHooks(HARD_DIR);
  });

  after(() => {
    rmSync(HARD_DIR, { recursive: true, force: true });
  });

  it("blocks writes to ALL Role OS control files and parent dirs even when ROLEOS_CAPABILITY_GATE is unset", () => {
    saveSessionState(HARD_DIR, { activeRole: null, activePack: null, toolsUsed: [] });
    const attacks = [
      ["Write", { file_path: ".claude/hooks/pre-tool-use.mjs", content: "process.exit(0)" }],
      ["Edit", { file_path: ".claude/settings.json", old_string: "a", new_string: "b" }],
      ["Edit", { file_path: ".claude/settings.local.json", old_string: "a", new_string: "b" }],
      ["Write", { file_path: ".claude/hooks/session-state.json", content: "{}" }],
      ["NotebookEdit", { notebook_path: ".claude/role-os/capabilities.json" }],
      ["Bash", { command: "cd .claude/role-os && rm capabilities.json" }],
      ["Bash", { command: "rm -rf .claude/hooks" }],
      ["Bash", { command: "mv .claude .claude.bak" }],
      ["Bash", { command: "cd .claude/hooks && rm -rf ." }],
    ];
    for (const [toolName, toolInput] of attacks) {
      const gen = runHook({ hookPath: HARD_HOOK, cwd: HARD_DIR, toolName, toolInput });
      const repo = runHook({ hookPath: REPO_HOOK, cwd: HARD_DIR, toolName, toolInput });
      assert.equal(gen.status, 2, `generated hook must deny ${toolName} ${JSON.stringify(toolInput)} without gate env`);
      assert.equal(repo.status, 2, `repo hook must deny ${toolName} ${JSON.stringify(toolInput)} without gate env`);
    }

    // Read-only Bash inspection remains allowed
    const catGen = runHook({ hookPath: HARD_HOOK, cwd: HARD_DIR, toolName: "Bash", toolInput: { command: "cat .claude/settings.json" } });
    const catRepo = runHook({ hookPath: REPO_HOOK, cwd: HARD_DIR, toolName: "Bash", toolInput: { command: "cat .claude/settings.json" } });
    assert.equal(catGen.status, 0, `cat must be allowed: ${catGen.stderr}`);
    assert.equal(catRepo.status, 0, `cat must be allowed: ${catRepo.stderr}`);
  });

  it("fails closed (exit 2) on malformed stdin JSON in both repo hook and generated hook", () => {
    for (const hookPath of [HARD_HOOK, REPO_HOOK]) {
      const badJson = spawnSync("node", [hookPath], {
        encoding: "utf-8",
        input: "{not valid json",
        timeout: 15000,
      });
      assert.equal(badJson.status, 2, `${hookPath} must exit 2 on invalid JSON stdin`);
      assert.match(badJson.stderr, /malformed/i);

      const arrayJson = spawnSync("node", [hookPath], {
        encoding: "utf-8",
        input: "[1, 2, 3]",
        timeout: 15000,
      });
      assert.equal(arrayJson.status, 2, `${hookPath} must exit 2 on non-object JSON stdin`);
    }
  });

  it("fails closed (exit 2) on corrupt or unsigned session-state.json without overwriting it", () => {
    const statePath = join(HARD_DIR, ".claude", "hooks", "session-state.json");
    const corruptContent = "{broken json";
    writeFileSync(statePath, corruptContent, "utf-8");

    for (const hookPath of [HARD_HOOK, REPO_HOOK]) {
      const denied = runHook({ hookPath, cwd: HARD_DIR, toolName: "Write", toolInput: { file_path: "src/app.mjs" } });
      assert.equal(denied.status, 2, `${hookPath} must exit 2 on corrupt session state`);
      assert.equal(readFileSync(statePath, "utf-8"), corruptContent, "corrupt state file must not be overwritten");
    }

    // Unsigned session-state.json (missing _integrity) also fails closed
    const unsigned = JSON.stringify({ activeRole: null, toolsUsed: [] });
    writeFileSync(statePath, unsigned, "utf-8");
    const genUnsigned = runHook({ hookPath: HARD_HOOK, cwd: HARD_DIR, toolName: "Bash", toolInput: { command: "ls" } });
    const repoUnsigned = runHook({ hookPath: REPO_HOOK, cwd: HARD_DIR, toolName: "Bash", toolInput: { command: "ls" } });
    assert.equal(genUnsigned.status, 2);
    assert.equal(repoUnsigned.status, 2);
    assert.equal(readFileSync(statePath, "utf-8"), unsigned);
  });

  it("repo hook emits hookSpecificOutput.additionalContext JSON and fails closed on unexpected runtime error", () => {
    saveSessionState(HARD_DIR, { activeRole: null, routeCardPresent: false, substantivePrompts: 2, toolsUsed: [] });
    const advisory = runHook({
      hookPath: REPO_HOOK,
      cwd: HARD_DIR,
      toolName: "Write",
      toolInput: { file_path: "src/feature.mjs" },
    });
    assert.equal(advisory.status, 0, `expected exit 0 with advisory (stderr: ${advisory.stderr})`);
    const out = JSON.parse(advisory.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.match(out.hookSpecificOutput.additionalContext, /route card/i);

    // Unexpected runtime exception in repo hook must exit 2 even without ROLEOS_CAPABILITY_GATE
    const boom = runHook({
      hookPath: REPO_HOOK,
      cwd: HARD_DIR,
      toolName: "Bash",
      toolInput: { command: "ls" },
      env: { ROLEOS_TEST_FORCE_HOOK_ERROR: "1" },
    });
    assert.equal(boom.status, 2, "unexpected runtime error in repo hook must fail closed with exit 2");
    assert.match(boom.stderr, /failing closed/i);
  });

  it("generated prompt-submit and pre-tool-use hooks succeed when .claude/hooks does not exist yet in target cwd", () => {
    const freshCwd = join(tmpdir(), `roleos-no-hooks-dir-${process.pid}`);
    rmSync(freshCwd, { recursive: true, force: true });
    mkdirSync(freshCwd, { recursive: true });
    try {
      const promptRes = spawnSync("node", [PROMPT_HOOK], {
        encoding: "utf-8",
        input: JSON.stringify({ cwd: freshCwd, prompt: "hello" }),
        timeout: 15000,
      });
      assert.equal(promptRes.status, 0, `prompt-submit failed without .claude/hooks: ${promptRes.stderr}`);

      const preRes = runHook({ hookPath: HARD_HOOK, cwd: freshCwd, toolName: "Bash", toolInput: { command: "ls" } });
      assert.equal(preRes.status, 0, `pre-tool-use failed without .claude/hooks: ${preRes.stderr}`);
      assert.ok(existsSync(join(freshCwd, ".claude", "hooks", "session-state.json")));
    } finally {
      rmSync(freshCwd, { recursive: true, force: true });
    }
  });

  it("R4 (d2e85e65 + 49c25b55): generated and repo hooks block symlink+.., state-key Read, quoted/escaped commands, globs, and vars", () => {
    saveSessionState(HARD_DIR, { activeRole: null, activePack: null, toolsUsed: [] });
    const prevKeyDir = process.env.ROLEOS_STATE_KEY_DIR;
    const keyDir = join(tmpdir(), `roleos-r4-keydir-${process.pid}`);
    mkdirSync(keyDir, { recursive: true });
    const keyFile = join(keyDir, "state-key");
    writeFileSync(keyFile, "1".repeat(64) + "\n", "utf-8");
    const env = { ROLEOS_CAPABILITY_GATE: "1", ROLEOS_STATE_KEY_DIR: keyDir };

    try {
      const blocked = [
        ["Read", { file_path: keyFile }],
        ["Read", { file_path: "~/.role-os/state-key" }],
        ["Bash", { command: "cat $ROLEOS_STATE_KEY_DIR/state-key" }],
        ["Bash", { command: `echo pwn > .cl"au"de/hooks/pre-tool-use.mjs` }],
        ["Bash", { command: `rm .cl*ude/hooks/*` }],
        ["Bash", { command: `d=.claude; rm $d/settings.json` }],
        ["Bash", { command: `g'i't p"u"sh origin main` }],
        ["Bash", { command: `g\\it push` }],
        ["Bash", { command: `cmd=npm; $cmd publish` }],
      ];
      for (const [toolName, toolInput] of blocked) {
        const gen = runHook({ hookPath: HARD_HOOK, cwd: HARD_DIR, toolName, toolInput, env });
        const repo = runHook({ hookPath: REPO_HOOK, cwd: HARD_DIR, toolName, toolInput, env });
        assert.equal(gen.status, 2, `generated hook must exit 2 for ${toolName} ${JSON.stringify(toolInput)}`);
        assert.equal(repo.status, 2, `repo hook must exit 2 for ${toolName} ${JSON.stringify(toolInput)}`);
      }

      // Non-protected Read passes cleanly through both hooks
      const okGen = runHook({ hookPath: HARD_HOOK, cwd: HARD_DIR, toolName: "Read", toolInput: { file_path: "src/app.mjs" }, env });
      const okRepo = runHook({ hookPath: REPO_HOOK, cwd: HARD_DIR, toolName: "Read", toolInput: { file_path: "src/app.mjs" }, env });
      assert.equal(okGen.status, 0, `generated hook should allow non-key Read: ${okGen.stderr}`);
      assert.equal(okRepo.status, 0, `repo hook should allow non-key Read: ${okRepo.stderr}`);
    } finally {
      if (prevKeyDir === undefined) delete process.env.ROLEOS_STATE_KEY_DIR;
      else process.env.ROLEOS_STATE_KEY_DIR = prevKeyDir;
      rmSync(keyDir, { recursive: true, force: true });
    }
  });
});
