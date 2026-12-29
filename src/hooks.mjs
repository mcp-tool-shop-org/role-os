/**
 * Hook Spine — v1.5.0 Runtime Enforcement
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
 *
 * Hook lifecycle events used:
 * - SessionStart: establish session contract
 * - UserPromptSubmit: classify before improvising
 * - PreToolUse: enforce role-specific tool law
 * - SubagentStart: inject role contract into delegation
 * - Stop: prevent false completion
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { schemaFloor, contractFloor } from "./specialist/conformance-consult.mjs";
import { capabilityGate } from "./specialist/capability-gate.mjs";
import { TOOL_PROFILES } from "./tool-profiles.mjs";

export const DEFAULT_PRE_TOOL_USE_MATCHER = "Bash|Write|Edit|NotebookEdit";
export const DEFAULT_ROLE_TOOLS = ["Read", "Glob", "Grep"];

// ── Hook script generators ────────────────────────────────────────────────────

/**
 * Generate the settings.json hooks configuration.
 * Each hook is a shell command that runs a Node script from .claude/hooks/.
 *
 * Defaults PreToolUse matcher to write tools ("Bash|Write|Edit|NotebookEdit") so read-only
 * tool calls avoid per-call Node process startup overhead. Pass `{ allTools: true }` to match
 * every tool (`""`).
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

const SESSION_STATE_FILE = ".claude/hooks/session-state.json";
const _sessionStateCache = new Map();
const _toolContractsCache = new Map();

function cloneSessionState(defaults, parsed) {
  const merged = { ...defaults, ...parsed };
  merged.toolsUsed = Array.isArray(merged.toolsUsed) ? [...merged.toolsUsed] : [];
  return merged;
}

/**
 * One-time stderr warning (marker-file throttled, same contract as the generated PreToolUse hook).
 * Degraded hook behavior must be visible, but must not spam every call.
 */
function warnOnce(cwd, key, message) {
  let line = "[role-os hook] " + message;
  try {
    const dir = join(cwd, ".claude", "hooks");
    mkdirSync(dir, { recursive: true });
    const marker = join(dir, "." + key + ".warned");
    if (existsSync(marker)) return;
    writeFileSync(marker, new Date().toISOString() + " " + message + "\n");
  } catch (err) {
    line += " (warn-marker write failed: " + err.message + ")";
  }
  process.stderr.write(line + "\n");
}

/**
 * Read or create session state. Caches parsed JSON keyed by (resolvedPath, mtimeMs, size)
 * and always returns a fresh copy so caller mutations never corrupt cached state.
 * @param {string} cwd
 * @returns {object}
 */
export function getSessionState(cwd) {
  const path = resolve(cwd, SESSION_STATE_FILE);
  const defaults = {
    sessionId: null,
    routeCardPresent: false,
    activeRole: null,
    activePack: null,
    toolsUsed: [],
    promptCount: 0,
    substantivePrompts: 0,
    outcomeRecorded: false,
    startedAt: null,
  };
  let st;
  try {
    st = statSync(path);
  } catch {
    _sessionStateCache.delete(path);
    return defaults;
  }
  const cached = _sessionStateCache.get(path);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cloneSessionState(defaults, cached.value);
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    // Merge over the default shape: a PARTIAL state file (e.g. created from {} by the generated
    // prompt-submit script when SessionStart never ran) must not crash the library hook functions
    // — the generated scripts guard field-by-field; the library tolerates the same files.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      _sessionStateCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value: parsed });
      return cloneSessionState(defaults, parsed);
    }
    _sessionStateCache.delete(path);
  } catch {
    _sessionStateCache.delete(path);
    warnOnce(
      cwd,
      "session-state-unreadable",
      "session-state.json was unreadable — continuing with defaults. Delete or restore .claude/hooks/session-state.json so route-card reminders reflect real session state.",
    );
  }
  return defaults;
}

/**
 * Save session state (tmp + rename). On rename failure the previous file is kept.
 * @param {string} cwd
 * @param {object} state
 */
export function saveSessionState(cwd, state) {
  const dir = join(cwd, ".claude", "hooks");
  mkdirSync(dir, { recursive: true });
  const target = resolve(cwd, SESSION_STATE_FILE);
  const tmp = target + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  try {
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* leftover tmp is harmless; previous file kept */ }
    throw err;
  }
  try {
    const st = statSync(target);
    _sessionStateCache.set(target, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      value: { ...state, toolsUsed: Array.isArray(state.toolsUsed) ? [...state.toolsUsed] : [] },
    });
  } catch {
    _sessionStateCache.delete(target);
  }
}

// ── Hook logic ────────────────────────────────────────────────────────────────

/**
 * SessionStart hook logic.
 * Establishes session contract, checks for existing route artifacts.
 *
 * @param {object} input - Hook input (session_id, cwd, etc.)
 * @returns {{ addContext?: string }}
 */
export function onSessionStart(input) {
  const cwd = input.cwd || process.cwd();
  const state = getSessionState(cwd);

  state.sessionId = input.session_id || `session-${Date.now()}`;
  state.startedAt = new Date().toISOString();
  state.routeCardPresent = false;
  state.promptCount = 0;
  state.substantivePrompts = 0;
  state.outcomeRecorded = false;

  saveSessionState(cwd, state);

  // Check if Role OS is initialized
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
 *
 * @param {object} input - { prompt, session_id, cwd }
 * @returns {{ addContext?: string, block?: { reason: string } }}
 */
export function onPromptSubmit(input) {
  const cwd = input.cwd || process.cwd();
  const state = getSessionState(cwd);
  const prompt = input.prompt || "";

  state.promptCount++;

  // Classify as substantial if > 50 chars and contains action words
  const isSubstantial = prompt.length > 50 && /\b(implement|add|fix|build|create|refactor|review|ship|deploy|test|write|update|change|remove|migrate)\b/i.test(prompt);

  if (isSubstantial) {
    state.substantivePrompts++;
  }

  saveSessionState(cwd, state);

  // If this is the 2nd+ substantial prompt without a route card, remind
  if (isSubstantial && state.substantivePrompts >= 2 && !state.routeCardPresent) {
    return {
      addContext: "Note: This is a substantial task and no Role OS route card has been produced yet. Consider running /roleos-route to classify the task and choose the right team. A route card ensures the work is staffed correctly.",
    };
  }

  return {};
}

const TOOL_CONTRACTS_FILE = ".claude/role-os/tool-contracts.json";

/**
 * Load the Tool-Call Conformance contract catalog from the repo (the rollout's per-tool knowledge base):
 * { "<tool_name>": { contract, params, constraints, state_struct? } }. Fail-safe — a missing or malformed
 * file yields {} (conformance simply does not run), so this never breaks a tool call.
 * Caches parsed JSON keyed by (resolvedPath, mtimeMs, size).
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
 * - When `activeRole` is null/undefined/empty, skip role filtering (`{ allowed: true }`).
 * - When `activeRole` is set, look up `TOOL_PROFILES[activeRole]` via `Object.hasOwn`;
 *   unknown roles fail closed to `["Read", "Glob", "Grep"]` (matching `src/dispatch.mjs`).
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
 * Deterministic conformance ADVISORY for a tool call — wedge #1's live seam. Runs the schema floor
 * (L1-L3) + the computable contract floor (L4) against the catalogued tool. Returns an advisory string
 * only when the floor PROVES a violation; otherwise null. Never throws, never denies — the watcher is
 * advisory + fail-open by design (a false "conformant" is the costly error, never a blocked good call).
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
    return null; // a hook must never break a tool call
  }
}

/**
 * PreToolUse hook logic.
 * Enforces the active role's tool envelope (`TOOL_PROFILES`) and the opt-in capability gate
 * (both fail-closed), records tool usage, flags write tools without a route card, and (wedge #1)
 * attaches an ADVISORY Tool-Call Conformance verdict from the deterministic floor when the tool
 * is catalogued.
 *
 * @param {object} input - { tool_name, tool_input, session_id, cwd }
 * @param {object} [opts] - { toolContracts } to inject a catalog (tests); defaults to loadToolContracts(cwd)
 * @returns {{ allow?: boolean, deny?: { reason: string }, addContext?: string }}
 */
export function onPreToolUse(input, opts = {}) {
  const cwd = input.cwd || process.cwd();
  const state = getSessionState(cwd);
  const toolName = input.tool_name || "";

  // 1. Role tool envelope (fail-closed whenever activeRole is set, even if activePack is null).
  const envelope = checkRoleEnvelope(state.activeRole, toolName);
  if (!envelope.allowed) {
    return { deny: { reason: envelope.reason } };
  }

  // 2. Capability gate (opt-in via ROLEOS_CAPABILITY_GATE, fail-closed): an irreversible action without
  // a granted capability (or an agent write to capabilities.json) is DENIED — bounds what a wrong
  // verdict (honest or adversarial) can DO (POLA / CaMeL). Default OFF => pure no-op.
  const cap = capabilityGate(cwd, toolName, input.tool_input, opts);
  if (cap.denied) return { deny: { reason: cap.reason } };

  // Record tool usage for permitted calls
  if (toolName && !state.toolsUsed.includes(toolName)) {
    state.toolsUsed.push(toolName);
    saveSessionState(cwd, state);
  }

  const notes = [];

  // Advisory: flag write tools without route card after substantial prompts
  const writeTools = ["Bash", "Write", "Edit", "NotebookEdit"];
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
 * Injects role contract context into delegated agents.
 *
 * @param {object} input - { agent_id, agent_type, session_id, cwd }
 * @returns {{ addContext?: string }}
 */
export function onSubagentStart(input) {
  const cwd = input.cwd || process.cwd();
  const state = getSessionState(cwd);

  if (state.activeRole) {
    return {
      addContext: `This subagent is operating under Role OS. Active role: ${state.activeRole}. Pack: ${state.activePack || "free routing"}. Follow the role contract and produce structured handoffs.`,
    };
  }

  return {};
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

  // Only enforce on sessions that had substantial work
  if (state.substantivePrompts < 2) {
    return {}; // Trivial session, let it end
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
 * Generate hook script files for .claude/hooks/.
 * These are the actual scripts that settings.json points to.
 *
 * @param {string} cwd
 * @returns {{ created: string[], skipped: string[] }}
 */
export function scaffoldHooks(cwd, opts = {}) {
  const created = [];
  const skipped = [];
  const hooksDir = join(cwd, ".claude", "hooks");
  mkdirSync(hooksDir, { recursive: true });

  const scripts = {
    "session-start.mjs": generateSessionStartScript(),
    "prompt-submit.mjs": generatePromptSubmitScript(),
    "pre-tool-use.mjs": generatePreToolUseScript(opts),
    "subagent-start.mjs": generateSubagentStartScript(),
    "stop.mjs": generateStopScript(),
  };

  for (const [name, content] of Object.entries(scripts)) {
    const path = join(hooksDir, name);
    if (!existsSync(path)) {
      writeFileSync(path, content);
      created.push(`.claude/hooks/${name}`);
    } else {
      skipped.push(`.claude/hooks/${name}`);
    }
  }

  return { created, skipped };
}

function generateSessionStartScript() {
  return `#!/usr/bin/env node
// Role OS SessionStart hook — establishes session contract
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

let input = {};
let stdinUnreadable = false;
try {
  input = JSON.parse(readFileSync(0, "utf-8").toString() || "{}");
  if (!input || typeof input !== "object" || Array.isArray(input)) input = {};
} catch {
  stdinUnreadable = true;
  input = {};
}
const cwd = input.cwd || process.cwd();
const stateDir = join(cwd, ".claude", "hooks");
mkdirSync(stateDir, { recursive: true });

function warnOnce(key, message) {
  let line = "[role-os hook] " + message;
  try {
    const marker = join(cwd, ".claude", "hooks", "." + key + ".warned");
    if (existsSync(marker)) return;
    writeFileSync(marker, new Date().toISOString() + " " + message + "\\n");
  } catch (err) {
    line += " (warn-marker write failed: " + err.message + ")";
  }
  process.stderr.write(line + "\\n");
}

if (stdinUnreadable) {
  warnOnce("hook-stdin-unreadable", "SessionStart stdin was unreadable — continuing with empty input. Check the Claude Code hook payload.");
}

const state = {
  sessionId: input.session_id || \`session-\${Date.now()}\`,
  startedAt: new Date().toISOString(),
  routeCardPresent: false,
  activeRole: null,
  activePack: null,
  toolsUsed: [],
  promptCount: 0,
  substantivePrompts: 0,
  outcomeRecorded: false,
};

writeFileSync(join(stateDir, "session-state.json"), JSON.stringify(state, null, 2));

const hasRoleOs = existsSync(join(cwd, ".claude", "agents"));
if (hasRoleOs) {
  // SessionStart wire protocol (current Claude Code): hookSpecificOutput.additionalContext + exit 0.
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
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

let input = {};
let stdinUnreadable = false;
try {
  input = JSON.parse(readFileSync(0, "utf-8").toString() || "{}");
  if (!input || typeof input !== "object" || Array.isArray(input)) input = {};
} catch {
  stdinUnreadable = true;
  input = {};
}
const cwd = input.cwd || process.cwd();
const statePath = join(cwd, ".claude", "hooks", "session-state.json");

function warnOnce(key, message) {
  let line = "[role-os hook] " + message;
  try {
    const marker = join(cwd, ".claude", "hooks", "." + key + ".warned");
    if (existsSync(marker)) return;
    writeFileSync(marker, new Date().toISOString() + " " + message + "\\n");
  } catch (err) {
    line += " (warn-marker write failed: " + err.message + ")";
  }
  process.stderr.write(line + "\\n");
}

if (stdinUnreadable) {
  warnOnce("hook-stdin-unreadable", "UserPromptSubmit stdin was unreadable — continuing with empty input. Check the Claude Code hook payload.");
}

let state = {};
if (existsSync(statePath)) {
  try { state = JSON.parse(readFileSync(statePath, "utf-8")); }
  catch {
    warnOnce("session-state-unreadable", "session-state.json was unreadable — continuing with fresh session state. Delete or restore .claude/hooks/session-state.json.");
    state = {};
  }
}

const prompt = input.prompt || "";
state.promptCount = (state.promptCount || 0) + 1;

const isSubstantial = prompt.length > 50 &&
  /\\b(implement|add|fix|build|create|refactor|review|ship|deploy|test|write|update|change|remove|migrate)\\b/i.test(prompt);

if (isSubstantial) state.substantivePrompts = (state.substantivePrompts || 0) + 1;

writeFileSync(statePath, JSON.stringify(state, null, 2));

if (isSubstantial && (state.substantivePrompts || 0) >= 2 && !state.routeCardPresent) {
  // UserPromptSubmit wire protocol (current Claude Code): hookSpecificOutput.additionalContext + exit 0.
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
// Role OS PreToolUse hook — role tool law (fail-closed) + capability gate (fail-closed) + conformance floor (advisory).
// SELF-CONTAINED: stdlib-only. A bare role-os import specifier resolves in NO npx/global-install
// consumer repo (the package has no "exports" self-reference), so the fail-closed role envelope and
// capability gate logic are INLINED below — security controls must never depend on a best-effort
// import. Internal failures warn on stderr (once per repo, marker-file throttled); never silent catch.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

let input = {};
let stdinUnreadable = false;
try {
  input = JSON.parse(readFileSync(0, "utf-8").toString() || "{}");
  if (!input || typeof input !== "object" || Array.isArray(input)) input = {};
} catch {
  stdinUnreadable = true;
  input = {};
}
const cwd = input.cwd || process.cwd();
const statePath = join(cwd, ".claude", "hooks", "session-state.json");
const toolName = input.tool_name || "";

// One-time stderr warning: degraded hook behavior must be VISIBLE, but must not spam every call.
function warnOnce(key, message) {
  let line = "[role-os hook] " + message;
  try {
    const marker = join(cwd, ".claude", "hooks", "." + key + ".warned");
    if (existsSync(marker)) return; // already surfaced in this repo
    writeFileSync(marker, new Date().toISOString() + " " + message + "\\n");
  } catch (err) {
    line += " (warn-marker write failed: " + err.message + ")";
  }
  process.stderr.write(line + "\\n");
}

if (stdinUnreadable) {
  warnOnce("hook-stdin-unreadable", "PreToolUse stdin was unreadable — continuing with empty input. Check the Claude Code hook payload.");
}

// ── Session state + Role envelope (FAIL-CLOSED when activeRole is set) ───────────────────────────
const ROLE_TOOL_PROFILES = ${profilesJson};
const DEFAULT_ROLE_TOOLS = ["Read", "Glob", "Grep"];

let state = {};
if (existsSync(statePath)) {
  try {
    const parsedState = JSON.parse(readFileSync(statePath, "utf-8"));
    if (parsedState && typeof parsedState === "object" && !Array.isArray(parsedState)) {
      state = parsedState;
    }
  } catch {
    warnOnce("session-state-unreadable", "session-state.json was unreadable — continuing with fresh session state. Delete or restore .claude/hooks/session-state.json.");
    state = {};
  }
}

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

// ── Capability gate (opt-in via ROLEOS_CAPABILITY_GATE, FAIL-CLOSED) ─────────────────────────────
// Inlined gated set + manifest write protection + strict grant law — kept in parity with
// src/specialist/capability-gate.mjs. Every matched gated action must have a valid grant; any
// attempt to write/edit/mutate .claude/role-os/capabilities.json is denied while enabled.
const CAPABILITIES_FILE = ".claude/role-os/capabilities.json";
const gateEnabled = process.env.ROLEOS_CAPABILITY_GATE === "1" || process.env.ROLEOS_CAPABILITY_GATE === "true";
if (gateEnabled) {
  const call = (input.tool_input && typeof input.tool_input === "object") ? input.tool_input : {};
  const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);
  const BASH_WRITE_RE = /(?:^|[\\s\\d&])>>?\\|?|\\b(?:tee|cp|mv|rm|rmdir|unlink|truncate|touch|dd|install|ln|chmod|chown|patch|shred)\\b|\\bsed\\b[^|;&\\n]*(?:\\s-i\\b|--in-place\\b)|\\bperl\\b[^|;&\\n]*\\s-[a-zA-Z]*i|\\b(?:writeFileSync|writeFile|appendFileSync|appendFile|copyFileSync|copyFile|renameSync|rename|rmSync|unlinkSync|openSync|createWriteStream)\\b|\\b(?:node|python|python3|py|ruby|pwsh|powershell|bash|sh)\\b[^|;&\\n]*(?:-[ec]|-Command)\\b|\\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|New-Item)\\b|\\b(?:curl|wget)\\b[^|;&\\n]*(?:-o|-O|--output|--output-document)\\b|\\bgit\\b[^|;&\\n]*(?:checkout|restore|reset|clean|rm|mv|apply)\\b/i;

  function targetsCapabilitiesManifest(rawPath) {
    if (typeof rawPath !== "string" || !rawPath.trim()) return false;
    const trimmed = rawPath.trim();
    const normalizedPosix = posix.normalize(trimmed.replace(/\\\\/g, "/")).replace(/^\\.\\//, "");
    const lowerPosix = normalizedPosix.toLowerCase();
    if (lowerPosix === CAPABILITIES_FILE || lowerPosix.endsWith("/" + CAPABILITIES_FILE)) {
      return true;
    }
    const resolvedTarget = resolve(cwd, trimmed).replace(/\\\\/g, "/");
    const resolvedManifest = resolve(cwd, CAPABILITIES_FILE).replace(/\\\\/g, "/");
    return process.platform === "win32"
      ? resolvedTarget.toLowerCase() === resolvedManifest.toLowerCase()
      : resolvedTarget === resolvedManifest;
  }

  let targetsManifest = false;
  if (FILE_WRITE_TOOLS.has(toolName)) {
    targetsManifest = [call.file_path, call.path, call.notebook_path].some((p) => targetsCapabilitiesManifest(p));
  } else if (toolName === "Bash" && typeof call.command === "string" && call.command && BASH_WRITE_RE.test(call.command)) {
    const tokens = call.command.split(/[\\s'"\`()=,;|&<>]+/);
    for (const tok of tokens) {
      if (tok && targetsCapabilitiesManifest(tok)) {
        targetsManifest = true;
        break;
      }
    }
  }
  if (targetsManifest) {
    process.stderr.write(
      'Capability gate: modifying "' + CAPABILITIES_FILE + '" is forbidden while ROLEOS_CAPABILITY_GATE is enabled. ' +
      "Agents cannot self-grant capabilities; the director must edit " + CAPABILITIES_FILE + " manually.\\n"
    );
    process.exit(2);
  }

  if (toolName === "Bash") {
    const command = typeof call.command === "string" ? call.command : "";
    const GATED = [
      { id: "npm:publish", label: "npm/pnpm/yarn publish", re: /\\b(?:npm|pnpm|yarn)\\b[^|;&\\n]*\\bpublish\\b/ },
      { id: "pypi:publish", label: "PyPI publish (twine/uv)", re: /\\btwine\\b[^|;&\\n]*\\bupload\\b|\\buv\\b[^|;&\\n]*\\bpublish\\b/ },
      { id: "gh:release", label: "gh release create", re: /\\bgh\\b[^|;&\\n]*\\brelease\\b[^|;&\\n]*\\bcreate\\b/ },
      { id: "gh:pr-create", label: "gh pr create", re: /\\bgh\\b[^|;&\\n]*\\bpr\\b[^|;&\\n]*\\bcreate\\b/ },
      { id: "gh:repo-edit", label: "gh repo edit/delete", re: /\\bgh\\b[^|;&\\n]*\\brepo\\b[^|;&\\n]*\\b(?:edit|delete)\\b/ },
      { id: "git:push", label: "git push", re: /\\bgit\\b[^|;&\\n]*\\bpush\\b/ },
      { id: "pages:deploy", label: "GitHub Pages / gh-pages deploy", re: /\\bgh-pages\\b|\\bpages\\b[^|;&\\n]*\\bdeploy\\b/ },
    ];
    const matched = command ? GATED.filter((a) => a.re.test(command)) : [];
    if (matched.length > 0) {
      let manifest = {};
      let loadProblem = null;
      try {
        const capPath = join(cwd, ".claude", "role-os", "capabilities.json");
        if (existsSync(capPath)) {
          const parsed = JSON.parse(readFileSync(capPath, "utf-8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            const shape = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
            loadProblem = "capabilities.json is unparseable: expected a JSON object, got " + shape + " — failing closed";
          } else {
            manifest = parsed;
          }
        }
      } catch (err) {
        // FAIL CLOSED: a gated action whose grant cannot be evaluated is denied, with the cause named.
        loadProblem = "capabilities.json is unparseable: " + err.message + " — failing closed";
      }

      if (loadProblem) {
        const first = matched[0];
        process.stderr.write(
          'Capability gate: "' + first.label + '" is an irreversible action requiring an explicit grant. ' +
          loadProblem + ". Repair " + CAPABILITIES_FILE + " so it is valid UTF-8 JSON (an object of action-id grants; no trailing commas).\\n"
        );
        process.exit(2);
      }

      const now = Date.now();
      for (const action of matched) {
        let problem = null;
        const g = Object.hasOwn(manifest, action.id) ? manifest[action.id] : null;
        if (!g || typeof g !== "object" || g.granted !== true) {
          problem = 'No capability "' + action.id + '" is granted in ' + CAPABILITIES_FILE;
        } else if (Object.hasOwn(g, "expires")) {
          if (typeof g.expires !== "string") {
            problem = 'the grant for "' + action.id + '" has an unparseable "expires" value (' + JSON.stringify(g.expires) + ') — an invalid expiry DENIES (fail-closed), it never extends the grant; fix the date';
          } else {
            const t = Date.parse(g.expires);
            if (Number.isNaN(t)) {
              problem = 'the grant for "' + action.id + '" has an unparseable "expires" value ("' + g.expires + '") — an invalid expiry DENIES (fail-closed), it never extends the grant; fix the date';
            } else if (t < now) {
              problem = 'the grant for "' + action.id + '" expired at ' + g.expires;
            }
          }
        }
        if (problem) {
          process.stderr.write(
            'Capability gate: "' + action.label + '" is an irreversible action requiring an explicit grant. ' +
            problem + '. To authorize it, the director adds {"' + action.id + '": {"granted": true, "expires": "YYYY-MM-DD"}} to ' +
            CAPABILITIES_FILE + '. (The gate enforces only "granted"/"expires" — a grant authorizes ALL matching ' +
            action.label + ' calls; a "scope" field is informational only.)\\n'
          );
          process.exit(2);
        }
      }
    }
  }
}

if (!state.toolsUsed) state.toolsUsed = [];
if (toolName && !state.toolsUsed.includes(toolName)) {
  state.toolsUsed.push(toolName);
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

const notes = [];
const writeTools = ["Bash", "Write", "Edit", "NotebookEdit"];
if (writeTools.includes(toolName) && !state.routeCardPresent && (state.substantivePrompts || 0) >= 2) {
  notes.push(\`Write tool "\${toolName}" used without route card. Consider /roleos-route.\`);
}

// Tool-Call Conformance floor (advisory, deterministic, fail-open). Runs only when this tool has a
// .claude/role-os/tool-contracts.json catalog entry AND the role-os library is installed where this
// repo can resolve it (local node_modules). Early tool-name checks skip parsing tool-contracts.json
// and importing conformance-consult.mjs for uncatalogued tools.
const CONTRACT_TOOLS_LIST = ${contractToolsJson};
const CONTRACT_TOOLS = CONTRACT_TOOLS_LIST ? new Set(CONTRACT_TOOLS_LIST) : null;
if (toolName && (!CONTRACT_TOOLS || CONTRACT_TOOLS.has(toolName))) {
  try {
    const catPath = join(cwd, ".claude", "role-os", "tool-contracts.json");
    if (existsSync(catPath)) {
      const rawCatalog = readFileSync(catPath, "utf-8");
      if (rawCatalog.includes(JSON.stringify(toolName))) {
        const catalog = JSON.parse(rawCatalog);
        const entry = catalog && typeof catalog === "object" && Object.hasOwn(catalog, toolName) ? catalog[toolName] : null;
        if (entry) {
          const libPath = join(cwd, "node_modules", "role-os", "src", "specialist", "conformance-consult.mjs");
          if (!existsSync(libPath)) {
            warnOnce("conformance-lib-unresolvable", "tool-contracts.json catalogs this tool but the role-os library is not installed locally (" + libPath + " not found) — the advisory conformance floor is OFF. Run: npm i -D role-os");
          } else {
            const { schemaFloor, contractFloor } = await import(pathToFileURL(libPath).href);
            const tool = { name: toolName, contract: entry.contract, params: entry.params || [], constraints: entry.constraints || [] };
            const call = (input.tool_input && typeof input.tool_input === "object") ? input.tool_input : {};
            const v = [...schemaFloor(tool, call).violations, ...contractFloor(tool, call, entry.state_struct || null).violations];
            if (v.length) notes.push(\`Tool-Call Conformance (advisory): "\${toolName}" appears NONCONFORMANT — \${v.join("; ")}.\`);
          }
        }
      }
    }
  } catch (err) {
    // Advisory stays fail-open (never blocks a call) but never SILENT: surface the failure once.
    warnOnce("conformance-floor-error", "Tool-Call Conformance advisory errored (" + err.message + ") — the advisory floor was skipped.");
  }
}

// PreToolUse wire protocol (current Claude Code): inject advisory context via
// hookSpecificOutput.additionalContext + exit 0. A bare { addContext } is IGNORED; exit 2 would BLOCK.
if (notes.length) {
  console.log(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: notes.join(" ") },
  }));
}
process.exit(0);
`;
}

function generateSubagentStartScript() {
  return `#!/usr/bin/env node
// Role OS SubagentStart hook — inject role contract
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

let input = {};
let stdinUnreadable = false;
try {
  input = JSON.parse(readFileSync(0, "utf-8").toString() || "{}");
  if (!input || typeof input !== "object" || Array.isArray(input)) input = {};
} catch {
  stdinUnreadable = true;
  input = {};
}
const cwd = input.cwd || process.cwd();
const statePath = join(cwd, ".claude", "hooks", "session-state.json");

function warnOnce(key, message) {
  let line = "[role-os hook] " + message;
  try {
    const marker = join(cwd, ".claude", "hooks", "." + key + ".warned");
    if (existsSync(marker)) return;
    writeFileSync(marker, new Date().toISOString() + " " + message + "\\n");
  } catch (err) {
    line += " (warn-marker write failed: " + err.message + ")";
  }
  process.stderr.write(line + "\\n");
}

if (stdinUnreadable) {
  warnOnce("hook-stdin-unreadable", "SubagentStart stdin was unreadable — continuing with empty input. Check the Claude Code hook payload.");
}

let state = {};
if (existsSync(statePath)) {
  try { state = JSON.parse(readFileSync(statePath, "utf-8")); }
  catch {
    warnOnce("session-state-unreadable", "session-state.json was unreadable — continuing with fresh session state. Delete or restore .claude/hooks/session-state.json.");
    state = {};
  }
}

if (state.activeRole) {
  // SubagentStart wire protocol (current Claude Code): hookSpecificOutput.additionalContext + exit 0.
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SubagentStart",
      additionalContext: \`Role OS active. Role: \${state.activeRole}. Pack: \${state.activePack || "free routing"}. Follow role contract.\`,
    },
  }));
}
process.exit(0);
`;
}

function generateStopScript() {
  return `#!/usr/bin/env node
// Role OS Stop hook — prevent false completion
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

let input = {};
let stdinUnreadable = false;
try {
  input = JSON.parse(readFileSync(0, "utf-8").toString() || "{}");
  if (!input || typeof input !== "object" || Array.isArray(input)) input = {};
} catch {
  stdinUnreadable = true;
  input = {};
}
const cwd = input.cwd || process.cwd();
const statePath = join(cwd, ".claude", "hooks", "session-state.json");

function warnOnce(key, message) {
  let line = "[role-os hook] " + message;
  try {
    const marker = join(cwd, ".claude", "hooks", "." + key + ".warned");
    if (existsSync(marker)) return;
    writeFileSync(marker, new Date().toISOString() + " " + message + "\\n");
  } catch (err) {
    line += " (warn-marker write failed: " + err.message + ")";
  }
  process.stderr.write(line + "\\n");
}

if (stdinUnreadable) {
  warnOnce("hook-stdin-unreadable", "Stop stdin was unreadable — continuing with empty input. Check the Claude Code hook payload.");
}

let state = {};
if (existsSync(statePath)) {
  try { state = JSON.parse(readFileSync(statePath, "utf-8")); }
  catch {
    warnOnce("session-state-unreadable", "session-state.json was unreadable — continuing with fresh session state. Delete or restore .claude/hooks/session-state.json.");
    state = {};
  }
}

// Only enforce on sessions with substantial work
if ((state.substantivePrompts || 0) < 2) process.exit(0);

const warnings = [];
if (!state.routeCardPresent) warnings.push("No route card produced.");
if (!state.outcomeRecorded) warnings.push("No outcome artifact recorded.");

if (warnings.length > 0) {
  // Stop wire protocol (current Claude Code): advisory context via hookSpecificOutput.additionalContext
  // + exit 0 lets the session end with a note. { decision: "block" } would PREVENT stopping (not wanted here).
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
