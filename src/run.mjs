/**
 * Persistent Run Engine — Phase U (v2.0.0)
 *
 * One command from task description to active execution.
 * Runs persist to disk so sessions can resume.
 *
 * `roleos run "<task>"` → entry decision → plan → execute
 * `roleos resume`       → continue interrupted run
 * `roleos next`         → show what's next
 * `roleos explain`      → show current state
 *
 * Interventions: reroute, split, escalate, retry, block, reopen
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { decideEntry } from "./entry.mjs";
import { getMission } from "./mission.mjs";
import { getPack, getPackRoles } from "./packs.mjs";
import { ROLE_CATALOG } from "./route.mjs";
import { ROLE_ARTIFACT_CONTRACTS, getHandoffContract } from "./artifacts.mjs";
import { buildSwarmSteps, buildDynamicSteps, runCompletionGates, runCompletionGatesAsync } from "./mission-run.mjs";
import { isValidStepTransition } from "./state-machine.mjs";
import { retrieveForDispatch, isKnowledgeConfigured, autoConfigureKnowledge } from "./knowledge/index.mjs";
import { readOutcomes, recordRunOutcome } from "./calibration.mjs";
import { atomicWriteFile } from "./fs-utils.mjs";
import { syncActiveRole } from "./hooks.mjs";

// ── Run directory ────────────────────────────────────────────────────────────

const RUNS_DIR = ".claude/runs";
const RUNS_INDEX_FILE = ".claude/runs-index.json";
const ACTIVE_RUN_STATUSES = new Set(["running", "paused", "planning", "failed", "partial"]);
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Validate a run ID against strict filesystem-safe allowlist (prevents path traversal).
 * @param {string} id
 * @returns {string}
 */
export function assertValidRunId(id) {
  if (typeof id !== "string" || !RUN_ID_RE.test(id)) {
    const err = new Error(`Invalid run ID: ${JSON.stringify(id)}`);
    err.exitCode = 1;
    err.code = "INVALID_RUN_ID";
    err.hint = "Run IDs must start with an alphanumeric character and contain only letters, digits, hyphens, and underscores.";
    throw err;
  }
  return id;
}

function runsDir(cwd) {
  return join(cwd, RUNS_DIR);
}

/**
 * Resolve a run file path and verify canonical containment inside `.claude/runs`.
 * @param {string} cwd
 * @param {string} id
 * @returns {string}
 */
export function resolveContainedRunPath(cwd, id) {
  assertValidRunId(id);
  const dir = resolve(runsDir(cwd));
  const target = resolve(dir, `${id}.json`);
  const rel = relative(dir, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
    const err = new Error(`Run ID escapes runs directory: ${JSON.stringify(id)}`);
    err.exitCode = 1;
    err.code = "INVALID_RUN_ID";
    err.hint = "Run IDs must not traverse outside .claude/runs.";
    throw err;
  }
  return target;
}

function runPath(cwd, id) {
  return resolveContainedRunPath(cwd, id);
}

// ── Run statuses ─────────────────────────────────────────────────────────────

/**
 * @typedef {"planning"|"running"|"paused"|"completed"|"partial"|"failed"|"abandoned"} RunStatus
 */

/**
 * @typedef {"pending"|"active"|"completed"|"partial"|"failed"|"blocked"|"skipped"} StepStatus
 */

/**
 * @typedef {Object} RunStep
 * @property {number} index
 * @property {string} role
 * @property {string} produces - artifact type this step should produce
 * @property {StepStatus} status
 * @property {string|null} artifact - produced artifact content/reference
 * @property {string|null} note
 * @property {string|null} guidance - step-local operator guidance
 * @property {string|null} startedAt
 * @property {string|null} completedAt
 */

/**
 * @typedef {Object} PersistentRun
 * @property {string} id
 * @property {string} taskDescription
 * @property {"mission"|"pack"|"free-routing"} entryLevel
 * @property {string|null} missionKey
 * @property {string|null} packKey
 * @property {object} entryDecision - full entry decision snapshot
 * @property {RunStatus} status
 * @property {RunStep[]} steps
 * @property {Array<object>} escalations
 * @property {Array<object>} interventions - operator interventions log
 * @property {string} createdAt
 * @property {string|null} pausedAt
 * @property {string|null} completedAt
 * @property {object|null} completionReport
 */

let _counter = 0;

// ── Create a run ─────────────────────────────────────────────────────────────

/**
 * Create a new persistent run from a task description.
 * Uses decideEntry() to pick the right level, then builds steps.
 *
 * @param {string} taskDescription
 * @param {string} cwd - working directory (for persistence)
 * @param {object} [opts]
 * @param {string} [opts.forceMission] - force a specific mission key
 * @param {string} [opts.forcePack] - force a specific pack key
 * @param {object} [opts.manifest] - dispatch manifest for dynamic missions
 *   (swarm-manifest.json for dogfood-swarm, audit-manifest.json for deep-audit);
 *   scales steps per domain/component instead of using the static artifactFlow
 * @returns {PersistentRun}
 */
async function retrieveStepKnowledge(role, taskText, produces) {
  const roleId = role.toLowerCase().replace(/\s+/g, "-");
  try {
    const result = await retrieveForDispatch({
      roleId,
      taskText,
      packetContextSummary: produces ? `Step artifact: ${produces}` : undefined,
    });
    return {
      retrieval_bundle: result.bundle,
      status: result.status,
      ...(result.overlay_policy ? { overlay_policy: result.overlay_policy } : {}),
    };
  } catch (_e) {
    // Retrieval failure is non-fatal — step proceeds without knowledge
    return null;
  }
}

export async function createPersistentRun(taskDescription, cwd, opts = {}) {
  if (!taskDescription || !taskDescription.trim()) {
    throw new Error("Task description required");
  }

  const entry = decideEntry(taskDescription, { cwd });
  let level = entry.level;
  let missionKey = null;
  let packKey = null;
  let steps;

  // Force overrides
  if (opts.forceMission) {
    const mission = getMission(opts.forceMission);
    if (!mission) throw new Error(`Mission "${opts.forceMission}" not found`);
    level = "mission";
    missionKey = opts.forceMission;
    steps = buildMissionSteps(opts.forceMission, opts.manifest);
  } else if (opts.forcePack) {
    const pack = getPack(opts.forcePack);
    if (!pack) throw new Error(`Pack "${opts.forcePack}" not found`);
    level = "pack";
    packKey = opts.forcePack;
    steps = buildPackSteps(opts.forcePack);
  } else if (level === "mission" && entry.mission) {
    missionKey = entry.mission.key;
    steps = buildMissionSteps(entry.mission.key);
  } else if (level === "pack" && entry.pack) {
    packKey = entry.pack.key;
    steps = buildPackSteps(entry.pack.key);
  } else {
    // Free routing — build minimal steps from entry hints
    steps = buildFreeRoutingSteps(taskDescription);
  }

  const id = `run-${Date.now()}-${++_counter}`;

  // Auto-configure knowledge if a corpus DB/fixture is present via opts, env, or .claude/knowledge/
  if (!isKnowledgeConfigured()) {
    await autoConfigureKnowledge({
      cwd,
      dbPath: opts.knowledgeDb,
      corpusPath: opts.knowledgeCorpus,
      corePath: opts.knowledgeCore,
      coreModule: opts.knowledgeCoreModule,
    });
  }

  // Knowledge retrieval — per distinct specialist role so step 0's bundle is never broadcast to other roles
  let knowledge = null;
  if (isKnowledgeConfigured()) {
    const byRoleId = new Map();
    const trimmedTask = taskDescription.trim();
    for (const step of steps) {
      if (!step?.role) continue;
      const roleId = step.role.toLowerCase().replace(/\s+/g, "-");
      if (!byRoleId.has(roleId)) {
        byRoleId.set(roleId, await retrieveStepKnowledge(step.role, trimmedTask, step.produces));
      }
      step.knowledge = byRoleId.get(roleId) ?? null;
    }
    knowledge = steps[0]?.knowledge ?? null;
  }

  const run = {
    id,
    taskDescription: taskDescription.trim(),
    entryLevel: level,
    missionKey,
    packKey,
    entryDecision: entry,
    status: "planning",
    steps,
    escalations: [],
    interventions: [],
    createdAt: new Date().toISOString(),
    pausedAt: null,
    completedAt: null,
    completionReport: null,
    knowledge,
  };

  // Persist
  saveRun(cwd, run);

  return run;
}

// ── Step builders ────────────────────────────────────────────────────────────

function buildMissionSteps(missionKey, manifest = null) {
  const mission = getMission(missionKey);

  // Dynamic dispatch — when a manifest is supplied, scale steps from it:
  // dogfood-swarm builds per-domain steps with stage/gate metadata,
  // deep-audit builds one auditor step per component/boundary.
  let flow = mission.artifactFlow;
  if (manifest && mission.dynamicDispatch) {
    flow = missionKey === "dogfood-swarm"
      ? buildSwarmSteps(mission, manifest)
      : buildDynamicSteps(mission, manifest);
  }

  // Spread first so dispatch metadata (stage, domain, isGate, userApproval,
  // parcel, consumedBy, …) carries through, then pin the run.mjs step shape.
  return flow.map((step, i) => ({
    ...step,
    index: i,
    role: step.role,
    produces: step.produces,
    status: "pending",
    artifact: null,
    note: null,
    guidance: buildStepGuidance(step.role, step.produces, mission),
    startedAt: null,
    completedAt: null,
  }));
}

function buildPackSteps(packKey) {
  const pack = getPack(packKey);
  const handoff = getHandoffContract(packKey);

  // Derive steps from the pack's real roster (includes the final review gate
  // and conditional Orchestrator) — never from chainOrder prose, which for
  // brainstorm/deep-audit/swarm contains pseudo-role fragments.
  const roles = getPackRoles(packKey) || pack.roles;

  // Fail loudly on roles missing from the catalog — a run built around a
  // nonexistent role breaks guidance, artifact contracts, and escalation.
  const unknown = roles.filter(name => !ROLE_CATALOG.some(r => r.name === name));
  if (unknown.length > 0) {
    throw new Error(
      `Pack "${packKey}" contains roles not in the role catalog: ${unknown.join(", ")}`
    );
  }

  return roles.map((roleName, i) => {
    // Resolve produces by role lookup into the handoff flow — index alignment
    // is wrong whenever the roster and flow are ordered differently.
    const flowEntry = handoff?.flow?.find(f => f.role === roleName);
    const artifact = flowEntry?.produces || guessArtifact(roleName);
    return {
      index: i,
      role: roleName,
      produces: artifact,
      status: "pending",
      artifact: null,
      note: null,
      guidance: buildStepGuidance(roleName, artifact, null),
      startedAt: null,
      completedAt: null,
    };
  });
}

function buildFreeRoutingSteps(_taskDescription) {
  // Free routing gets a minimal 3-step chain:
  // 1. Analysis (best-fit role from catalog)
  // 2. Execution (operator decides)
  // 3. Review (Critic Reviewer)
  return [
    {
      index: 0,
      role: "Repo Researcher",
      produces: "analysis",
      status: "pending",
      artifact: null,
      note: null,
      guidance: "Analyze the task, identify affected code/systems, produce a findings report.",
      startedAt: null,
      completedAt: null,
    },
    {
      index: 1,
      role: "Backend Engineer",
      produces: "implementation",
      status: "pending",
      artifact: null,
      note: null,
      guidance: "Execute the task based on analysis. Operator may reroute this step to a different role.",
      startedAt: null,
      completedAt: null,
    },
    {
      index: 2,
      role: "Critic Reviewer",
      produces: "verdict",
      status: "pending",
      artifact: null,
      note: null,
      guidance: "Review all artifacts. Accept, reject, or block with evidence.",
      startedAt: null,
      completedAt: null,
    },
  ];
}

// ── Step guidance ────────────────────────────────────────────────────────────

function buildStepGuidance(roleName, produces, mission) {
  const contract = ROLE_ARTIFACT_CONTRACTS[roleName];
  const lines = [];

  lines.push(`Role: ${roleName}`);
  lines.push(`Produce: ${produces}`);

  if (contract) {
    if (contract.requiredSections) {
      lines.push(`Required sections: ${contract.requiredSections.join(", ")}`);
    }
    if (contract.completionRule) {
      lines.push(`Done when: ${contract.completionRule}`);
    }
  }

  if (mission?.stopConditions) {
    lines.push(`Stop conditions: ${mission.stopConditions.join("; ")}`);
  }

  return lines.join("\n");
}

function guessArtifact(roleName) {
  const map = {
    "Orchestrator": "decomposition-plan",
    "Product Strategist": "strategy-brief",
    "Spec Writer": "implementation-spec",
    "Backend Engineer": "change-plan",
    "Frontend Developer": "change-plan",
    "Test Engineer": "test-package",
    "Security Reviewer": "security-findings",
    "Critic Reviewer": "verdict",
    "Docs Architect": "docs-update",
    "Repo Researcher": "analysis",
    "Deployment Verifier": "deploy-check",
    "Release Engineer": "release-plan",
    "Launch Strategist": "launch-plan",
    "Launch Copywriter": "copy-package",
    "Community Manager": "community-plan",
    "Competitive Analyst": "competitive-analysis",
  };
  return map[roleName] || "artifact";
}

// ── Step lifecycle ───────────────────────────────────────────────────────────

/**
 * Start the next pending step in a run.
 * @param {PersistentRun} run
 * @param {string} cwd
 * @returns {RunStep|null}
 */
export function startNext(run, cwd) {
  // Guard: refuse to activate a new step if one is already active (prevents dual-active)
  const alreadyActive = run.steps.find(s => s.status === "active");
  if (alreadyActive) return null;

  const next = run.steps.find(s => s.status === "pending");
  if (!next) return null;

  next.status = "active";
  next.startedAt = new Date().toISOString();
  run.status = "running";

  saveRun(cwd, run);
  syncActiveRole(cwd, {
    activeRole: next.role,
    activePack: run.packKey || run.missionKey || null,
    runId: run.id,
  });
  return next;
}

/**
 * Shared finalization after completion gates succeed.
 */
function finalizeCompletedStep(run, active, artifact, note, cwd, gates) {
  const { validation, buildGateResult, exitConditionResult } = gates;
  active.artifactValidation = validation;
  if (buildGateResult) active.buildGateResult = buildGateResult;
  if (exitConditionResult && !exitConditionResult.skipped) {
    active.exitConditionResult = exitConditionResult;
  }

  active.status = "completed";
  active.artifact = artifact;
  active.note = note || null;
  active.completedAt = new Date().toISOString();

  // Check if all done
  const allDone = run.steps.every(s =>
    s.status === "completed" || s.status === "skipped"
  );
  if (allDone) {
    run.status = "completed";
    run.completedAt = new Date().toISOString();
  }

  saveRun(cwd, run);
  syncActiveRole(cwd, {
    activeRole: null,
    activePack: allDone ? null : (run.packKey || run.missionKey || null),
    runId: allDone ? null : run.id,
  });
  recordRunOutcome(run, cwd);
  return active;
}

/**
 * Complete the current active step.
 * @param {PersistentRun} run
 * @param {string} artifact
 * @param {string} [note]
 * @param {string} cwd
 * @returns {RunStep}
 */
export function completeCurrentStep(run, artifact, note, cwd) {
  const active = run.steps.find(s => s.status === "active");
  if (!active) throw new Error("No active step to complete");

  const gates = runCompletionGates(active, artifact, cwd, run);
  return finalizeCompletedStep(run, active, artifact, note, cwd, gates);
}

/**
 * Async version of `completeCurrentStep`: runs build gates concurrently via
 * `runCompletionGatesAsync` / `enforceBuildGateAsync`.
 * @param {PersistentRun} run
 * @param {string} artifact
 * @param {string} [note]
 * @param {string} cwd
 * @returns {Promise<RunStep>}
 */
export async function completeCurrentStepAsync(run, artifact, note, cwd) {
  const active = run.steps.find(s => s.status === "active");
  if (!active) throw new Error("No active step to complete");

  const gates = await runCompletionGatesAsync(active, artifact, cwd, run);
  return finalizeCompletedStep(run, active, artifact, note, cwd, gates);
}

/**
 * Fail the current active step.
 * @param {PersistentRun} run
 * @param {"partial"|"failed"} status
 * @param {string} reason
 * @param {string} cwd
 * @returns {RunStep}
 */
export function failCurrentStep(run, status, reason, cwd) {
  if (status !== "partial" && status !== "failed") {
    throw new Error(`Invalid fail status: "${status}"`);
  }

  const active = run.steps.find(s => s.status === "active");
  if (!active) throw new Error("No active step to fail");

  active.status = status;
  active.note = reason;
  active.completedAt = new Date().toISOString();

  // Block downstream pending steps
  let foundActive = false;
  for (const step of run.steps) {
    if (step === active) { foundActive = true; continue; }
    if (foundActive && step.status === "pending") {
      step.status = "blocked";
      step.note = `Blocked: upstream ${active.role} ${status}`;
    }
  }

  run.status = status;
  run.completedAt = new Date().toISOString();

  saveRun(cwd, run);
  syncActiveRole(cwd, { activeRole: null, activePack: null, runId: null });
  recordRunOutcome(run, cwd);
  return active;
}

/**
 * Pause a running run (for session resume later).
 * @param {PersistentRun} run
 * @param {string} cwd
 */
export function pauseRun(run, cwd) {
  if (run.status !== "running" && run.status !== "planning") return;
  run.status = "paused";
  run.pausedAt = new Date().toISOString();
  saveRun(cwd, run);
  syncActiveRole(cwd, {
    activeRole: null,
    activePack: run.packKey || run.missionKey || null,
    runId: run.id,
  });
}

/**
 * Resume a paused run.
 * @param {PersistentRun} run
 * @param {string} cwd
 * @returns {RunStep|null} The active or next step
 */
export function resumeRun(run, cwd) {
  if (run.status !== "paused") {
    throw new Error(`Cannot resume run in "${run.status}" state`);
  }

  // Check if there's already an active step
  const active = run.steps.find(s => s.status === "active");
  if (active) {
    run.status = "running";
    run.pausedAt = null;
    saveRun(cwd, run);
    syncActiveRole(cwd, {
      activeRole: active.role,
      activePack: run.packKey || run.missionKey || null,
      runId: run.id,
    });
    return active;
  }

  // Otherwise start the next pending step
  run.status = "running";
  run.pausedAt = null;
  const next = run.steps.find(s => s.status === "pending");
  if (next) {
    next.status = "active";
    next.startedAt = new Date().toISOString();
  }
  saveRun(cwd, run);
  syncActiveRole(cwd, {
    activeRole: next ? next.role : null,
    activePack: run.packKey || run.missionKey || null,
    runId: run.id,
  });
  return next || null;
}

// ── Interventions ────────────────────────────────────────────────────────────

/**
 * Reroute a step to a different role.
 * @param {PersistentRun} run
 * @param {number} stepIndex
 * @param {string} newRole
 * @param {string} reason
 * @param {string} cwd
 */
export function reroute(run, stepIndex, newRole, reason, cwd) {
  const step = run.steps[stepIndex];
  if (!step) throw new Error(`Invalid step index: ${stepIndex}`);
  if (step.status === "completed") throw new Error("Cannot reroute a completed step");
  const inCatalog = ROLE_CATALOG.some(r => r.name === newRole);
  if (!inCatalog) throw new Error(`Role "${newRole}" not in catalog`);

  const oldRole = step.role;
  step.role = newRole;
  step.guidance = buildStepGuidance(newRole, step.produces, null);
  if (newRole !== oldRole) {
    // Invalidate previous role's retrieval bundle & overlay policy so stale context never leaks
    if ("knowledge" in step) {
      step.knowledge = null;
    }
    if (stepIndex === 0 && "knowledge" in run) {
      run.knowledge = null;
    }
  }

  run.interventions.push({
    type: "reroute",
    stepIndex,
    from: oldRole,
    to: newRole,
    reason,
    timestamp: new Date().toISOString(),
  });

  saveRun(cwd, run);
  if (step.status === "active" && run.status === "running") {
    syncActiveRole(cwd, {
      activeRole: newRole,
      activePack: run.packKey || run.missionKey || null,
      runId: run.id,
    });
  }
}

/**
 * Refresh a step's role-scoped knowledge after rerouting when a live corpus is available.
 * Safe no-op when no corpus is configured or the corpus is unreadable.
 * @param {PersistentRun} run
 * @param {number} stepIndex
 * @param {string} cwd
 * @param {object} [opts]
 */
export async function refreshStepKnowledge(run, stepIndex, cwd, opts = {}) {
  const step = run.steps[stepIndex];
  if (!step?.role) return null;

  if (!isKnowledgeConfigured()) {
    await autoConfigureKnowledge({
      cwd,
      dbPath: opts.knowledgeDb,
      corpusPath: opts.knowledgeCorpus,
      corePath: opts.knowledgeCore,
      coreModule: opts.knowledgeCoreModule,
    });
  }
  if (!isKnowledgeConfigured()) return null;

  const updated = await retrieveStepKnowledge(step.role, run.taskDescription, step.produces);
  step.knowledge = updated;
  if (stepIndex === 0) {
    run.knowledge = updated;
  }
  saveRun(cwd, run);
  return updated;
}

/**
 * Record an escalation during execution.
 * @param {PersistentRun} run
 * @param {string} from
 * @param {string} to
 * @param {string} trigger
 * @param {string} action
 * @param {string} cwd
 * @returns {{reopened: boolean, warning: string|null}}
 */
export function escalate(run, from, to, trigger, action, cwd) {
  const escalation = {
    from, to, trigger, action,
    timestamp: new Date().toISOString(),
    reopened: false,
    warning: null,
  };
  run.escalations.push(escalation);

  // Find the LAST matching completed step for the target role
  let targetStep = null;
  for (let i = run.steps.length - 1; i >= 0; i--) {
    if (run.steps[i].role === to && run.steps[i].status === "completed") {
      targetStep = run.steps[i];
      break;
    }
  }

  if (targetStep) {
    targetStep.status = "pending";
    targetStep.artifact = null;
    targetStep.note = `Re-opened by escalation: ${trigger}`;
    targetStep.completedAt = null;
    escalation.reopened = true;

    // Unblock downstream steps that were blocked by this step's absence
    for (let i = targetStep.index + 1; i < run.steps.length; i++) {
      if (run.steps[i].status === "blocked") {
        run.steps[i].status = "pending";
        run.steps[i].note = `Unblocked: ${to} re-opened for escalation`;
      }
    }

    // A completed run with a re-opened step is no longer complete —
    // mirror reopenStep so formatNext doesn't report "All done."
    if (run.status === "completed") {
      run.status = "paused";
      run.completedAt = null;
    }
  } else {
    const inChain = run.steps.some(s => s.role === to);
    escalation.warning = inChain
      ? `Role "${to}" has no completed step to re-open.`
      : `Role "${to}" is not in this run's chain.`;
  }

  run.interventions.push({
    type: "escalate",
    from, to, trigger, action,
    reopened: escalation.reopened,
    warning: escalation.warning,
    timestamp: escalation.timestamp,
  });

  saveRun(cwd, run);
  return { reopened: escalation.reopened, warning: escalation.warning };
}

/**
 * Retry a failed/partial step.
 * @param {PersistentRun} run
 * @param {number} stepIndex
 * @param {string} cwd
 */
export function retry(run, stepIndex, cwd) {
  const step = run.steps[stepIndex];
  if (!step) throw new Error(`Invalid step index: ${stepIndex}`);
  // blocked is retryable so an operator block (or a mistaken one) has a recovery path
  if (step.status !== "failed" && step.status !== "partial" && step.status !== "blocked") {
    throw new Error(`Step ${stepIndex} is "${step.status}", not failed/partial/blocked`);
  }

  const previousStatus = step.status;
  step.status = "pending";
  step.artifact = null;
  step.note = `Retried (was ${previousStatus})`;
  step.completedAt = null;

  // Unblock downstream
  for (let i = stepIndex + 1; i < run.steps.length; i++) {
    if (run.steps[i].status === "blocked") {
      run.steps[i].status = "pending";
      run.steps[i].note = `Unblocked: step ${stepIndex} retried`;
    }
  }

  // Reset run status if it was failed/partial
  if (run.status === "failed" || run.status === "partial") {
    run.status = "paused";
    run.completedAt = null;
  }

  run.interventions.push({
    type: "retry",
    stepIndex,
    role: step.role,
    timestamp: new Date().toISOString(),
  });

  saveRun(cwd, run);
}

/**
 * Mark a step as blocked with a reason.
 * @param {PersistentRun} run
 * @param {number} stepIndex
 * @param {string} reason
 * @param {string} cwd
 */
export function blockStep(run, stepIndex, reason, cwd) {
  const step = run.steps[stepIndex];
  if (!step) throw new Error(`Invalid step index: ${stepIndex}`);
  // Enforce the canonical state machine — blocking a completed/failed step
  // would strand the run with no CLI recovery path.
  if (!isValidStepTransition(step.status, "blocked")) {
    throw new Error(
      `Cannot block step ${stepIndex} (${step.role}) — invalid transition "${step.status}" → "blocked". ` +
      `Only pending or active steps can be blocked.`
    );
  }

  const wasActive = step.status === "active";
  step.status = "blocked";
  step.note = reason;
  step.completedAt = new Date().toISOString();

  run.interventions.push({
    type: "block",
    stepIndex,
    role: step.role,
    reason,
    timestamp: new Date().toISOString(),
  });

  saveRun(cwd, run);
  if (wasActive) {
    syncActiveRole(cwd, {
      activeRole: null,
      activePack: run.packKey || run.missionKey || null,
      runId: run.id,
    });
  }
  // A blocked step ends the run only when nothing is left pending or active.
  // The run status stays as it was; the ledger row says "blocked".
  recordRunOutcome(run, cwd);
}

/**
 * Give up on a run that has not already ended.
 * The first end state is the ledger line. A later call does not rewrite it.
 * @param {PersistentRun} run
 * @param {string} cwd
 * @returns {PersistentRun}
 */
export function abandonRun(run, cwd) {
  if (!run || !run.id) {
    const err = new Error("No run to abandon");
    err.exitCode = 1;
    err.hint = "Abandon applies to a run that was started.";
    throw err;
  }
  if (!cwd) {
    const err = new Error("cwd is required to abandon a run");
    err.exitCode = 1;
    err.hint = "Pass the project directory the run was saved in.";
    throw err;
  }
  if (run.status === "abandoned") {
    recordRunOutcome(run, cwd);
    return run;
  }
  const prior = readOutcomes(cwd).some((row) => row.runId === run.id);
  if (prior || run.status === "completed" || run.status === "failed" || run.status === "partial") {
    const err = new Error(`Cannot abandon a run in "${run.status}" state. The ledger keeps the first end state.`);
    err.exitCode = 1;
    err.hint = "A run records one outcome. Re-completing it does not write a second line.";
    throw err;
  }
  run.status = "abandoned";
  run.completedAt = new Date().toISOString();
  saveRun(cwd, run);
  syncActiveRole(cwd, { activeRole: null, activePack: null, runId: null });
  recordRunOutcome(run, cwd);
  return run;
}

/**
 * Reopen a completed step (force re-execution).
 * @param {PersistentRun} run
 * @param {number} stepIndex
 * @param {string} reason
 * @param {string} cwd
 */
export function reopenStep(run, stepIndex, reason, cwd) {
  const step = run.steps[stepIndex];
  if (!step) throw new Error(`Invalid step index: ${stepIndex}`);
  if (step.status !== "completed" && step.status !== "partial" && step.status !== "blocked") {
    throw new Error(`Step ${stepIndex} is "${step.status}", can only reopen completed/partial/blocked`);
  }

  step.status = "pending";
  step.artifact = null;
  step.note = `Re-opened: ${reason}`;
  step.completedAt = null;

  // Reset run status if it was completed
  if (run.status === "completed") {
    run.status = "paused";
    run.completedAt = null;
  }

  run.interventions.push({
    type: "reopen",
    stepIndex,
    role: step.role,
    reason,
    timestamp: new Date().toISOString(),
  });

  saveRun(cwd, run);
}

// ── Introspection ────────────────────────────────────────────────────────────

/**
 * Get the current position in a run.
 * @param {PersistentRun} run
 * @returns {{activeStep: RunStep|null, nextStep: RunStep|null, completedCount: number, totalSteps: number, progress: string}}
 */
export function getPosition(run) {
  const active = run.steps.find(s => s.status === "active");
  const next = active ? null : run.steps.find(s => s.status === "pending");
  const completed = run.steps.filter(s => s.status === "completed").length;
  const total = run.steps.length;

  return {
    activeStep: active || null,
    nextStep: next || null,
    completedCount: completed,
    totalSteps: total,
    progress: `${completed}/${total}`,
  };
}

/**
 * Explain the current run state in detail.
 * @param {PersistentRun} run
 * @returns {string}
 */
export function explainRun(run) {
  const pos = getPosition(run);
  const lines = [];

  // Header
  const levelLabel = run.entryLevel === "mission"
    ? `Mission: ${getMission(run.missionKey)?.name || run.missionKey}`
    : run.entryLevel === "pack"
      ? `Pack: ${getPack(run.packKey)?.name || run.packKey}`
      : "Free Routing";

  lines.push(`# Run: ${run.id}`);
  lines.push(`**Task:** ${run.taskDescription}`);
  lines.push(`**Level:** ${levelLabel}`);
  lines.push(`**Status:** ${run.status.toUpperCase()} (${pos.progress} steps completed)`);
  lines.push(`**Created:** ${run.createdAt}`);
  if (run.pausedAt) lines.push(`**Paused:** ${run.pausedAt}`);
  if (run.completedAt) lines.push(`**Completed:** ${run.completedAt}`);

  // Steps
  lines.push("");
  lines.push("## Steps");
  for (const step of run.steps) {
    const icon = step.status === "completed" ? "[x]" :
                 step.status === "active"    ? "[>]" :
                 step.status === "partial"   ? "[~]" :
                 step.status === "failed"    ? "[!]" :
                 step.status === "blocked"   ? "[-]" :
                 step.status === "skipped"   ? "[s]" : "[ ]";
    const artifact = step.artifact ? ` → ${step.produces}` : "";
    const note = step.note ? ` (${step.note})` : "";
    lines.push(`  ${icon} ${step.index}. ${step.role}${artifact}${note}`);
  }

  // Active step guidance
  if (pos.activeStep) {
    lines.push("");
    lines.push("## Current Step Guidance");
    lines.push(pos.activeStep.guidance || "No specific guidance.");
  } else if (pos.nextStep) {
    lines.push("");
    lines.push("## Next Step");
    lines.push(`${pos.nextStep.role} → ${pos.nextStep.produces}`);
    lines.push(pos.nextStep.guidance || "No specific guidance.");
  }

  // Escalations
  if (run.escalations.length > 0) {
    lines.push("");
    lines.push("## Escalations");
    for (const esc of run.escalations) {
      lines.push(`  - ${esc.from} → ${esc.to}: ${esc.trigger}`);
    }
  }

  // Interventions
  if (run.interventions.length > 0) {
    lines.push("");
    lines.push("## Interventions");
    for (const iv of run.interventions) {
      lines.push(`  - [${iv.type}] ${iv.timestamp}: ${JSON.stringify(iv)}`);
    }
  }

  return lines.join("\n");
}

/**
 * Format a short "what's next" summary.
 * @param {PersistentRun} run
 * @returns {string}
 */
export function formatNext(run) {
  const pos = getPosition(run);

  if (run.status === "completed") {
    return `Run completed (${pos.progress} steps). All done.`;
  }

  if (run.status === "failed" || run.status === "partial") {
    const failedStep = run.steps.find(s => s.status === "failed" || s.status === "partial");
    return `Run ${run.status} at step ${failedStep?.index ?? "?"} (${failedStep?.role || "?"}). ` +
           `Use \`roleos retry ${failedStep?.index}\` to retry or \`roleos escalate\` to reroute.`;
  }

  if (pos.activeStep) {
    return `Active: step ${pos.activeStep.index} — ${pos.activeStep.role} → ${pos.activeStep.produces}\n` +
           `Progress: ${pos.progress}\n\n` +
           (pos.activeStep.guidance || "");
  }

  if (pos.nextStep) {
    return `Next: step ${pos.nextStep.index} — ${pos.nextStep.role} → ${pos.nextStep.produces}\n` +
           `Progress: ${pos.progress}\n` +
           `Run \`roleos next\` to start this step.\n\n` +
           (pos.nextStep.guidance || "");
  }

  return `Run is ${run.status}. No actionable steps.`;
}

// ── Completion report ────────────────────────────────────────────────────────

/**
 * Generate a completion report for a finished run.
 * @param {PersistentRun} run
 * @returns {object}
 */
export function generateReport(run) {
  const pos = getPosition(run);
  const artifacts = run.steps
    .filter(s => s.status === "completed" && s.artifact)
    .map(s => ({ role: s.role, type: s.produces, artifact: s.artifact }));

  const levelName = run.entryLevel === "mission"
    ? getMission(run.missionKey)?.name || run.missionKey
    : run.entryLevel === "pack"
      ? getPack(run.packKey)?.name || run.packKey
      : "Free Routing";

  const honestPartial = run.missionKey
    ? getMission(run.missionKey)?.honestPartial
    : null;

  const isComplete = run.status === "completed";
  const isPartial = run.status === "partial";
  const isFailed = run.status === "failed";

  const report = {
    runId: run.id,
    entryLevel: run.entryLevel,
    levelName,
    taskDescription: run.taskDescription,
    outcome: run.status,
    progress: pos.progress,
    createdAt: run.createdAt,
    completedAt: run.completedAt,
    steps: run.steps.map(s => ({
      index: s.index,
      role: s.role,
      produces: s.produces,
      status: s.status,
      hasArtifact: !!s.artifact,
      note: s.note,
      knowledge: s.knowledge ? {
        status: s.knowledge.status,
        role_id: s.knowledge.retrieval_bundle?.role_id ?? null,
        selected_count: s.knowledge.retrieval_bundle?.selected?.length ?? 0,
      } : null,
    })),
    artifactsProduced: artifacts.length,
    artifactChain: artifacts,
    escalationCount: run.escalations.length,
    interventionCount: run.interventions.length,
    knowledge: run.knowledge ? {
      status: run.knowledge.status,
      selected_count: run.knowledge.retrieval_bundle?.selected?.length ?? 0,
      trust_posture: run.knowledge.retrieval_bundle?.provenance?.trust_posture ?? "unknown",
      freshness_posture: run.knowledge.retrieval_bundle?.provenance?.freshness_posture ?? "unknown",
      warning_codes: (run.knowledge.retrieval_bundle?.warnings ?? []).map((w) => w.code),
    } : null,
    honestPartial: (isPartial || isFailed) ? honestPartial : null,
    verdict: isComplete
      ? "Run completed — all steps passed."
      : isPartial
        ? `Run partially completed (${pos.progress}).${honestPartial ? " " + honestPartial : ""}`
        : isFailed
          ? `Run failed at step ${run.steps.find(s => s.status === "failed")?.index ?? "?"} ` +
            `(${run.steps.find(s => s.status === "failed")?.role || "unknown"}).`
          : `Run still in progress (${pos.progress}).`,
  };

  run.completionReport = report;
  return report;
}

/**
 * Format a completion report as human-readable text.
 * @param {object} report
 * @returns {string}
 */
export function formatReport(report) {
  const lines = [];

  lines.push(`# Run Report: ${report.levelName}`);
  lines.push("");
  lines.push(`**Task:** ${report.taskDescription}`);
  lines.push(`**Entry:** ${report.entryLevel}`);
  lines.push(`**Outcome:** ${report.outcome.toUpperCase()}`);
  lines.push(`**Progress:** ${report.progress}`);
  lines.push(`**Artifacts:** ${report.artifactsProduced}`);
  if (report.escalationCount > 0) lines.push(`**Escalations:** ${report.escalationCount}`);
  if (report.interventionCount > 0) lines.push(`**Interventions:** ${report.interventionCount}`);

  lines.push("");
  lines.push("## Steps");
  for (const step of report.steps) {
    const icon = step.status === "completed" ? "[x]" :
                 step.status === "active"    ? "[>]" :
                 step.status === "partial"   ? "[~]" :
                 step.status === "failed"    ? "[!]" :
                 step.status === "blocked"   ? "[-]" : "[ ]";
    const artifact = step.hasArtifact ? ` → ${step.produces}` : "";
    const note = step.note ? ` (${step.note})` : "";
    lines.push(`  ${icon} ${step.index}. ${step.role}${artifact}${note}`);
  }

  // Knowledge posture (Phase 5)
  if (report.knowledge) {
    lines.push("");
    lines.push("## Knowledge");
    lines.push(`  Status: ${report.knowledge.status}`);
    lines.push(`  Evidence: ${report.knowledge.selected_count} chunks selected`);
    lines.push(`  Trust: ${report.knowledge.trust_posture} | Freshness: ${report.knowledge.freshness_posture}`);
    if (report.knowledge.warning_codes.length > 0) {
      lines.push(`  Warnings: ${report.knowledge.warning_codes.join(", ")}`);
    }
  }

  if (report.honestPartial) {
    lines.push("");
    lines.push("## Honest Partial");
    lines.push(report.honestPartial);
  }

  lines.push("");
  lines.push("## Verdict");
  lines.push(report.verdict);

  return lines.join("\n");
}

// ── Persistence ──────────────────────────────────────────────────────────────

function runsIndexPath(cwd) {
  return join(cwd, RUNS_INDEX_FILE);
}

function summarizeRunRecord(run, st) {
  return {
    mtimeMs: st.mtimeMs,
    size: st.size,
    id: run.id,
    task: run.taskDescription,
    status: run.status,
    level: run.entryLevel,
    missionKey: run.missionKey ?? null,
    createdAt: run.createdAt,
  };
}

function toPublicRunSummary(entry) {
  return {
    id: entry.id,
    task: entry.task,
    status: entry.status,
    level: entry.level,
    missionKey: entry.missionKey ?? null,
    createdAt: entry.createdAt,
  };
}

function readRunsIndex(cwd) {
  const p = runsIndexPath(cwd);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    if (parsed && typeof parsed === "object" && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
      return { ...parsed.entries };
    }
  } catch { /* ignore corrupt cache; rebuilt lazily from run files */ }
  return {};
}

function writeRunsIndex(cwd, entries) {
  try {
    atomicWriteFile(runsIndexPath(cwd), JSON.stringify({ version: 1, entries }));
  } catch { /* best-effort index cache */ }
}

/**
 * Resolve a run summary using stat-validated `.claude/runs-index.json`, falling back
 * to full JSON parsing only for unindexed or modified files (ae4a425a).
 */
function readRunSummaryEntry(dir, fileName, indexEntries) {
  const stem = fileName.slice(0, -5);
  try {
    assertValidRunId(stem);
    const fullPath = join(dir, fileName);
    const st = statSync(fullPath);
    const cached = indexEntries[stem];
    if (
      cached &&
      typeof cached === "object" &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size &&
      cached.id === stem &&
      typeof cached.createdAt === "string"
    ) {
      return { entry: cached, run: null, dirty: false };
    }
    const run = JSON.parse(readFileSync(fullPath, "utf-8"));
    if (!run || typeof run !== "object") {
      const had = Object.prototype.hasOwnProperty.call(indexEntries, stem);
      delete indexEntries[stem];
      return { entry: null, run: null, dirty: had };
    }
    assertValidRunId(run.id);
    if (run.id !== stem) {
      const had = Object.prototype.hasOwnProperty.call(indexEntries, stem);
      delete indexEntries[stem];
      return { entry: null, run: null, dirty: had };
    }
    const entry = summarizeRunRecord(run, st);
    indexEntries[stem] = entry;
    return { entry, run, dirty: true };
  } catch {
    const had = Object.prototype.hasOwnProperty.call(indexEntries, stem);
    delete indexEntries[stem];
    return { entry: null, run: null, dirty: had };
  }
}

/**
 * Save a run to disk atomically after validating run ID containment.
 * Updates the lightweight `.claude/runs-index.json` metadata index so subsequent
 * `listRuns` and `findActiveRun` calls avoid re-parsing completed runs (ae4a425a).
 * @param {string} cwd
 * @param {PersistentRun} run
 */
export function saveRun(cwd, run) {
  const target = runPath(cwd, run?.id);
  atomicWriteFile(target, JSON.stringify(run, null, 2));
  try {
    const st = statSync(target);
    const entries = readRunsIndex(cwd);
    entries[run.id] = summarizeRunRecord(run, st);
    writeRunsIndex(cwd, entries);
  } catch { /* best-effort index refresh */ }
}

/**
 * Load a run from disk.
 * @param {string} cwd
 * @param {string} id
 * @returns {PersistentRun|null}
 */
export function loadRun(cwd, id) {
  const p = runPath(cwd, id);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8"));
  } catch {
    const rel = `${RUNS_DIR}/${id}.json`;
    const err = new Error(`Run file unreadable: ${rel} — delete or restore it`);
    err.exitCode = 1;
    err.code = "RUN_UNREADABLE";
    err.hint = "Delete or restore the file, then retry.";
    throw err;
  }
}

/**
 * List all runs in the working directory.
 * Skips files whose embedded `run.id` is invalid or does not match the filename stem.
 * @param {string} cwd
 * @returns {Array<{id: string, task: string, status: string, level: string, missionKey: string|null, createdAt: string}>}
 */
export function listRuns(cwd) {
  const dir = runsDir(cwd);
  if (!existsSync(dir)) return [];

  const files = readdirSync(dir).filter(f => f.endsWith(".json"));
  const indexEntries = readRunsIndex(cwd);
  const seenStems = new Set();
  let dirty = false;
  const summaries = [];

  for (const f of files) {
    const stem = f.slice(0, -5);
    seenStems.add(stem);
    const res = readRunSummaryEntry(dir, f, indexEntries);
    if (res.dirty) dirty = true;
    if (res.entry) summaries.push(toPublicRunSummary(res.entry));
  }

  for (const key of Object.keys(indexEntries)) {
    if (!seenStems.has(key)) {
      delete indexEntries[key];
      dirty = true;
    }
  }
  if (dirty) writeRunsIndex(cwd, indexEntries);

  return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Find the most recent active (running/paused/planning) run.
 * Skips files whose embedded `run.id` is invalid or does not match the filename stem.
 * @param {string} cwd
 * @returns {PersistentRun|null}
 */
export function findActiveRun(cwd) {
  const dir = runsDir(cwd);
  if (!existsSync(dir)) return null;

  const files = readdirSync(dir)
    .filter(f => f.endsWith(".json"))
    .sort().reverse(); // newest first by filename (timestamp in ID)

  const indexEntries = readRunsIndex(cwd);
  let dirty = false;

  for (const f of files) {
    const res = readRunSummaryEntry(dir, f, indexEntries);
    if (res.dirty) dirty = true;
    if (!res.entry) continue;
    if (ACTIVE_RUN_STATUSES.has(res.entry.status)) {
      if (dirty) writeRunsIndex(cwd, indexEntries);
      if (res.run) return res.run;
      try {
        const stem = f.slice(0, -5);
        const fullRun = JSON.parse(readFileSync(join(dir, f), "utf-8"));
        if (fullRun && typeof fullRun === "object" && fullRun.id === stem) {
          return fullRun;
        }
      } catch { /* skip corrupt file */ }
    }
  }

  if (dirty) writeRunsIndex(cwd, indexEntries);
  return null;
}

// ── Friction measurement ─────────────────────────────────────────────────────

/**
 * Measure operator friction for a completed run.
 * Counts touches (interventions, manual steps, escalations).
 * @param {PersistentRun} run
 * @returns {{totalTouches: number, interventions: number, escalations: number, manualSteps: number, stepsWithNotes: number, frictionScore: string}}
 */
export function measureFriction(run) {
  const interventions = run.interventions.length;
  const escalations = run.escalations.length;
  const manualSteps = run.steps.length; // all steps require operator for now
  const stepsWithNotes = run.steps.filter(s => s.note).length;
  const totalTouches = interventions + escalations + manualSteps;

  let frictionScore;
  if (totalTouches <= run.steps.length) frictionScore = "low";
  else if (totalTouches <= run.steps.length * 2) frictionScore = "medium";
  else frictionScore = "high";

  return {
    totalTouches,
    interventions,
    escalations,
    manualSteps,
    stepsWithNotes,
    frictionScore,
  };
}
