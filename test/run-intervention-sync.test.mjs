import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createPersistentRun,
  startNext,
  pauseRun,
  reroute,
  blockStep,
  abandonRun,
} from "../src/run.mjs";
import { getSessionState, onPreToolUse } from "../src/hooks.mjs";

const dirs = [];

function makeTempDir(tag) {
  const dir = join(tmpdir(), `roleos-intervention-sync-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(join(dir, ".claude", "hooks"), { recursive: true });
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
});

describe("run intervention active-role synchronization (7b8b74d7)", () => {
  it("syncs signed session state and PreToolUse enforcement when rerouting an active step", async () => {
    const cwd = makeTempDir("reroute-active");
    const run = await createPersistentRun("Implement backend API input validation", cwd, { forcePack: "feature" });
    // Ensure step 0 is a write-capable role
    reroute(run, 0, "Backend Engineer", "Assign write role before start", cwd);

    const active = startNext(run, cwd);
    assert.equal(active.role, "Backend Engineer");
    assert.equal(getSessionState(cwd).activeRole, "Backend Engineer");
    assert.equal(onPreToolUse({ cwd, tool_name: "Write" }).deny, undefined);

    // Reroute active write role -> read-only role
    reroute(run, 0, "Critic Reviewer", "Need security review before editing", cwd);

    const afterState = getSessionState(cwd);
    assert.equal(afterState.activeRole, "Critic Reviewer");
    assert.equal(afterState.runId, run.id);

    const writeDecision = onPreToolUse({ cwd, tool_name: "Write" });
    assert.ok(writeDecision.deny, "PreToolUse must deny Write after rerouting active step to read-only role");
    assert.match(writeDecision.deny.reason, /Critic Reviewer/);
    assert.equal(onPreToolUse({ cwd, tool_name: "Read" }).deny, undefined);
  });

  it("does not clobber active role when rerouting a pending step or while paused", async () => {
    const cwd = makeTempDir("reroute-pending-paused");
    const run = await createPersistentRun("Refactor backend state management", cwd, { forcePack: "feature" });
    reroute(run, 0, "Backend Engineer", "Start as Backend Engineer", cwd);

    startNext(run, cwd);
    assert.equal(getSessionState(cwd).activeRole, "Backend Engineer");

    // Rerouting step 1 (pending) must keep step 0's activeRole intact
    reroute(run, 1, "Critic Reviewer", "Review instead of test", cwd);
    assert.equal(getSessionState(cwd).activeRole, "Backend Engineer");

    // Pausing clears activeRole; rerouting step 0 while paused must not reactivate it
    pauseRun(run, cwd);
    assert.equal(getSessionState(cwd).activeRole, null);
    reroute(run, 0, "Frontend Developer", "Switch while paused", cwd);
    assert.equal(getSessionState(cwd).activeRole, null);
  });

  it("clears activeRole in signed session state when blocking an active step", async () => {
    const cwd = makeTempDir("block-active");
    const run = await createPersistentRun("Build schema migration", cwd, { forcePack: "feature" });
    reroute(run, 0, "Backend Engineer", "Assign engineer", cwd);

    startNext(run, cwd);
    assert.equal(getSessionState(cwd).activeRole, "Backend Engineer");

    blockStep(run, 0, "Waiting on schema approval", cwd);

    const state = getSessionState(cwd);
    assert.equal(state.activeRole, null);
    assert.equal(state.runId, run.id);

    // Blocking a pending step on a free-routing run (packKey/missionKey both null) does not clobber activeRole
    const freeCwd = makeTempDir("block-pending-free");
    const freeRun = await createPersistentRun("Investigate edge case", freeCwd);
    reroute(freeRun, 0, "Backend Engineer", "Assign engineer", freeCwd);
    startNext(freeRun, freeCwd);
    reroute(freeRun, 0, "Test Engineer", "Switch active on free run", freeCwd);
    assert.equal(getSessionState(freeCwd).activeRole, "Test Engineer");
    assert.equal(getSessionState(freeCwd).activePack, null);
    blockStep(freeRun, 1, "Skip second step", freeCwd);
    assert.equal(getSessionState(freeCwd).activeRole, "Test Engineer");
    blockStep(freeRun, 0, "Block active on free run", freeCwd);
    assert.equal(getSessionState(freeCwd).activeRole, null);
  });

  it("clears activeRole, activePack, and runId when abandoning an active run", async () => {
    const cwd = makeTempDir("abandon-active");
    const run = await createPersistentRun("Experimental prototype", cwd, { forcePack: "feature" });
    reroute(run, 0, "Backend Engineer", "Assign engineer", cwd);

    startNext(run, cwd);
    assert.equal(getSessionState(cwd).activeRole, "Backend Engineer");
    assert.equal(getSessionState(cwd).runId, run.id);

    abandonRun(run, cwd);

    const state = getSessionState(cwd);
    assert.equal(state.activeRole, null);
    assert.equal(state.activePack, null);
    assert.equal(state.runId, null);
  });
});
