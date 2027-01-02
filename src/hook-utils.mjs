// @ts-check
/**
 * Shared stdlib-only hook utilities — co-scaffolded verbatim into `.claude/hooks/hook-utils.mjs`
 * and imported directly by `src/hooks.mjs` so library and scaffolded hooks share a single
 * implementation with zero drift and zero external dependencies.
 */

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir, tmpdir } from "node:os";

export const SESSION_STATE_FILE = ".claude/hooks/session-state.json";
export const INTEGRITY_ALG = "hmac-sha256";

/**
 * Default empty session state shape.
 * @returns {object}
 */
export function defaultSessionState() {
  return {
    sessionId: null,
    routeCardPresent: false,
    activeRole: null,
    activePack: null,
    runId: null,
    roleStack: [],
    toolsUsed: [],
    promptCount: 0,
    substantivePrompts: 0,
    outcomeRecorded: false,
    startedAt: null,
  };
}

/**
 * Atomically write UTF-8 content via unique temp file + rename.
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWriteFileSync(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf-8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
  } catch (err) {
    // Never unlink the last good state if replacement fails.
    try { unlinkSync(tmp); } catch { /* no temporary file left */ }
    throw err;
  }
}

/**
 * One-time stderr warning (marker-file throttled per repo).
 * Degraded advisory behavior must be visible, never silent, and must not spam every call.
 * @param {string} cwd
 * @param {string} key
 * @param {string} message
 */
export function warnOnce(cwd, key, message) {
  let line = "[role-os hook] " + message;
  try {
    const dir = join(cwd, ".claude", "hooks");
    mkdirSync(dir, { recursive: true });
    const marker = join(dir, "." + key + ".warned");
    if (existsSync(marker)) return;
    writeFileSync(marker, new Date().toISOString() + " " + message + "\n", "utf-8");
  } catch (err) {
    line += " (warn-marker write failed: " + (err && err.message ? err.message : String(err)) + ")";
  }
  process.stderr.write(line + "\n");
}

/**
 * Read and parse hook JSON payload from stdin (fd 0).
 * Empty stdin returns `{ ok: true, input: {} }`.
 * Malformed JSON or non-object JSON returns `{ ok: false, error, input: {} }`.
 * @param {string} [rawOverride] - Optional raw string for unit testing
 * @returns {{ ok: boolean, input: object, error?: string }}
 */
export function readHookStdin(rawOverride) {
  let raw;
  try {
    raw = rawOverride !== undefined ? String(rawOverride) : readFileSync(0, "utf-8").toString();
  } catch (err) {
    return { ok: false, input: {}, error: err && err.message ? err.message : String(err) };
  }
  if (!raw || !raw.trim()) {
    return { ok: true, input: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, input: {}, error: "hook stdin payload must be a JSON object" };
    }
    return { ok: true, input: parsed };
  } catch (err) {
    return { ok: false, input: {}, error: err && err.message ? err.message : String(err) };
  }
}

/** @type {string | null} */
let _ephemeralFallbackSecret = null;

function hasPosixUidMode() {
  return typeof process.getuid === "function";
}

function ensurePrivateKeyDir(dirPath, rejectLooseExisting) {
  let exists = false;
  try {
    lstatSync(dirPath);
    exists = true;
  } catch (err) {
    if (!err || err.code !== "ENOENT") return false;
  }
  if (!exists) {
    try {
      mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
  }
  let st;
  try {
    st = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  if (hasPosixUidMode()) {
    if (st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) {
      if (rejectLooseExisting) return false;
      try {
        chmodSync(dirPath, 0o700);
        const rechecked = lstatSync(dirPath);
        if ((rechecked.mode & 0o077) !== 0) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

function readValidatedKeyFile(keyPath, rejectLooseExisting) {
  let st;
  try {
    st = lstatSync(keyPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  if (hasPosixUidMode() && st.uid !== process.getuid()) return null;

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let fd = -1;
  try {
    fd = openSync(keyPath, fsConstants.O_RDONLY | noFollowFlag);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return null;
    if (hasPosixUidMode()) {
      if (fst.uid !== process.getuid()) return null;
      if ((fst.mode & 0o077) !== 0) {
        if (rejectLooseExisting) return null;
        fchmodSync(fd, 0o600);
        if ((fstatSync(fd).mode & 0o077) !== 0) return null;
      }
    }
    const content = readFileSync(fd, "utf-8").trim();
    return content.length >= 32 ? content : null;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch (closeErr) {
        void closeErr;
      }
    }
  }
}

function createValidatedKeyFile(keyPath, value, rejectLooseExisting) {
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag;
  let fd = -1;
  try {
    fd = openSync(keyPath, flags, 0o600);
    if (hasPosixUidMode()) {
      fchmodSync(fd, 0o600);
      if ((fstatSync(fd).mode & 0o077) !== 0) return null;
    }
    writeFileSync(fd, value + "\n", "utf-8");
    return value;
  } catch (writeErr) {
    if (writeErr && writeErr.code === "EEXIST") {
      return readValidatedKeyFile(keyPath, rejectLooseExisting);
    }
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch (closeErr) {
        void closeErr;
      }
    }
  }
}

/**
 * Resolve or initialize the out-of-repo HMAC secret used to sign session-state.json.
 * Precedence:
 *   1. `ROLEOS_STATE_SECRET` env var (explicit secret / CI / tests)
 *   2. `ROLEOS_STATE_KEY_DIR/state-key` (validated non-symlink, owner-only 0600)
 *   3. `~/.role-os/state-key` (validated non-symlink, owner-only 0600)
 *   4. Per-user private temp subdir (`<tmpdir>/role-os-keys[-<uid>]/state-key`, strict reject of pre-planted loose/symlink files)
 *   5. Ephemeral cryptographically random per-process key (never a hardcoded secret)
 * @returns {string}
 */
export function resolveStateSecret() {
  if (typeof process.env.ROLEOS_STATE_SECRET === "string" && process.env.ROLEOS_STATE_SECRET.length > 0) {
    return process.env.ROLEOS_STATE_SECRET;
  }
  const candidates = [];
  if (typeof process.env.ROLEOS_STATE_KEY_DIR === "string" && process.env.ROLEOS_STATE_KEY_DIR.trim()) {
    candidates.push({
      path: join(process.env.ROLEOS_STATE_KEY_DIR.trim(), "state-key"),
      rejectLooseExisting: false,
    });
  }
  try {
    const home = homedir();
    if (home) {
      candidates.push({
        path: join(home, ".role-os", "state-key"),
        rejectLooseExisting: false,
      });
    }
  } catch (err) {
    void err;
  }
  const tmpSubdir = hasPosixUidMode() ? `role-os-keys-${process.getuid()}` : "role-os-keys";
  candidates.push({
    path: join(tmpdir(), tmpSubdir, "state-key"),
    rejectLooseExisting: true,
  });

  for (const candidate of candidates) {
    try {
      const dir = dirname(candidate.path);
      if (!ensurePrivateKeyDir(dir, candidate.rejectLooseExisting)) continue;

      const existing = readValidatedKeyFile(candidate.path, candidate.rejectLooseExisting);
      if (existing) return existing;

      // Reject replacing an existing symlink, wrong-owner, or loose-mode file in place.
      let alreadyExists = false;
      try {
        lstatSync(candidate.path);
        alreadyExists = true;
      } catch (err) {
        if (!err || err.code !== "ENOENT") continue;
      }
      if (alreadyExists) continue;

      const generated = randomBytes(32).toString("hex");
      const created = createValidatedKeyFile(candidate.path, generated, candidate.rejectLooseExisting);
      if (created) return created;
    } catch (err) {
      void err;
    }
  }
  // Never fall back to a predictable hardcoded secret: use a CSPRNG ephemeral key scoped to this process.
  if (!_ephemeralFallbackSecret) {
    _ephemeralFallbackSecret = randomBytes(32).toString("hex");
  }
  return _ephemeralFallbackSecret;
}

function canonicalizeValue(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  const out = {};
  for (const key of Object.keys(val).sort()) {
    if (val[key] !== undefined) {
      out[key] = canonicalizeValue(val[key]);
    }
  }
  return out;
}

function normalizeWorkspaceKey(cwd) {
  const resolved = resolve(cwd || process.cwd()).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Compute HMAC-SHA256 signature for session state bound to the workspace path.
 * @param {string} cwd
 * @param {object} state
 * @returns {string}
 */
export function computeSessionStateMac(cwd, state) {
  const copy = { ...state };
  delete copy._integrity;
  const payload = JSON.stringify({
    workspace: normalizeWorkspaceKey(cwd),
    state: canonicalizeValue(copy),
  });
  return createHmac("sha256", resolveStateSecret()).update(payload).digest("hex");
}

/**
 * Return a signed shallow copy of `state` containing `_integrity`.
 * @param {string} cwd
 * @param {object} state
 * @returns {object}
 */
export function signSessionState(cwd, state) {
  const clean = { ...state };
  delete clean._integrity;
  return {
    ...clean,
    _integrity: {
      alg: INTEGRITY_ALG,
      mac: computeSessionStateMac(cwd, clean),
    },
  };
}

/**
 * Verify `_integrity` on a parsed session state object.
 * @param {string} cwd
 * @param {object} parsed
 * @returns {{ ok: boolean, reason?: string, detail?: string }}
 */
export function verifySessionStateIntegrity(cwd, parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_shape", detail: "session-state.json must be a JSON object" };
  }
  const sig = parsed._integrity;
  if (!sig || typeof sig !== "object" || sig.alg !== INTEGRITY_ALG || typeof sig.mac !== "string" || !/^[0-9a-f]{64}$/i.test(sig.mac)) {
    return {
      ok: false,
      reason: "missing_integrity",
      detail: "session-state.json is missing a valid HMAC-SHA256 _integrity signature",
    };
  }
  const expected = computeSessionStateMac(cwd, parsed);
  const a = Buffer.from(sig.mac.toLowerCase(), "hex");
  const b = Buffer.from(expected.toLowerCase(), "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return {
      ok: false,
      reason: "integrity_mismatch",
      detail: "session-state.json failed HMAC-SHA256 integrity verification (possible tampering)",
    };
  }
  return { ok: true };
}

/**
 * Read and verify `.claude/hooks/session-state.json` without overwriting corrupt files.
 * @param {string} cwd
 * @returns {{ exists: boolean, corrupt: boolean, reason?: string, detail?: string, state: object|null, stat?: { mtimeMs: number, size: number } }}
 */
export function readVerifiedSessionState(cwd) {
  const target = resolve(cwd, SESSION_STATE_FILE);
  let st;
  try {
    st = statSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { exists: false, corrupt: false, state: defaultSessionState() };
    }
    return {
      exists: true,
      corrupt: true,
      reason: "read_error",
      detail: err && err.message ? err.message : String(err),
      state: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(target, "utf-8"));
  } catch (err) {
    return {
      exists: true,
      corrupt: true,
      reason: "parse_error",
      detail: err && err.message ? err.message : String(err),
      state: null,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      exists: true,
      corrupt: true,
      reason: "invalid_shape",
      detail: "session-state.json must be a JSON object",
      state: null,
    };
  }

  const check = verifySessionStateIntegrity(cwd, parsed);
  if (!check.ok) {
    return {
      exists: true,
      corrupt: true,
      reason: check.reason,
      detail: check.detail,
      state: null,
    };
  }

  const merged = { ...defaultSessionState(), ...parsed };
  delete merged._integrity;
  merged.toolsUsed = Array.isArray(merged.toolsUsed) ? [...merged.toolsUsed] : [];
  merged.roleStack = Array.isArray(merged.roleStack) ? merged.roleStack.map(frame => ({ ...frame })) : [];
  return {
    exists: true,
    corrupt: false,
    state: merged,
    stat: { mtimeMs: st.mtimeMs, size: st.size },
  };
}

/**
 * Sign and atomically write `.claude/hooks/session-state.json`.
 * @param {string} cwd
 * @param {object} state
 * @returns {object} Signed state written to disk
 */
function commitState(cwd, state) {
  const target = resolve(cwd, SESSION_STATE_FILE);
  const signed = signSessionState(cwd, state);
  atomicWriteFileSync(target, JSON.stringify(signed, null, 2) + "\n");
  return signed;
}

// The critical section contains only a verified read, a synchronous change and
// a rename. Never steal a lock from a slow writer or publish an old snapshot.
function withSessionLock(cwd, work) {
  const lock = resolve(cwd, SESSION_STATE_FILE + ".lock");
  mkdirSync(dirname(lock), { recursive: true });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; ; tries++) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (tries >= 100) throw new Error("Session state busy. Check for a stale session-state.json.lock directory.");
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try {
    return work();
  } finally {
    rmdirSync(lock);
  }
}

export function writeVerifiedSessionState(cwd, state) {
  return withSessionLock(cwd, () => commitState(cwd, state));
}

export function updateSessionState(cwd, change, recover = false) {
  return withSessionLock(cwd, () => {
    const current = readVerifiedSessionState(cwd);
    if (current.corrupt && !recover) {
      warnOnce(cwd, "session-state-unreadable", "Refusing to replace unreadable session-state.json (" + current.reason + ").");
      return null;
    }
    const next = change(current.state || defaultSessionState());
    if (next) commitState(cwd, next);
    return next;
  });
}

export function startSession(cwd, sessionId) {
  return updateSessionState(cwd, previous => ({
    ...defaultSessionState(),
    sessionId: sessionId || "session-" + Date.now(),
    startedAt: new Date().toISOString(),
    activeRole: process.env.ROLEOS_ACTIVE_ROLE?.trim() || previous.activeRole || null,
    activePack: process.env.ROLEOS_ACTIVE_PACK?.trim() || previous.activePack || null,
    runId: previous.runId || null,
  }));
}

export function recordPrompt(cwd, substantial) {
  return updateSessionState(cwd, state => {
    state.promptCount++;
    if (substantial) state.substantivePrompts++;
    return state;
  });
}

export function recordTool(cwd, sessionId, name) {
  return updateSessionState(cwd, state => {
    if (state.sessionId !== sessionId || state.toolsUsed.includes(name)) return null;
    state.toolsUsed.push(name);
    return state;
  });
}

function normalizeRoleToken(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolve a subagent `agent_type` string to a canonical Role OS role name.
 * Accepts exact names, case-insensitive names, kebab-case slugs, and
 * namespaced forms (e.g. `role-os:security-reviewer`, `engineering/backend-engineer`).
 *
 * @param {string|null|undefined} agentType
 * @param {string[]} roleNames
 * @returns {{ role: string|null, matched: boolean }}
 */
export function resolveSubagentRole(agentType, roleNames) {
  const trimmed = typeof agentType === "string" ? agentType.trim() : "";
  if (!trimmed) return { role: null, matched: false };

  const list = Array.isArray(roleNames) ? roleNames : [];
  if (list.includes(trimmed)) {
    return { role: trimmed, matched: true };
  }

  const lower = trimmed.toLowerCase();
  for (const name of list) {
    if (name.toLowerCase() === lower) {
      return { role: name, matched: true };
    }
  }

  const baseSegment = trimmed.split(/[:/\\]/).pop() || trimmed;
  const targetSlug = normalizeRoleToken(baseSegment);
  if (targetSlug) {
    for (const name of list) {
      if (normalizeRoleToken(name) === targetSlug) {
        return { role: name, matched: true };
      }
    }
  }

  return { role: trimmed, matched: false };
}

/**
 * Push the current parent role onto `roleStack` and activate `subagentRole`
 * inside the signed session state. Refuses to overwrite corrupt state.
 *
 * @param {string} cwd
 * @param {{ agentId?: string|null, subagentRole: string }} opts
 * @returns {Record<string, any>|null}
 */
export function pushSubagentRole(cwd, { agentId = null, subagentRole }) {
  return updateSessionState(cwd, state => {
    const stack = Array.isArray(state.roleStack) ? state.roleStack.map(frame => ({ ...frame })) : [];
    stack.push({
      agentId: agentId || null,
      parentRole: state.activeRole || null,
      parentPack: state.activePack || null,
      subagentRole,
    });
    return {
      ...state,
      roleStack: stack,
      activeRole: subagentRole,
    };
  });
}

/**
 * Pop a subagent frame from `roleStack` and restore the parent role boundary
 * inside the signed session state. Handles both LIFO and out-of-order stops
 * when `agentId` is supplied. Refuses to overwrite corrupt state.
 *
 * @param {string} cwd
 * @param {string|null} [agentId]
 * @returns {{ restored: boolean, frame: Record<string, any>|null, state: Record<string, any>|null }}
 */
export function popSubagentRole(cwd, agentId = null) {
  let result = { restored: false, frame: null, state: null };
  const updated = updateSessionState(cwd, state => {
    const stack = Array.isArray(state.roleStack) ? state.roleStack.map(frame => ({ ...frame })) : [];
    if (stack.length === 0) {
      result = { restored: false, frame: null, state };
      return null;
    }

    let idx = stack.length - 1;
    if (agentId) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].agentId === agentId) {
          idx = i;
          break;
        }
      }
    }

    const [frame] = stack.splice(idx, 1);
    const next = { ...state, roleStack: stack };
    if (idx === stack.length) {
      // Removed the top frame: restore the parent role directly.
      next.activeRole = frame.parentRole ?? null;
      next.activePack = frame.parentPack ?? null;
    } else {
      // Removed an interior frame: stitch the frame above it to this frame's parent.
      stack[idx] = {
        ...stack[idx],
        parentRole: frame.parentRole ?? null,
        parentPack: frame.parentPack ?? null,
      };
    }

    result = { restored: true, frame, state: next };
    return next;
  });

  if (updated === null && !result.state) {
    return { restored: false, frame: null, state: null };
  }
  return result;
}
