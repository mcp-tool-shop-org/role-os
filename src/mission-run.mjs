/**
 * Mission Runner — Phase S (v1.8.0)
 *
 * Executes a mission through the full Role OS stack:
 *   mission → packet → route → pack → artifacts → review → completion report
 *
 * The runner does NOT execute code — it orchestrates the contract chain
 * and tracks state so that operators (human or agent) know exactly
 * where they are, what's been produced, and what's next.
 */

import { MISSIONS, getMission, validateMission } from "./mission.mjs";
import { validateArtifact, resolveArtifactContent, warnArtifactValidation } from "./artifacts.mjs";
import { enforceBuildGate, enforceBuildGateAsync, formatBuildGateStatus } from "./swarm/build-gate.mjs";
import { enforceExitCondition } from "./swarm/exit-condition.mjs";
import { recordRunOutcome } from "./calibration.mjs";

let _runCounter = 0;

// ── Run states ──────────────────────────────────────────────────────────────

/**
 * @typedef {"pending"|"active"|"completed"|"partial"|"failed"|"escalated"} StepStatus
 */

/**
 * @typedef {Object} MissionStep
 * @property {string} role
 * @property {string} produces - artifact type
 * @property {string|null} consumedBy - next role or null
 * @property {StepStatus} status
 * @property {string|null} artifact - produced artifact content/reference
 * @property {string|null} note - operator note
 * @property {string|null} startedAt
 * @property {string|null} completedAt
 */

/**
 * @typedef {"planning"|"running"|"completed"|"partial"|"failed"} RunStatus
 */

/**
 * @typedef {Object} MissionRun
 * @property {string} id
 * @property {string} missionKey
 * @property {string} taskDescription
 * @property {RunStatus} status
 * @property {MissionStep[]} steps
 * @property {Array<{from: string, to: string, trigger: string, action: string, timestamp: string}>} escalations
 * @property {string} startedAt
 * @property {string|null} completedAt
 * @property {object|null} completionReport
 */

// ── Create a run ────────────────────────────────────────────────────────────

/**
 * Create a new mission run from a mission key and task description.
 *
 * @param {string} missionKey
 * @param {string} taskDescription
 * @returns {MissionRun}
 */
export function createRun(missionKey, taskDescription, options = {}) {
  const mission = getMission(missionKey);
  if (!mission) {
    throw new Error(`Mission "${missionKey}" not found. Available: ${Object.keys(MISSIONS).join(", ")}`);
  }

  const validation = validateMission(missionKey);
  if (!validation.valid) {
    throw new Error(`Mission "${missionKey}" has issues: ${validation.issues.join("; ")}`);
  }

  const id = `${missionKey}-${Date.now()}-${++_runCounter}`;

  let steps;
  const dd = mission.dynamicDispatch;

  if (missionKey === "dogfood-swarm" && dd && options.manifest) {
    // Swarm dispatch — build staged domain steps from swarm manifest
    steps = buildSwarmSteps(mission, options.manifest);
  } else if (dd && options.manifest) {
    // Dynamic dispatch — build steps from manifest
    steps = buildDynamicSteps(mission, options.manifest);
  } else {
    // Static dispatch — use artifactFlow as-is
    steps = mission.artifactFlow.map((step) => ({
      role: step.role,
      produces: step.produces,
      consumedBy: step.consumedBy,
      status: "pending",
      artifact: null,
      artifactValidation: null,
      note: null,
      startedAt: null,
      completedAt: null,
    }));
  }

  return {
    id,
    missionKey,
    taskDescription,
    status: "planning",
    steps,
    escalations: [],
    startedAt: new Date().toISOString(),
    completedAt: null,
    completionReport: null,
    dynamicDispatch: dd && options.manifest ? true : false,
    manifest: options.manifest || null,
    knowledge: options.knowledge || null, // Phase 5: PacketKnowledge from retrieval
  };
}

/**
 * Build steps from manifest for dynamic dispatch missions.
 * Exported so the persistent runner (run.mjs) can scale steps from a manifest.
 * @param {Object} mission
 * @param {Object} manifest - The audit-manifest.json content
 * @returns {MissionStep[]}
 */
export function buildDynamicSteps(mission, manifest) {
  const dd = mission.dynamicDispatch;
  const steps = [];

  // Scaling roles: one step per manifest entry
  const components = manifest[dd.componentAuditorPer] || [];
  const boundaries = manifest[dd.seamAuditorPer] || manifest.boundaries || [];

  // Component Auditor × N
  for (const comp of components) {
    steps.push({
      role: "Component Auditor",
      produces: "component-audit-report",
      consumedBy: "Audit Synthesizer",
      parcel: comp.id || comp.name,
      status: "pending",
      artifact: null,
      artifactValidation: null,
      note: null,
      startedAt: null,
      completedAt: null,
    });
  }

  // Test Truth Auditor × M
  for (const comp of components) {
    steps.push({
      role: "Test Truth Auditor",
      produces: "test-truth-report",
      consumedBy: "Audit Synthesizer",
      parcel: comp.id || comp.name,
      status: "pending",
      artifact: null,
      artifactValidation: null,
      note: null,
      startedAt: null,
      completedAt: null,
    });
  }

  // Seam Auditor × K
  for (const boundary of boundaries) {
    const label = boundary.id || `${boundary.from}-${boundary.to}`;
    steps.push({
      role: "Seam Auditor",
      produces: "seam-audit-report",
      consumedBy: "Audit Synthesizer",
      parcel: label,
      status: "pending",
      artifact: null,
      artifactValidation: null,
      note: null,
      startedAt: null,
      completedAt: null,
    });
  }

  // Non-scaling roles from artifactFlow (Audit Synthesizer, Critic Reviewer)
  for (const step of mission.artifactFlow) {
    if (!dd.scalingRoles.includes(step.role)) {
      steps.push({
        role: step.role,
        produces: step.produces,
        consumedBy: step.consumedBy,
        status: "pending",
        artifact: null,
        artifactValidation: null,
        note: null,
        startedAt: null,
        completedAt: null,
      });
    }
  }

  return steps;
}

/**
 * Build steps from swarm manifest for dogfood-swarm missions.
 * Creates domain agent steps per stage with coordinator gates.
 * Exported so the persistent runner (run.mjs) can scale steps from a manifest.
 * @param {Object} mission
 * @param {Object} manifest - The swarm-manifest.json content
 * @returns {MissionStep[]}
 */
export function buildSwarmSteps(mission, manifest) {
  const steps = [];
  const domains = manifest.domains || [];
  const stages = manifest.stages || ["health-a", "health-b", "health-c", "feature", "treatment"];
  const waveLoops = mission.waveLoops || [];

  // For each stage, create domain agent steps + coordinator gate
  for (const stage of stages) {
    const loopDef = waveLoops.find(w => w.stage === stage);

    // One step per domain agent
    for (const domain of domains) {
      steps.push({
        role: domain.role,
        produces: "wave-report",
        consumedBy: "Swarm Coordinator",
        domain: domain.id,
        stage,
        waveIteration: 0,
        patterns: domain.patterns,
        status: "pending",
        artifact: null,
        artifactValidation: null,
        note: null,
        startedAt: null,
        completedAt: null,
      });
    }

    // Coordinator gate step after domain agents
    steps.push({
      role: "Swarm Coordinator",
      produces: "swarm-gate",
      consumedBy: stage === stages[stages.length - 1] ? "Swarm Synthesizer" : domains[0]?.role || null,
      stage,
      isGate: true,
      exitCondition: loopDef?.exitCondition || null,
      maxIterations: loopDef?.maxIterations || 1,
      buildGate: loopDef?.buildGate ?? true,
      userApproval: loopDef?.userApproval ?? false,
      lens: loopDef?.lens || null,
      status: "pending",
      artifact: null,
      artifactValidation: null,
      note: null,
      startedAt: null,
      completedAt: null,
    });
  }

  // Final stage: Synthesizer + Critic
  steps.push({
    role: "Swarm Synthesizer",
    produces: "swarm-final-report",
    consumedBy: "Critic Reviewer",
    stage: "final",
    status: "pending",
    artifact: null,
    artifactValidation: null,
    note: null,
    startedAt: null,
    completedAt: null,
  });

  steps.push({
    role: "Critic Reviewer",
    produces: "review-verdict",
    consumedBy: null,
    stage: "final",
    status: "pending",
    artifact: null,
    artifactValidation: null,
    note: null,
    startedAt: null,
    completedAt: null,
  });

  return steps;
}

// ── Step through a run ──────────────────────────────────────────────────────

/**
 * Start the next pending step.
 * @param {MissionRun} run
 * @returns {MissionStep|null} The started step, or null if no pending steps
 */
export function startNextStep(run) {
  // Guard: refuse to activate a new step if one is already active (prevents dual-active)
  const alreadyActive = run.steps.find((s) => s.status === "active");
  if (alreadyActive) return null;

  const next = run.steps.find((s) => s.status === "pending");
  if (!next) return null;

  next.status = "active";
  next.startedAt = new Date().toISOString();
  run.status = "running";

  return next;
}

/**
 * User-approval swarm gates are a control: complete is refused until
 * `roleos swarm approve` has persisted userApprovalStatus === "approved".
 * @param {{ isGate?: boolean, userApproval?: boolean, userApprovalStatus?: string, stage?: string }} step
 */
export function assertGateApproval(step) {
  if (step.isGate && step.userApproval && step.userApprovalStatus !== "approved") {
    const stage = step.stage || "user";
    const err = new Error(
      `Cannot complete ${stage} gate without user approval. Run 'roleos swarm approve' first.`
    );
    err.exitCode = 1;
    err.hint = "roleos swarm approve";
    throw err;
  }
}

/**
 * Hard gates that must pass before a step can complete, plus artifact
 * validation (warn, don't block). Reads file content when `artifact` is a
 * path under cwd. Gate steps with exitCondition parse same-stage
 * wave-reports and refuse while open CRITICAL/HIGH remain.
 * @param {object} active
 * @param {string} artifact
 * @param {string} [cwd]
 * @param {object} [run] - required when active.isGate && active.exitCondition
 * @returns {{ validation: object, buildGateResult: object|null, exitConditionResult: object|null }}
 */
export function runCompletionGates(active, artifact, cwd, run) {
  assertGateApproval(active);
  let exitConditionResult = null;
  if (active.isGate && active.exitCondition) {
    exitConditionResult = enforceExitCondition({
      step: active, run, cwd, artifact,
    });
  }
  let buildGateResult = null;
  if (active.buildGate === true) {
    buildGateResult = enforceBuildGate(cwd);
  }
  const content = resolveArtifactContent(artifact, cwd);
  const validation = validateArtifact(active.role, content);
  return { validation, buildGateResult, exitConditionResult };
}

/**
 * Async version of `runCompletionGates`: runs `enforceBuildGateAsync` so lint,
 * typecheck, and test checks execute concurrently on non-Rust projects.
 * @param {object} active
 * @param {string} artifact
 * @param {string} [cwd]
 * @param {object} [run]
 * @returns {Promise<{ validation: object, buildGateResult: object|null, exitConditionResult: object|null }>}
 */
export async function runCompletionGatesAsync(active, artifact, cwd, run) {
  assertGateApproval(active);
  let exitConditionResult = null;
  if (active.isGate && active.exitCondition) {
    exitConditionResult = enforceExitCondition({
      step: active, run, cwd, artifact,
    });
  }
  let buildGateResult = null;
  if (active.buildGate === true) {
    buildGateResult = await enforceBuildGateAsync(cwd);
  }
  const content = resolveArtifactContent(artifact, cwd);
  const validation = validateArtifact(active.role, content);
  return { validation, buildGateResult, exitConditionResult };
}

function finalizeMissionStep(run, active, artifact, note, cwd, explicitCwd, gates) {
  const { validation, buildGateResult, exitConditionResult } = gates;
  active.artifactValidation = validation;
  if (buildGateResult) active.buildGateResult = buildGateResult;
  if (exitConditionResult && !exitConditionResult.skipped) {
    active.exitConditionResult = exitConditionResult;
  }
  warnArtifactValidation(validation);
  if (buildGateResult) console.log(formatBuildGateStatus(buildGateResult));

  active.status = "completed";
  active.artifact = artifact;
  active.note = note || null;
  active.completedAt = new Date().toISOString();

  const allDone = run.steps.every((s) => s.status === "completed");
  if (allDone) {
    run.status = "completed";
    run.completedAt = new Date().toISOString();
  }

  if (explicitCwd) recordMissionOutcome(run, cwd);
  return active;
}

/**
 * Complete the current active step with an artifact.
 * @param {MissionRun} run
 * @param {string} artifact - The produced artifact (content or reference)
 * @param {string} [note] - Optional operator note
 * @param {string} [cwd] - Working directory to resolve artifact paths and run the build gate
 * @returns {MissionStep}
 */
export function completeStep(run, artifact, note, cwd = process.cwd()) {
  const explicitCwd = arguments.length >= 4;
  const active = run.steps.find((s) => s.status === "active");
  if (!active) {
    throw new Error("No active step to complete");
  }

  const gates = runCompletionGates(active, artifact, cwd, run);
  return finalizeMissionStep(run, active, artifact, note, cwd, explicitCwd, gates);
}

/**
 * Async version of `completeStep`: awaits `runCompletionGatesAsync` for concurrent build gates.
 * @param {MissionRun} run
 * @param {string} artifact
 * @param {string} [note]
 * @param {string} [cwd]
 * @returns {Promise<MissionStep>}
 */
export async function completeStepAsync(run, artifact, note, cwd = process.cwd()) {
  const explicitCwd = arguments.length >= 4;
  const active = run.steps.find((s) => s.status === "active");
  if (!active) {
    throw new Error("No active step to complete");
  }

  const gates = await runCompletionGatesAsync(active, artifact, cwd, run);
  return finalizeMissionStep(run, active, artifact, note, cwd, explicitCwd, gates);
}

/**
 * Mark the current active step as failed/partial.
 * @param {MissionRun} run
 * @param {"partial"|"failed"} status
 * @param {string} reason
 * @returns {MissionStep}
 */
export function failStep(run, status, reason, cwd) {
  const explicitCwd = arguments.length >= 4;
  if (status !== "partial" && status !== "failed") {
    throw new Error(`Invalid fail status: "${status}". Use "partial" or "failed"`);
  }

  const active = run.steps.find((s) => s.status === "active");
  if (!active) {
    throw new Error("No active step to fail");
  }

  active.status = status;
  active.note = reason;
  active.completedAt = new Date().toISOString();

  // Block all downstream pending steps (S2-F2)
  let foundActive = false;
  for (const step of run.steps) {
    if (step === active) { foundActive = true; continue; }
    if (foundActive && step.status === "pending") {
      step.status = "blocked";
      step.note = `Blocked: upstream ${active.role} ${status}`;
    }
  }

  // Mission status follows the worst step
  run.status = status;
  run.completedAt = new Date().toISOString();

  if (explicitCwd) recordMissionOutcome(run, cwd);
  return active;
}

function recordMissionOutcome(run, cwd) {
  if (!cwd) return false;
  const mission = run && run.missionKey ? getMission(run.missionKey) : null;
  const view = mission && mission.pack ? { ...run, packKey: mission.pack } : run;
  return recordRunOutcome(view, cwd);
}

/**
 * Record an escalation during a run.
 * @param {MissionRun} run
 * @param {string} from - Role escalating
 * @param {string} to - Role receiving
 * @param {string} trigger - What triggered it
 * @param {string} action - What needs to happen
 * @returns {{from: string, to: string, trigger: string, action: string, timestamp: string, reopened: boolean, warning: string|null}}
 */
export function recordEscalation(run, from, to, trigger, action) {
  const escalation = {
    from,
    to,
    trigger,
    action,
    timestamp: new Date().toISOString(),
    reopened: false,
    warning: null,
  };
  run.escalations.push(escalation);

  // S5-F1: Find the LAST matching step for the target role, not the first.
  // Security-hardening has Security Reviewer twice — escalation should target
  // the latest occurrence (re-audit), not the initial audit.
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

    // A completed run with a re-opened step is no longer complete —
    // reset run status so the pending step is actionable again.
    if (run.status === "completed") {
      run.status = "running";
      run.completedAt = null;
    }
  } else {
    // S4-F2: Target role not found in chain (or no completed step to re-open).
    // Warn the operator instead of silently doing nothing.
    const inChain = run.steps.some((s) => s.role === to);
    if (!inChain) {
      escalation.warning = `Role "${to}" is not in this mission's step chain. Escalation recorded but no step re-opened.`;
    } else {
      escalation.warning = `Role "${to}" has no completed step to re-open. Escalation recorded.`;
    }
  }

  return escalation;
}

// ── Run introspection ───────────────────────────────────────────────────────

/**
 * Get the current position in a run.
 * @param {MissionRun} run
 * @returns {{currentStep: MissionStep|null, completedCount: number, totalSteps: number, progress: string}}
 */
export function getRunPosition(run) {
  const active = run.steps.find((s) => s.status === "active");
  const completedCount = run.steps.filter((s) => s.status === "completed").length;
  const totalSteps = run.steps.length;

  return {
    currentStep: active || null,
    completedCount,
    totalSteps,
    progress: `${completedCount}/${totalSteps}`,
  };
}

/**
 * Get the artifact chain produced so far.
 * @param {MissionRun} run
 * @returns {Array<{role: string, type: string, artifact: string}>}
 */
export function getArtifactChain(run) {
  return run.steps
    .filter((s) => s.status === "completed" && s.artifact)
    .map((s) => ({
      role: s.role,
      type: s.produces,
      artifact: s.artifact,
    }));
}

// ── Completion report ───────────────────────────────────────────────────────

/**
 * Generate a completion report for a finished (or partially finished) run.
 * This is the "honest partial" — it tells you exactly what happened,
 * not what you hoped would happen.
 *
 * @param {MissionRun} run
 * @returns {object} Completion report
 */
export function generateCompletionReport(run) {
  const mission = getMission(run.missionKey);
  const position = getRunPosition(run);
  const artifactChain = getArtifactChain(run);

  const stepSummaries = run.steps.map((s) => ({
    role: s.role,
    produces: s.produces,
    status: s.status,
    hasArtifact: !!s.artifact,
    note: s.note,
    knowledge: s.knowledge || null, // Phase 5: per-step knowledge posture
  }));

  const isComplete = run.status === "completed";
  const isPartial = run.status === "partial";
  const isFailed = run.status === "failed";

  const report = {
    missionKey: run.missionKey,
    missionName: mission.name,
    taskDescription: run.taskDescription,
    outcome: run.status,
    progress: position.progress,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    durationMs: run.completedAt
      ? new Date(run.completedAt) - new Date(run.startedAt)
      : null,
    steps: stepSummaries,
    artifactsProduced: artifactChain.length,
    artifactChain,
    escalationCount: run.escalations.length,
    escalations: run.escalations,
    knowledge: run.knowledge ? {
      status: run.knowledge.status,
      selected_count: run.knowledge.retrieval_bundle?.selected?.length ?? 0,
      trust_posture: run.knowledge.retrieval_bundle?.provenance?.trust_posture ?? "unknown",
      freshness_posture: run.knowledge.retrieval_bundle?.provenance?.freshness_posture ?? "unknown",
      warning_codes: (run.knowledge.retrieval_bundle?.warnings ?? []).map((w) => w.code),
    } : null,
    honestPartial: isPartial || isFailed ? mission.honestPartial : null,
    verdict: isComplete
      ? "Mission completed — all artifacts produced, all steps passed."
      : isPartial
        ? `Mission partially completed (${position.progress}). ${mission.honestPartial}`
        : isFailed
          ? `Mission failed at step ${position.completedCount + 1}/${position.totalSteps} (${run.steps.find((s) => s.status === "failed")?.role || "unknown"}).`
          : `Mission still running (${position.progress}).`,
  };

  // Attach to run
  run.completionReport = report;

  return report;
}

/**
 * Format a completion report as human-readable text.
 * @param {object} report
 * @returns {string}
 */
export function formatCompletionReport(report) {
  const lines = [];

  lines.push(`# Mission Report: ${report.missionName}`);
  lines.push("");
  lines.push(`**Task:** ${report.taskDescription}`);
  lines.push(`**Outcome:** ${report.outcome.toUpperCase()}`);
  lines.push(`**Progress:** ${report.progress}`);

  if (report.durationMs) {
    const seconds = Math.round(report.durationMs / 1000);
    lines.push(`**Duration:** ${seconds}s`);
  }

  lines.push("");
  lines.push("## Steps");
  for (const step of report.steps) {
    const icon = step.status === "completed" ? "[x]" :
                 step.status === "active" ? "[>]" :
                 step.status === "partial" ? "[~]" :
                 step.status === "failed" ? "[!]" :
                 step.status === "blocked" ? "[-]" : "[ ]";
    const artifact = step.hasArtifact ? ` → ${step.produces}` : "";
    const note = step.note ? ` (${step.note})` : "";
    const kStatus = step.knowledge ? ` [knowledge: ${step.knowledge.status}]` : "";
    lines.push(`  ${icon} ${step.role}${artifact}${kStatus}${note}`);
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

  if (report.escalationCount > 0) {
    lines.push("");
    lines.push("## Escalations");
    for (const esc of report.escalations) {
      lines.push(`  - ${esc.from} → ${esc.to}: ${esc.trigger} → ${esc.action}`);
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
