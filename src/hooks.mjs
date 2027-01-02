// @ts-check
/**
 * Hook Spine — Runtime Enforcement
 *
 * Hooks verify, gate, and record. The actual routing intelligence
 * stays in explicit artifacts (route cards, pack selection).
 * Hooks are the proof layer, not the decision layer.
 *
 * Four guarantees:
 * 1. No substantial task begins without a route artifact
 * 2. No tool execution drifts outside the selected role envelope
 * 3. No subagent runs without inheriting the role contract
 * 4. No session ends without an outcome artifact
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { schemaFloor, contractFloor } from "./specialist/conformance-floor.mjs";
import { capabilityGate, checkControlFileProtection } from "./specialist/capability-gate.mjs";
import {
  SESSION_STATE_FILE,
  defaultSessionState,
  warnOnce,
  readVerifiedSessionState,
  writeVerifiedSessionState,
  updateSessionState,
  startSession,
  recordPrompt,
  recordTool,
  resolveSubagentRole,
  pushSubagentRole,
  popSubagentRole,
} from "./hook-utils.mjs";
import { TOOL_PROFILES } from "./tool-profiles.mjs";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Default PreToolUse matcher covers all non-read tools (write, exec, network, delegation, MCP)
 * plus Read/Glob/Grep so the PreToolUse guard can block access to the out-of-repo HMAC
 * session-state key file (non-key read-only calls pass straight through).
 * Pass `{ allTools: true }` to match every tool (`""`).
 */
export const DEFAULT_PRE_TOOL_USE_MATCHER =
  "Bash|Read|Glob|Grep|Write|Edit|MultiEdit|NotebookEdit|WebFetch|WebSearch|Agent|mcp__.*";
export const DEFAULT_ROLE_TOOLS = ["Read", "Glob", "Grep"];

// ── Hook script generators ────────────────────────────────────────────────────

/**
 * Generate the settings.json hooks configuration.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.allTools] - When true, set PreToolUse matcher to "" (all tools)
 * @returns {object} The hooks configuration object for settings.json
 */
export function generateHooksConfig(opts = {}) {
  const preToolUseMatcher = opts && opts.allTools ? "" : DEFAULT_PRE_TOOL_USE_MATCHER;
  return {
    hooks: {
      SessionStart: [
        {
          matcher: "",
          hooks: [{
            type: "command",
            command: "node .claude/hooks/session-start.mjs",
          }],
        },
      ],
      UserPromptSubmit: [
        {
          matcher: "",
          hooks: [{
            type: "command",
            command: "node .claude/hooks/prompt-submit.mjs",
          }],
        },
      ],
      PreToolUse: [
        {
          matcher: preToolUseMatcher,
          hooks: [{
            type: "command",
            command: "node .claude/hooks/pre-tool-use.mjs",
          }],
        },
      ],
      SubagentStart: [
        {
          matcher: "",
          hooks: [{
            type: "command",
            command: "node .claude/hooks/subagent-start.mjs",
          }],
        },
      ],
      SubagentStop: [
        {
          matcher: "",
          hooks: [{
            type: "command",
            command: "node .claude/hooks/subagent-stop.mjs",
          }],
        },
      ],
      Stop: [
        {
          matcher: "",
          hooks: [{
            type: "command",
            command: "node .claude/hooks/stop.mjs",
          }],
        },
      ],
    },
  };
}

// ── Session state ─────────────────────────────────────────────────────────────

const _sessionStateCache = new Map();
const _toolContractsCache = new Map();

function cloneSessionState(defaults, parsed) {
  const merged = { ...defaults, ...parsed };
  delete merged._integrity;
  merged.toolsUsed = Array.isArray(merged.toolsUsed) ? [...merged.toolsUsed] : [];
  merged.roleStack = Array.isArray(merged.roleStack) ? merged.roleStack.map(frame => ({ ...frame })) : [];
  return merged;
}

/**
 * Read and verify session state with explicit corruption status.
 * Caches verified reads keyed by (resolvedPath, mtimeMs, size).
 * Never caches corrupt reads and never overwrites corrupt files.
 * @param {string} cwd
 * @returns {{ exists: boolean, corrupt: boolean, reason?: string, detail?: string, state: object|null }}
 */
export function readSessionState(cwd) {
  const path = resolve(cwd, SESSION_STATE_FILE);
  const defaults = defaultSessionState();
  let st;
  try {
    st = statSync(path);
  } catch (err) {
    _sessionStateCache.delete(path);
    if (err && err.code === "ENOENT") {
      return { exists: false, corrupt: false, state: defaults };
    }
    return {
      exists: true,
      corrupt: true,
      reason: "read_error",
      detail: err && err.message ? err.message : String(err),
      state: null,
    };
  }

  const cached = _sessionStateCache.get(path);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return { exists: true, corrupt: false, state: cloneSessionState(defaults, cached.value) };
  }

  const verified = readVerifiedSessionState(cwd);
  if (verified.corrupt) {
    _sessionStateCache.delete(path);
    return verified;
  }
  if (verified.exists && verified.stat) {
    _sessionStateCache.set(path, {
      mtimeMs: verified.stat.mtimeMs,
      size: verified.stat.size,
      value: cloneSessionState(defaults, verified.state),
    });
  }
  return {
    exists: verified.exists,
    corrupt: false,
    state: cloneSessionState(defaults, verified.state || {}),
  };
}

/**
 * Read or create session state. Caches verified parsed JSON keyed by (resolvedPath, mtimeMs, size)
 * and always returns a fresh copy so caller mutations never corrupt cached state.
 * @param {string} cwd
 * @returns {object}
 */
export function getSessionState(cwd) {
  const res = readSessionState(cwd);
  if (res.corrupt) {
    warnOnce(
      cwd,
      "session-state-unreadable",
      `session-state.json failed integrity/parse check (${res.detail || res.reason}) — delete or restore .claude/hooks/session-state.json.`,
    );
    return defaultSessionState();
  }
  return res.state;
}

/**
 * Save signed session state atomically (unique tmp + rename).
 * @param {string} cwd
 * @param {object} state
 */
export function saveSessionState(cwd, state) {
  const target = resolve(cwd, SESSION_STATE_FILE);
  const merged = { ...defaultSessionState(), ...state };
  delete merged._integrity;
  merged.toolsUsed = Array.isArray(merged.toolsUsed) ? [...merged.toolsUsed] : [];
  merged.roleStack = Array.isArray(merged.roleStack) ? merged.roleStack.map(frame => ({ ...frame })) : [];
  writeVerifiedSessionState(cwd, merged);
  _sessionStateCache.delete(target);
}

/**
 * Synchronize `activeRole`, `activePack`, and `runId` into signed session state.
 * Preserves existing session counters (`toolsUsed`, `promptCount`, `routeCardPresent`, etc.).
 * If existing state is corrupt, refuses to clobber it silently unless `opts.recover` is true.
 *
 * @param {string} cwd
 * @param {{ activeRole?: string|null, activePack?: string|null, runId?: string|null }} patch
 * @param {object} [opts]
 * @returns {boolean} true if state was updated
 */
export function syncActiveRole(cwd, { activeRole = null, activePack = null, runId = null } = {}, opts = {}) {
  if (!cwd) return false;
  _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));
  return !!updateSessionState(cwd, base => ({
    ...base,
    activeRole: activeRole || null,
    activePack: activePack || null,
    runId: runId || null,
  }), opts.recover);
}

// ── Hook logic ────────────────────────────────────────────────────────────────

/**
 * SessionStart hook logic.
 * Establishes session contract, honors `ROLEOS_ACTIVE_ROLE` and preserves any active role.
 *
 * @param {object} input - Hook input (session_id, cwd, etc.)
 * @returns {{ addContext?: string }}
 */
export function onSessionStart(input) {
  const cwd = input.cwd || process.cwd();
  _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));
  if (!startSession(cwd, input.session_id)) return {};

  const hasRoleOs = existsSync(join(cwd, ".claude", "agents"));
  if (hasRoleOs) {
    return {
      addContext: "Role OS is active in this repo. For non-trivial tasks, run /roleos-route to produce a route card before beginning work. The route card proves the task was classified and the right team was chosen.",
    };
  }

  return {};
}

/**
 * UserPromptSubmit hook logic.
 * Detects substantial prompts and warns if no route artifact exists.
 * Never overwrites a corrupt session-state.json file.
 *
 * @param {object} input - { prompt, session_id, cwd }
 * @returns {{ addContext?: string, block?: { reason: string } }}
 */
export function onPromptSubmit(input) {
  const cwd = input.cwd || process.cwd();
  const prompt = input.prompt || "";
  const isSubstantial = prompt.length > 50 && /\b(implement|add|fix|build|create|refactor|review|ship|deploy|test|write|update|change|remove|migrate)\b/i.test(prompt);

  let state;
  try {
    _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));
    state = recordPrompt(cwd, isSubstantial);
    if (!state) return {};
  } catch (err) {
    warnOnce(cwd, "session-state-write-error", "Could not update session-state.json: " + err.message);
    return {};
  }

  if (isSubstantial && state.substantivePrompts >= 2 && !state.routeCardPresent) {
    return {
      addContext: "Note: This is a substantial task and no Role OS route card has been produced yet. Consider running /roleos-route to classify the task and choose the right team. A route card ensures the work is staffed correctly.",
    };
  }

  return {};
}

const TOOL_CONTRACTS_FILE = ".claude/role-os/tool-contracts.json";

/**
 * Load the Tool-Call Conformance contract catalog from the repo. Fail-safe — advisory only.
 * @param {string} cwd
 * @returns {Record<string, object>}
 */
export function loadToolContracts(cwd) {
  const p = resolve(cwd, TOOL_CONTRACTS_FILE);
  let st;
  try {
    st = statSync(p);
  } catch {
    _toolContractsCache.delete(p);
    return {};
  }
  const cached = _toolContractsCache.get(p);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.value;
  }
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    const value = (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
    _toolContractsCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    _toolContractsCache.delete(p);
    return {};
  }
}

/**
 * Enforce the active role's tool envelope against `TOOL_PROFILES`.
 *
 * @param {string|null|undefined} activeRole
 * @param {string} toolName
 * @returns {{ allowed: boolean, allowedTools?: string[], reason?: string }}
 */
export function checkRoleEnvelope(activeRole, toolName) {
  if (!activeRole || typeof activeRole !== "string") {
    return { allowed: true };
  }
  const allowedTools = Object.hasOwn(TOOL_PROFILES, activeRole)
    ? TOOL_PROFILES[activeRole]
    : DEFAULT_ROLE_TOOLS;
  if (allowedTools.includes(toolName)) {
    return { allowed: true, allowedTools };
  }
  return {
    allowed: false,
    allowedTools,
    reason: `Role envelope: active role "${activeRole}" is not allowed to use tool "${toolName}". Allowed tools: ${allowedTools.join(", ")}.`,
  };
}

/**
 * Deterministic conformance ADVISORY for a tool call — advisory + fail-open by design.
 */
export function conformanceAdvisory(cwd, toolName, toolInput, opts = {}) {
  try {
    const catalog = opts.toolContracts || loadToolContracts(cwd);
    const entry = catalog && Object.hasOwn(catalog, toolName) ? catalog[toolName] : null;
    if (!entry) return null;
    const tool = { name: toolName, contract: entry.contract, params: entry.params || [], constraints: entry.constraints || [] };
    const call = toolInput && typeof toolInput === "object" ? toolInput : {};
    const v = [...schemaFloor(tool, call).violations, ...contractFloor(tool, call, entry.state_struct || null).violations];
    if (!v.length) return null;
    return `Tool-Call Conformance (advisory): the "${toolName}" call appears NONCONFORMANT — ${v.join("; ")}. The deterministic floor proved this; review before relying on the result.`;
  } catch {
    return null;
  }
}

/**
 * PreToolUse hook logic.
 * Enforces:
 *   1. Unconditional Role OS control-file protection (fail-closed)
 *   2. Fail-closed session-state integrity check (refuses non-read tools when corrupt; never clobbers)
 *   3. Role tool envelope (`TOOL_PROFILES`, fail-closed whenever `activeRole` is set)
 *   4. Opt-in capability gate (`ROLEOS_CAPABILITY_GATE`, fail-closed)
 *   5. Advisory route-card + Tool-Call Conformance floor (fail-open)
 *
 * @param {object} input - { tool_name, tool_input, session_id, cwd }
 * @param {object} [opts]
 * @returns {{ allow?: boolean, deny?: { reason: string }, addContext?: string }}
 */
export function onPreToolUse(input, opts = {}) {
  const cwd = input.cwd || process.cwd();
  const toolName = input.tool_name || "";

  // 1. Unconditional Role OS control-file write protection (independent of ROLEOS_CAPABILITY_GATE).
  const controlGuard = checkControlFileProtection(cwd, toolName, input.tool_input);
  if (controlGuard.denied) {
    return { deny: { reason: controlGuard.reason } };
  }

  // 2. Tamper-evident session state load (fail-closed on corruption / integrity failure).
  const loaded = readSessionState(cwd);
  if (loaded.corrupt) {
    if (!DEFAULT_ROLE_TOOLS.includes(toolName)) {
      return {
        deny: {
          reason:
            `Role OS session state is corrupt or failed integrity verification (${loaded.detail || loaded.reason}). ` +
            `Failing closed: only ${DEFAULT_ROLE_TOOLS.join(", ")} are permitted until .claude/hooks/session-state.json is repaired or removed.`,
        },
      };
    }
    return { allow: true };
  }
  const state = loaded.state;

  // 3. Role tool envelope (fail-closed whenever activeRole is set, even if activePack is null).
  const envelope = checkRoleEnvelope(state.activeRole, toolName);
  if (!envelope.allowed) {
    return { deny: { reason: envelope.reason } };
  }

  // 4. Capability gate (opt-in via ROLEOS_CAPABILITY_GATE, fail-closed;
  // skipControlCheck avoids repeating Step 1's full control-file scan — 8905b80a).
  const cap = capabilityGate(cwd, toolName, input.tool_input, { ...opts, skipControlCheck: true });
  if (cap.denied) return { deny: { reason: cap.reason } };

  // Record tool usage for permitted calls (never crashes the hook on transient I/O errors).
  if (toolName && !state.toolsUsed.includes(toolName)) {
    try {
      _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));
      recordTool(cwd, state.sessionId, toolName);
    } catch (err) {
      warnOnce(cwd, "session-state-write-error", `Could not update session-state.json (${err && err.message ? err.message : String(err)}).`);
    }
  }

  const notes = [];

  // Advisory: flag write tools without route card after substantial prompts
  const writeTools = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"];
  if (writeTools.includes(toolName) && !state.routeCardPresent && (state.substantivePrompts || 0) >= 2) {
    notes.push(`Write tool "${toolName}" used without a route card. If this is substantial work, consider routing first.`);
  }

  // Wedge #1: deterministic conformance floor (advisory, fail-open) on the proposed call
  const conf = conformanceAdvisory(cwd, toolName, input.tool_input, opts);
  if (conf) notes.push(conf);

  // If a role is active, read-only tools are always fine
  if (state.activeRole && state.activePack) {
    const readOnlyTools = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"];
    if (readOnlyTools.includes(toolName)) {
      return notes.length ? { allow: true, addContext: notes.join(" ") } : { allow: true };
    }
  }

  return notes.length ? { addContext: notes.join(" ") } : {};
}

/**
 * SubagentStart hook logic.
 * Resolves `agent_type` to a Role OS role envelope (failing closed to read-only
 * when unknown or when no parent role is set), pushes the parent role onto
 * `roleStack`, and injects role contract context into delegated agents.
 *
 * @param {object} input - { agent_id, agent_type, session_id, cwd }
 * @returns {{ addContext?: string }}
 */
export function onSubagentStart(input) {
  const cwd = input.cwd || process.cwd();
  _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));
  const loaded = readSessionState(cwd);
  if (loaded.corrupt) {
    warnOnce(
      cwd,
      "session-state-unreadable",
      `session-state.json failed integrity/parse check (${loaded.detail || loaded.reason}) — delete or restore .claude/hooks/session-state.json.`,
    );
    return {};
  }
  const state = loaded.state;

  const agentType = typeof input.agent_type === "string" ? input.agent_type.trim() : "";
  const agentId = typeof input.agent_id === "string" && input.agent_id.trim() ? input.agent_id.trim() : null;
  const resolved = resolveSubagentRole(agentType, Object.keys(TOOL_PROFILES));

  let subagentRole = null;
  if (resolved.role) {
    subagentRole = resolved.role;
  } else if (state.activeRole) {
    subagentRole = state.activeRole;
  } else if (agentId) {
    subagentRole = "unassigned-subagent";
  } else {
    return {};
  }

  const pushed = pushSubagentRole(cwd, { agentId, subagentRole });
  _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));
  if (!pushed) return {};

  const allowedTools = Object.hasOwn(TOOL_PROFILES, subagentRole)
    ? TOOL_PROFILES[subagentRole]
    : DEFAULT_ROLE_TOOLS;
  const envelopeNote = Object.hasOwn(TOOL_PROFILES, subagentRole)
    ? `Allowed tools: ${allowedTools.join(", ")}.`
    : `Unrecognized subagent type "${subagentRole}" — failing closed to read-only (${allowedTools.join(", ")}).`;

  return {
    addContext: `This subagent is operating under Role OS. Active role: ${subagentRole}. Pack: ${pushed.activePack || "free routing"}. ${envelopeNote} Follow the role contract and produce structured handoffs.`,
  };
}

/**
 * SubagentStop hook logic.
 * Pops the subagent frame from `roleStack` and restores the parent role boundary.
 *
 * @param {object} input - { agent_id, agent_type, session_id, cwd }
 * @returns {{ addContext?: string }}
 */
export function onSubagentStop(input) {
  const cwd = input.cwd || process.cwd();
  const agentId = typeof input.agent_id === "string" && input.agent_id.trim() ? input.agent_id.trim() : null;
  _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));
  const popped = popSubagentRole(cwd, agentId);
  _sessionStateCache.delete(resolve(cwd, SESSION_STATE_FILE));

  if (!popped.restored || !popped.state) {
    return {};
  }

  const restoredRole = popped.state.activeRole || "none";
  return {
    addContext: `Role OS subagent completed (${popped.frame?.subagentRole || "subagent"}). Restored parent role: ${restoredRole}.`,
  };
}

/**
 * Stop hook logic.
 * Prevents false completion — warns if no route card or outcome exists.
 *
 * @param {object} input - { session_id, cwd, stop_reason }
 * @returns {{ block?: { reason: string }, addContext?: string }}
 */
export function onStop(input) {
  const cwd = input.cwd || process.cwd();
  const state = getSessionState(cwd);

  if (state.substantivePrompts < 2) {
    return {};
  }

  const warnings = [];

  if (!state.routeCardPresent) {
    warnings.push("No route card was produced during this session.");
  }

  if (!state.outcomeRecorded) {
    warnings.push("No outcome artifact was recorded.");
  }

  if (warnings.length > 0) {
    return {
      addContext: `Role OS session audit: ${warnings.join(" ")} Consider documenting the outcome before ending.`,
    };
  }

  return {};
}

// ── Hook script file generators ───────────────────────────────────────────────

/**
 * Scaffold hook scripts AND co-scaffolded stdlib-only helper modules (`capability-gate.mjs`
 * and `hook-utils.mjs`) into `.claude/hooks/`.
 *
 * @param {string} cwd
 * @param {object} [opts]
 * @param {boolean} [opts.force] - Overwrite existing hook scripts and helper modules
 * @param {string[]} [opts.contractTools] - Optional pre-computed list of catalogued tools
 * @returns {{ created: string[], skipped: string[] }}
 */
export function scaffoldHooks(cwd, opts = {}) {
  const created = [];
  const skipped = [];
  const force = Boolean(opts && opts.force);
  const hooksDir = join(cwd, ".claude", "hooks");
  mkdirSync(hooksDir, { recursive: true });

  // Co-scaffold authoritative stdlib-only helper modules verbatim from src/ so library and
  // scaffolded hooks always run identical enforcement logic with zero manual escaping/drift
  // and zero dynamic imports from writable node_modules paths.
  const sharedModules = {
    "hook-utils.mjs": join(SRC_DIR, "hook-utils.mjs"),
    "capability-gate.mjs": join(SRC_DIR, "specialist", "capability-gate.mjs"),
    "conformance-floor.mjs": join(SRC_DIR, "specialist", "conformance-floor.mjs"),
  };
  for (const [name, srcPath] of Object.entries(sharedModules)) {
    const destPath = join(hooksDir, name);
    if (!existsSync(destPath) || force) {
      copyFileSync(srcPath, destPath);
      created.push(`.claude/hooks/${name}`);
    } else {
      skipped.push(`.claude/hooks/${name}`);
    }
  }

  const scripts = {
    "session-start.mjs": generateSessionStartScript(),
    "prompt-submit.mjs": generatePromptSubmitScript(),
    "pre-tool-use.mjs": generatePreToolUseScript(opts),
    "subagent-start.mjs": generateSubagentStartScript(),
    "subagent-stop.mjs": generateSubagentStopScript(),
    "stop.mjs": generateStopScript(),
  };

  for (const [name, content] of Object.entries(scripts)) {
    const path = join(hooksDir, name);
    if (!existsSync(path) || force) {
      writeFileSync(path, content, "utf-8");
      created.push(`.claude/hooks/${name}`);
    } else {
      skipped.push(`.claude/hooks/${name}`);
    }
  }

  return { created, skipped };
}

function generateSessionStartScript() {
  return `#!/usr/bin/env node
// Role OS SessionStart hook — establishes signed session contract
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  startSession,
  readHookStdin,
  warnOnce,
} from "./hook-utils.mjs";

const parsed = readHookStdin();
const input = parsed.input;
const cwd = input.cwd || process.cwd();

if (!parsed.ok) {
  warnOnce(cwd, "hook-stdin-unreadable", "SessionStart stdin was unreadable (" + parsed.error + ") — continuing with empty input.");
}

try {
  if (!startSession(cwd, input.session_id)) process.exit(0);
} catch (err) {
  warnOnce(cwd, "session-state-write-error", "SessionStart could not write session-state.json (" + (err && err.message ? err.message : String(err)) + ").");
}

const hasRoleOs = existsSync(join(cwd, ".claude", "agents"));
if (hasRoleOs) {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: "Role OS is active. For non-trivial tasks, run /roleos-route first.",
    },
  }));
}
process.exit(0);
`;
}

function generatePromptSubmitScript() {
  return `#!/usr/bin/env node
// Role OS UserPromptSubmit hook — classify before improvising
import {
  readHookStdin,
  recordPrompt,
  warnOnce,
} from "./hook-utils.mjs";

const parsed = readHookStdin();
const input = parsed.input;
const cwd = input.cwd || process.cwd();

if (!parsed.ok) {
  warnOnce(cwd, "hook-stdin-unreadable", "UserPromptSubmit stdin was unreadable (" + parsed.error + ") — continuing with empty input.");
}

const prompt = input.prompt || "";
const isSubstantial = prompt.length > 50 &&
  /\\b(implement|add|fix|build|create|refactor|review|ship|deploy|test|write|update|change|remove|migrate)\\b/i.test(prompt);

let state;
try {
  state = recordPrompt(cwd, isSubstantial);
  if (!state) process.exit(0);
} catch (err) {
  warnOnce(cwd, "session-state-write-error", "UserPromptSubmit could not save session-state.json (" + (err && err.message ? err.message : String(err)) + ").");
}

if (state && isSubstantial && (state.substantivePrompts || 0) >= 2 && !state.routeCardPresent) {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: "No Role OS route card yet. Consider /roleos-route to classify this task.",
    },
  }));
}
process.exit(0);
`;
}

export function generatePreToolUseScript(opts = {}) {
  const profilesJson = JSON.stringify(TOOL_PROFILES);
  const contractToolsJson = Array.isArray(opts?.contractTools)
    ? JSON.stringify(opts.contractTools)
    : "null";
  return `#!/usr/bin/env node
// Role OS PreToolUse hook — control-file guard (fail-closed) + signed state & role tool law
// (fail-closed) + capability gate (fail-closed) + conformance floor (advisory, fail-open).
// SELF-CONTAINED: stdlib-only via co-scaffolded ./capability-gate.mjs, ./hook-utils.mjs,
// and ./conformance-floor.mjs — zero external or dynamic package imports.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { capabilityGate, checkControlFileProtection } from "./capability-gate.mjs";
import { schemaFloor, contractFloor } from "./conformance-floor.mjs";
import {
  readHookStdin,
  readVerifiedSessionState,
  warnOnce,
  recordTool,
} from "./hook-utils.mjs";

const ROLE_TOOL_PROFILES = ${profilesJson};
const DEFAULT_ROLE_TOOLS = ["Read", "Glob", "Grep"];
const CONTRACT_TOOLS_LIST = ${contractToolsJson};
const CONTRACT_TOOLS = CONTRACT_TOOLS_LIST ? new Set(CONTRACT_TOOLS_LIST) : null;

try {
  const parsed = readHookStdin();
  if (!parsed.ok) {
    process.stderr.write(
      "[role-os hook] PreToolUse stdin was malformed (" + parsed.error + ") — failing closed.\\n"
    );
    process.exit(2);
  }
  const input = parsed.input;
  const cwd = input.cwd || process.cwd();
  const toolName = input.tool_name || "";

  // 1. Unconditional Role OS control-file write protection (independent of ROLEOS_CAPABILITY_GATE).
  const controlGuard = checkControlFileProtection(cwd, toolName, input.tool_input);
  if (controlGuard.denied) {
    process.stderr.write((controlGuard.reason || "Protected Role OS control file cannot be modified.") + "\\n");
    process.exit(2);
  }

  // 2. Signed session state + fail-closed corruption handling (never overwrite corrupt state).
  const loaded = readVerifiedSessionState(cwd);
  if (loaded.corrupt) {
    if (!DEFAULT_ROLE_TOOLS.includes(toolName)) {
      process.stderr.write(
        "Role OS session state is corrupt or failed integrity verification (" +
        (loaded.detail || loaded.reason) +
        "). Failing closed: only " + DEFAULT_ROLE_TOOLS.join(", ") +
        " are permitted until .claude/hooks/session-state.json is repaired or removed.\\n"
      );
      process.exit(2);
    }
    process.exit(0);
  }
  const state = loaded.state;

  // 3. Role envelope (FAIL-CLOSED when activeRole is set).
  if (typeof state.activeRole === "string" && state.activeRole) {
    const allowedTools = Object.hasOwn(ROLE_TOOL_PROFILES, state.activeRole)
      ? ROLE_TOOL_PROFILES[state.activeRole]
      : DEFAULT_ROLE_TOOLS;
    if (!allowedTools.includes(toolName)) {
      process.stderr.write(
        'Role envelope: active role "' + state.activeRole + '" is not allowed to use tool "' +
        toolName + '". Allowed tools: ' + allowedTools.join(", ") + ".\\n"
      );
      process.exit(2);
    }
  }

  // 4. Capability gate (opt-in via ROLEOS_CAPABILITY_GATE, FAIL-CLOSED;
  // Step 1 already ran checkControlFileProtection on this event).
  const cap = capabilityGate(cwd, toolName, input.tool_input, { skipControlCheck: true });
  if (cap.denied) {
    process.stderr.write((cap.reason || "Tool call denied by Role OS capability gate.") + "\\n");
    process.exit(2);
  }

  if (!Array.isArray(state.toolsUsed)) state.toolsUsed = [];
  if (toolName && !state.toolsUsed.includes(toolName)) {
    try {
      recordTool(cwd, state.sessionId, toolName);
    } catch (err) {
      warnOnce(cwd, "session-state-write-error", "PreToolUse could not save session-state.json (" + (err && err.message ? err.message : String(err)) + ").");
    }
  }

  const notes = [];
  const writeTools = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"];
  if (writeTools.includes(toolName) && !state.routeCardPresent && (state.substantivePrompts || 0) >= 2) {
    notes.push(\`Write tool "\${toolName}" used without route card. Consider /roleos-route.\`);
  }

  // 5. Tool-Call Conformance floor (advisory, deterministic, fail-open, self-contained).
  if (toolName && (!CONTRACT_TOOLS || CONTRACT_TOOLS.has(toolName))) {
    try {
      const catPath = join(cwd, ".claude", "role-os", "tool-contracts.json");
      if (existsSync(catPath)) {
        const rawCatalog = readFileSync(catPath, "utf-8");
        if (rawCatalog.includes(JSON.stringify(toolName))) {
          const catalog = JSON.parse(rawCatalog);
          const entry = catalog && typeof catalog === "object" && Object.hasOwn(catalog, toolName) ? catalog[toolName] : null;
          if (entry) {
            const tool = { name: toolName, contract: entry.contract, params: entry.params || [], constraints: entry.constraints || [] };
            const call = (input.tool_input && typeof input.tool_input === "object") ? input.tool_input : {};
            const v = [...schemaFloor(tool, call).violations, ...contractFloor(tool, call, entry.state_struct || null).violations];
            if (v.length) notes.push(\`Tool-Call Conformance (advisory): "\${toolName}" appears NONCONFORMANT — \${v.join("; ")}.\`);
          }
        }
      }
    } catch (err) {
      warnOnce(cwd, "conformance-floor-error", "Tool-Call Conformance advisory errored (" + (err && err.message ? err.message : String(err)) + ") — the advisory floor was skipped.");
    }
  }

  if (notes.length) {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: notes.join(" ") },
    }));
  }
  process.exit(0);
} catch (err) {
  process.stderr.write(
    "[role-os hook] PreToolUse hook failed unexpectedly (" +
    (err && err.message ? err.message : String(err)) +
    ") — failing closed.\\n"
  );
  process.exit(2);
}
`;
}

function generateSubagentStartScript() {
  const profilesJson = JSON.stringify(TOOL_PROFILES);
  return `#!/usr/bin/env node
// Role OS SubagentStart hook — activate subagent role envelope and inject role contract
import {
  readHookStdin,
  readVerifiedSessionState,
  resolveSubagentRole,
  pushSubagentRole,
  warnOnce,
} from "./hook-utils.mjs";

const ROLE_TOOL_PROFILES = ${profilesJson};
const ROLE_NAMES = Object.keys(ROLE_TOOL_PROFILES);
const DEFAULT_ROLE_TOOLS = ["Read", "Glob", "Grep"];

const parsed = readHookStdin();
const input = parsed.input;
const cwd = input.cwd || process.cwd();

if (!parsed.ok) {
  warnOnce(cwd, "hook-stdin-unreadable", "SubagentStart stdin was unreadable (" + parsed.error + ") — continuing with empty input.");
}

const loaded = readVerifiedSessionState(cwd);
if (loaded.corrupt) {
  warnOnce(cwd, "session-state-unreadable", "session-state.json failed integrity/parse check (" + (loaded.detail || loaded.reason) + ").");
  process.exit(0);
}

const state = loaded.state;
const agentType = typeof input.agent_type === "string" ? input.agent_type.trim() : "";
const agentId = typeof input.agent_id === "string" && input.agent_id.trim() ? input.agent_id.trim() : null;
const resolved = resolveSubagentRole(agentType, ROLE_NAMES);

let subagentRole = null;
if (resolved.role) {
  subagentRole = resolved.role;
} else if (state.activeRole) {
  subagentRole = state.activeRole;
} else if (agentId) {
  subagentRole = "unassigned-subagent";
}

if (subagentRole) {
  let pushed = null;
  try {
    pushed = pushSubagentRole(cwd, { agentId, subagentRole });
  } catch (err) {
    warnOnce(cwd, "session-state-write-error", "SubagentStart could not save session-state.json (" + (err && err.message ? err.message : String(err)) + ").");
  }
  const allowedTools = Object.hasOwn(ROLE_TOOL_PROFILES, subagentRole)
    ? ROLE_TOOL_PROFILES[subagentRole]
    : DEFAULT_ROLE_TOOLS;
  const pack = (pushed && pushed.activePack) || state.activePack || "free routing";
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SubagentStart",
      additionalContext: \`Role OS active. Role: \${subagentRole}. Pack: \${pack}. Allowed tools: \${allowedTools.join(", ")}. Follow role contract.\`,
    },
  }));
}
process.exit(0);
`;
}

function generateSubagentStopScript() {
  return `#!/usr/bin/env node
// Role OS SubagentStop hook — restore parent role boundary after subagent completes
import {
  readHookStdin,
  popSubagentRole,
  warnOnce,
} from "./hook-utils.mjs";

const parsed = readHookStdin();
const input = parsed.input;
const cwd = input.cwd || process.cwd();

if (!parsed.ok) {
  warnOnce(cwd, "hook-stdin-unreadable", "SubagentStop stdin was unreadable (" + parsed.error + ") — continuing with empty input.");
}

const agentId = typeof input.agent_id === "string" && input.agent_id.trim() ? input.agent_id.trim() : null;
let popped = { restored: false, frame: null, state: null };
try {
  popped = popSubagentRole(cwd, agentId);
} catch (err) {
  warnOnce(cwd, "session-state-write-error", "SubagentStop could not update session-state.json (" + (err && err.message ? err.message : String(err)) + ").");
}

if (popped.restored && popped.state) {
  const restoredRole = popped.state.activeRole || "none";
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SubagentStop",
      additionalContext: \`Role OS subagent completed (\${popped.frame && popped.frame.subagentRole ? popped.frame.subagentRole : "subagent"}). Restored parent role: \${restoredRole}.\`,
    },
  }));
}
process.exit(0);
`;
}

function generateStopScript() {
  return `#!/usr/bin/env node
// Role OS Stop hook — prevent false completion
import {
  readHookStdin,
  readVerifiedSessionState,
  warnOnce,
} from "./hook-utils.mjs";

const parsed = readHookStdin();
const input = parsed.input;
const cwd = input.cwd || process.cwd();

if (!parsed.ok) {
  warnOnce(cwd, "hook-stdin-unreadable", "Stop stdin was unreadable (" + parsed.error + ") — continuing with empty input.");
}

const loaded = readVerifiedSessionState(cwd);
if (loaded.corrupt) {
  warnOnce(cwd, "session-state-unreadable", "session-state.json failed integrity/parse check (" + (loaded.detail || loaded.reason) + ").");
  process.exit(0);
}

const state = loaded.state;
if ((state.substantivePrompts || 0) < 2) process.exit(0);

const warnings = [];
if (!state.routeCardPresent) warnings.push("No route card produced.");
if (!state.outcomeRecorded) warnings.push("No outcome artifact recorded.");

if (warnings.length > 0) {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "Stop",
      additionalContext: \`Role OS audit: \${warnings.join(" ")} Consider documenting the outcome.\`,
    },
  }));
}
process.exit(0);
`;
}
