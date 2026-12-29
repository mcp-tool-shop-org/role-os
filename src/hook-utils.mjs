// @ts-check
/**
 * Shared stdlib-only hook utilities — co-scaffolded verbatim into `.claude/hooks/hook-utils.mjs`
 * and imported directly by `src/hooks.mjs` so library and scaffolded hooks share a single
 * implementation with zero drift and zero external dependencies.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from "node:fs";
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
    toolsUsed: [],
    promptCount: 0,
    substantivePrompts: 0,
    outcomeRecorded: false,
    startedAt: null,
  };
}

/**
 * Atomically write UTF-8 content via unique temp file + rename (with Windows fallback).
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWriteFileSync(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, content, "utf-8");
  try {
    renameSync(tmp, filePath);
  } catch {
    try {
      if (existsSync(filePath)) unlinkSync(filePath);
      renameSync(tmp, filePath);
    } catch (err2) {
      try {
        unlinkSync(tmp);
      } catch (cleanupErr) {
        void cleanupErr;
      }
      throw err2;
    }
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

/**
 * Resolve or initialize the out-of-repo HMAC secret used to sign session-state.json.
 * Precedence:
 *   1. `ROLEOS_STATE_SECRET` env var (explicit secret / CI / tests)
 *   2. User-local key file outside the workspace (`~/.role-os/state-key`, fallback `<tmpdir>/role-os-state-key`)
 * @returns {string}
 */
export function resolveStateSecret() {
  if (typeof process.env.ROLEOS_STATE_SECRET === "string" && process.env.ROLEOS_STATE_SECRET.length > 0) {
    return process.env.ROLEOS_STATE_SECRET;
  }
  const candidates = [];
  if (typeof process.env.ROLEOS_STATE_KEY_DIR === "string" && process.env.ROLEOS_STATE_KEY_DIR.trim()) {
    candidates.push(join(process.env.ROLEOS_STATE_KEY_DIR.trim(), "state-key"));
  }
  try {
    const home = homedir();
    if (home) candidates.push(join(home, ".role-os", "state-key"));
  } catch (err) {
    void err;
  }
  candidates.push(join(tmpdir(), "role-os-state-key"));

  for (const keyPath of candidates) {
    try {
      if (existsSync(keyPath)) {
        const existing = readFileSync(keyPath, "utf-8").trim();
        if (existing.length >= 32) return existing;
      }
      mkdirSync(dirname(keyPath), { recursive: true });
      const generated = randomBytes(32).toString("hex");
      try {
        writeFileSync(keyPath, generated + "\n", { encoding: "utf-8", mode: 0o600, flag: "wx" });
        return generated;
      } catch (writeErr) {
        if (writeErr && writeErr.code === "EEXIST") {
          const raced = readFileSync(keyPath, "utf-8").trim();
          if (raced.length >= 32) return raced;
        }
        throw writeErr;
      }
    } catch (err) {
      void err;
    }
  }
  // Last-resort deterministic fallback if filesystem is completely read-only.
  return "roleos-fallback-state-key-readonly-env";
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
export function writeVerifiedSessionState(cwd, state) {
  const target = resolve(cwd, SESSION_STATE_FILE);
  const signed = signSessionState(cwd, state);
  atomicWriteFileSync(target, JSON.stringify(signed, null, 2) + "\n");
  return signed;
}
