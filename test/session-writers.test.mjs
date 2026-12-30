import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { scaffoldHooks, onSessionStart, onPromptSubmit, syncActiveRole } from "../src/hooks.mjs";
import { readVerifiedSessionState, updateSessionState, recordTool, SESSION_STATE_FILE } from "../src/hook-utils.mjs";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "roleos-writers-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  scaffoldHooks(cwd);
  const path = join(cwd, SESSION_STATE_FILE);
  const run = (name, input) => new Promise((resolve, reject) => {
    const script = name === "repository"
      ? fileURLToPath(new URL("../.claude/hooks/pre-tool-use.mjs", import.meta.url))
      : join(cwd, ".claude", "hooks", name + ".mjs");
    const proc = spawn(process.execPath, [script], { cwd, env: {
      ...process.env, ROLEOS_ACTIVE_ROLE: "", ROLEOS_ACTIVE_PACK: "",
    } });
    let stderr = "";
    proc.stderr.on("data", chunk => { stderr += chunk; });
    proc.stdout.resume();
    proc.on("error", reject);
    proc.on("close", code => code === 0 ? resolve(stderr) : reject(new Error(stderr || String(code))));
    proc.stdin.end(JSON.stringify({ cwd, ...input }));
  });
  return { cwd, path, run };
}

test("overlapping repository and generated hooks retain tools, prompts and role", async t => {
  const { cwd, run } = fixture(t);
  await run("session-start", { session_id: "one" });
  assert.ok(syncActiveRole(cwd, { activeRole: "Test Engineer", activePack: "core", runId: "r" }));
  await Promise.all([
    run("repository", { tool_name: "Read", tool_input: {} }),
    run("pre-tool-use", { tool_name: "Glob", tool_input: {} }),
  ]);
  const prompt = "Please implement the fixture tests for role session persistence.";
  await Promise.all([run("prompt-submit", { prompt }), run("prompt-submit", { prompt })]);
  const { state } = readVerifiedSessionState(cwd);
  assert.deepEqual(state.toolsUsed.sort(), ["Glob", "Read"]);
  assert.equal(state.promptCount, 2);
  assert.equal(state.substantivePrompts, 2);
  assert.equal(state.activeRole, "Test Engineer");
  assert.equal(state.activePack, "core");
  assert.equal(state.runId, "r");
  assert.equal(recordTool(cwd, "one", "Read"), null);
  await run("session-start", { session_id: "two" });
  assert.equal(recordTool(cwd, "one", "Grep"), null);
  assert.deepEqual(readVerifiedSessionState(cwd).state.toolsUsed, []);
});

test("neither session start nor prompt submission resets unreadable state", async t => {
  const { cwd, path, run } = fixture(t);
  writeFileSync(path, "{unfinished");
  for (const name of ["session-start", "prompt-submit"]) {
    await run(name, { session_id: "other" });
    assert.equal(readFileSync(path, "utf8"), "{unfinished");
  }
  assert.deepEqual(onSessionStart({ cwd }), {});
  assert.deepEqual(onPromptSubmit({ cwd }), {});
  assert.equal(readFileSync(path, "utf8"), "{unfinished");
});

test("failed mutation releases ownership and contention never replaces the last good file", t => {
  const { cwd, path } = fixture(t);
  onSessionStart({ cwd, session_id: "keep" });
  const before = readFileSync(path, "utf8");
  assert.throws(() => updateSessionState(cwd, () => { throw new Error("interrupted"); }), /interrupted/);
  assert.equal(existsSync(path + ".lock"), false);
  mkdirSync(path + ".lock");
  assert.deepEqual(onPromptSubmit({ cwd, prompt: "wait" }), {});
  assert.ok(existsSync(path + ".lock"));
  assert.equal(readFileSync(path, "utf8"), before);
});
