// @ts-check
/**
 * Capability gate & Role OS control-file write guard — deterministic least-privilege (POLA).
 *
 * Stdlib-only (`node:fs`, `node:path`) so this module is BOTH the library implementation AND
 * co-scaffolded verbatim into `.claude/hooks/capability-gate.mjs` with zero drift.
 *
 * Two layers:
 *   1. UNCONDITIONAL Role OS control-file protection (`checkControlFileProtection`):
 *      Blocks Write/Edit/NotebookEdit/Bash mutations targeting Role OS hooks, settings,
 *      session state, capability manifests, or their parent directories (`.claude`,
 *      `.claude/hooks`, `.claude/role-os`) even when `ROLEOS_CAPABILITY_GATE` is unset.
 *      Tracks working-directory changes (`cd`, `pushd`, `git -C`) across shell segments.
 *   2. OPT-IN irreversible-action capability gate (`capabilityGate`, enabled by
 *      `ROLEOS_CAPABILITY_GATE=1|true`):
 *      FAIL-CLOSED on every matched gated action unless `.claude/role-os/capabilities.json`
 *      has a valid, unexpired grant. Unexpected runtime errors while enabled ALSO fail closed.
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

export const CAPABILITIES_FILE = ".claude/role-os/capabilities.json";

export const PROTECTED_CONTROL_FILES = [
  ".claude/hooks/pre-tool-use.mjs",
  ".claude/hooks/session-start.mjs",
  ".claude/hooks/prompt-submit.mjs",
  ".claude/hooks/subagent-start.mjs",
  ".claude/hooks/stop.mjs",
  ".claude/hooks/capability-gate.mjs",
  ".claude/hooks/hook-utils.mjs",
  ".claude/hooks/session-state.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  CAPABILITIES_FILE,
];

export const PROTECTED_CONTROL_DIRS = [
  ".claude",
  ".claude/hooks",
  ".claude/role-os",
];

const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);
const BASH_WRITE_RE =
  /(?:^|[\s\d&])>>?\|?|\b(?:tee|cp|mv|rm|rmdir|unlink|truncate|touch|dd|install|ln|chmod|chown|patch|shred)\b|\bsed\b[^|;&\n]*(?:\s-i\b|--in-place\b)|\bperl\b[^|;&\n]*\s-[a-zA-Z]*i|\b(?:writeFileSync|writeFile|appendFileSync|appendFile|copyFileSync|copyFile|renameSync|rename|rmSync|unlinkSync|openSync|createWriteStream)\b|\b(?:node|python|python3|py|ruby|pwsh|powershell|bash|sh)\b[^|;&\n]*(?:-[ec]|-Command)\b|\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|New-Item)\b|\b(?:curl|wget)\b[^|;&\n]*(?:-o|-O|--output|--output-document)\b|\bgit\b[^|;&\n]*(?:checkout|restore|reset|clean|rm|mv|apply)\b/i;

function normPosix(p) {
  return posix.normalize(String(p || "").replace(/\\/g, "/")).replace(/^\.\//, "").replace(/\/+$/, "");
}

function samePath(a, b) {
  const na = String(a).replace(/\\/g, "/").replace(/\/+$/, "");
  const nb = String(b).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isInsideDir(candidate, dir) {
  const nc = String(candidate).replace(/\\/g, "/").replace(/\/+$/, "");
  const nd = String(dir).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") {
    return nc.toLowerCase() === nd.toLowerCase() || nc.toLowerCase().startsWith(nd.toLowerCase() + "/");
  }
  return nc === nd || nc.startsWith(nd + "/");
}

function stripQuotes(s) {
  const t = String(s || "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

const MAX_SYMLINK_HOPS = 16;

/**
 * Resolve `targetPath` relative to `baseDir` to its canonical real path, resolving
 * the deepest existing ancestor via `realpathSync` and chasing dangling symlinks
 * via `lstatSync` + `readlinkSync` so symlink escapes are caught even when the
 * target leaf does not exist yet.
 *
 * @returns {{ path: string | null, loop?: boolean }}
 */
function resolveCanonicalPath(targetPath, baseDir, depth = 0) {
  if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0")) {
    return { path: null };
  }
  const absolute = resolve(baseDir, targetPath);
  const tail = [];
  let current = absolute;

  while (true) {
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      const code = err && err.code;
      if (code === "ELOOP") {
        return { path: null, loop: true };
      }
      if (code === "ENOENT") {
        const parent = dirname(current);
        if (parent === current) {
          return { path: tail.length > 0 ? resolve(current, ...tail) : current };
        }
        tail.unshift(current.slice(parent.length).replace(/^[/\\]+/, ""));
        current = parent;
        continue;
      }
      return { path: tail.length > 0 ? resolve(current, ...tail) : current };
    }

    if (st.isSymbolicLink()) {
      try {
        const real = realpathSync(current);
        return { path: tail.length > 0 ? resolve(real, ...tail) : real };
      } catch (err) {
        if (err && err.code === "ELOOP") {
          return { path: null, loop: true };
        }
        if (depth >= MAX_SYMLINK_HOPS) {
          return { path: null, loop: true };
        }
        try {
          const linkTarget = readlinkSync(current);
          const linkDir = dirname(current);
          const chased = resolveCanonicalPath(linkTarget, linkDir, depth + 1);
          if (!chased.path) return chased;
          return { path: tail.length > 0 ? resolve(chased.path, ...tail) : chased.path };
        } catch (readErr) {
          if (readErr && readErr.code === "ELOOP") {
            return { path: null, loop: true };
          }
          return { path: tail.length > 0 ? resolve(current, ...tail) : current };
        }
      }
    }

    try {
      const real = realpathSync(current);
      return { path: tail.length > 0 ? resolve(real, ...tail) : real };
    } catch {
      return { path: tail.length > 0 ? resolve(current, ...tail) : current };
    }
  }
}

function controlPathCandidates(cwd, rel) {
  const lexical = resolve(cwd, rel);
  const canon = resolveCanonicalPath(rel, cwd).path;
  if (canon && !samePath(canon, lexical)) {
    return [lexical, canon];
  }
  return [lexical];
}

/**
 * Determine whether `rawPath` targets `.claude/role-os/capabilities.json`, handling relative,
 * `./`, `../`, Windows backslash, normalized, and symlinked paths.
 */
export function targetsCapabilitiesManifest(rawPath, cwd, baseDir = null) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const trimmed = stripQuotes(rawPath);
  if (!trimmed) return false;
  const lowerPosix = normPosix(trimmed).toLowerCase();
  if (lowerPosix === CAPABILITIES_FILE || lowerPosix.endsWith("/" + CAPABILITIES_FILE)) {
    return true;
  }
  const effectiveBase = baseDir || cwd;
  if (cwd && effectiveBase) {
    const resolvedTarget = resolve(effectiveBase, trimmed);
    const manifestPaths = controlPathCandidates(cwd, CAPABILITIES_FILE);
    if (manifestPaths.some((mp) => samePath(resolvedTarget, mp))) return true;

    const canonical = resolveCanonicalPath(trimmed, effectiveBase);
    if (canonical.loop) return true;
    if (canonical.path) {
      if (manifestPaths.some((mp) => samePath(canonical.path, mp))) return true;
      const canonPosix = normPosix(canonical.path).toLowerCase();
      if (canonPosix === CAPABILITIES_FILE || canonPosix.endsWith("/" + CAPABILITIES_FILE)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Determine whether `rawPath` targets any Role OS control file (hooks, settings, session state,
 * capability manifest) or, when `includeDirs` is true, a protected control directory
 * (`.claude`, `.claude/hooks`, `.claude/role-os`). Resolves symlinks (including dangling
 * symlinks and symlinked ancestor directories) so workspace symlinks cannot bypass the guard.
 *
 * Returns the matched canonical control target string, or null if not protected.
 */
export function matchProtectedControlPath(rawPath, cwd, { includeDirs = false, baseDir = null } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const trimmed = stripQuotes(rawPath);
  if (!trimmed) return null;

  if (targetsCapabilitiesManifest(trimmed, cwd, baseDir)) {
    return CAPABILITIES_FILE;
  }

  const checkLexicalPosix = (p) => {
    const lowerPosix = normPosix(p).toLowerCase();
    for (const rel of PROTECTED_CONTROL_FILES) {
      const lowerRel = rel.toLowerCase();
      if (lowerPosix === lowerRel || lowerPosix.endsWith("/" + lowerRel)) {
        return rel;
      }
    }
    // Any file inside `.claude/hooks/` is a protected control file (hooks, helpers, state, markers)
    if (lowerPosix.startsWith(".claude/hooks/") || lowerPosix.includes("/.claude/hooks/")) {
      return ".claude/hooks/*";
    }
    if (includeDirs) {
      for (const dirRel of PROTECTED_CONTROL_DIRS) {
        const lowerDir = dirRel.toLowerCase();
        if (lowerPosix === lowerDir || lowerPosix.endsWith("/" + lowerDir)) {
          return dirRel;
        }
      }
    }
    return null;
  };

  const lexHit = checkLexicalPosix(trimmed);
  if (lexHit) return lexHit;

  const effectiveBase = baseDir || cwd;
  if (cwd && effectiveBase) {
    // Strip trailing glob wildcard (e.g. `.claude/hooks/*` or `*`) to inspect parent path
    const cleaned = trimmed.replace(/[*?]+$/, "") || ".";
    const resolvedTarget = resolve(effectiveBase, cleaned);
    const canonicalRes = resolveCanonicalPath(cleaned, effectiveBase);
    if (canonicalRes.loop) {
      return ".claude/* (symlink loop)";
    }

    const targetsToCheck = [resolvedTarget];
    if (canonicalRes.path && !samePath(canonicalRes.path, resolvedTarget)) {
      targetsToCheck.push(canonicalRes.path);
      const canonPosixHit = checkLexicalPosix(canonicalRes.path);
      if (canonPosixHit) return canonPosixHit;
    }

    for (const target of targetsToCheck) {
      for (const rel of PROTECTED_CONTROL_FILES) {
        if (controlPathCandidates(cwd, rel).some((mp) => samePath(target, mp))) {
          return rel;
        }
      }
      for (const hooksDirAbs of controlPathCandidates(cwd, ".claude/hooks")) {
        if (isInsideDir(target, hooksDirAbs)) {
          if (!samePath(target, hooksDirAbs)) return ".claude/hooks/*";
          if (includeDirs) return ".claude/hooks";
        }
      }
      if (includeDirs) {
        for (const dirRel of PROTECTED_CONTROL_DIRS) {
          if (controlPathCandidates(cwd, dirRel).some((mp) => samePath(target, mp))) {
            return dirRel;
          }
        }
      }
    }
  }

  return null;
}

function splitShellSegments(command) {
  return String(command || "")
    .split(/(?:&&|\|\||;|\||\n)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractBashControlTarget(cwd, command, { onlyManifest = false } = {}) {
  if (typeof command !== "string" || !command) return null;
  if (!BASH_WRITE_RE.test(command)) return null;

  const rootCwd = cwd ? resolve(cwd) : process.cwd();
  let segmentCwd = rootCwd;

  const segments = splitShellSegments(command);
  const checkToken = (tok, base) => {
    if (!tok) return null;
    if (onlyManifest) {
      return targetsCapabilitiesManifest(tok, rootCwd, base) ? CAPABILITIES_FILE : null;
    }
    return matchProtectedControlPath(tok, rootCwd, { includeDirs: true, baseDir: base });
  };

  for (const seg of segments) {
    // Track directory changes (`cd <dir>`, `pushd <dir>`) across chained segments.
    const cdMatch = seg.match(/^\s*(?:cd|pushd)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    if (cdMatch) {
      const dirArg = cdMatch[1] || cdMatch[2] || cdMatch[3];
      if (dirArg && dirArg !== "-") {
        const canonCd = resolveCanonicalPath(dirArg, segmentCwd);
        segmentCwd = canonCd.path || resolve(segmentCwd, dirArg);
      }
      continue;
    }

    // Track per-command `git -C <dir>` directory overrides.
    let cmdBase = segmentCwd;
    const gitCMatch = seg.match(/\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    if (gitCMatch) {
      const gitDir = gitCMatch[1] || gitCMatch[2] || gitCMatch[3];
      if (gitDir) {
        const canonGit = resolveCanonicalPath(gitDir, segmentCwd);
        cmdBase = canonGit.path || resolve(segmentCwd, gitDir);
      }
    }

    // Only inspect segments that perform a write/mutation (or when the whole command runs an inline script).
    const segWrites = BASH_WRITE_RE.test(seg);
    if (!segWrites) continue;

    // If working directory is ALREADY inside a protected control directory and the segment runs
    // a wildcard/recursive/current-dir mutation (e.g. `cd .claude/hooks && rm -rf .` or `rm *`),
    // block immediately.
    if (!onlyManifest) {
      for (const dirRel of [".claude/hooks", ".claude/role-os"]) {
        if (controlPathCandidates(rootCwd, dirRel).some((dp) => isInsideDir(cmdBase, dp))) {
          if (/(?:^|\s)(?:\.|\*|\.\/\*)(?:\s|$)/.test(seg) || /\bgit\b[^|;&\n]*(?:clean|reset|checkout|restore)\b/i.test(seg)) {
            return dirRel;
          }
        }
      }
    }

    const tokens = seg.split(/[\s'"`()=,;|&<>]+/);
    for (const tok of tokens) {
      const hit = checkToken(tok, cmdBase);
      if (hit) return hit;
    }
  }

  // Fallback full-command token scan (catches nested subshells or inline strings like `node -e "...capabilities.json..."`)
  const allTokens = command.split(/[\s'"`()=,;|&<>]+/);
  for (const tok of allTokens) {
    const hit = checkToken(tok, segmentCwd);
    if (hit) return hit;
  }

  return null;
}

/**
 * Determine whether a tool call attempts to write, edit, redirect to, or otherwise mutate
 * `.claude/role-os/capabilities.json` (self-grant bypass protection).
 */
export function targetsManifestWrite(cwd, toolName, call) {
  if (!call || typeof call !== "object") return false;
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const candidates = [call.file_path, call.path, call.notebook_path];
    return candidates.some((p) => targetsCapabilitiesManifest(p, cwd));
  }
  if (toolName === "Bash" && typeof call.command === "string" && call.command) {
    return extractBashControlTarget(cwd, call.command, { onlyManifest: true }) !== null;
  }
  return false;
}

/**
 * Determine whether a tool call attempts to write, edit, redirect to, delete, or otherwise
 * mutate ANY Role OS control file or protected parent directory.
 * Returns the matched canonical target path string, or null if allowed.
 */
export function targetsControlFileWrite(cwd, toolName, call) {
  if (!call || typeof call !== "object") return null;
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const candidates = [call.file_path, call.path, call.notebook_path];
    for (const p of candidates) {
      const hit = matchProtectedControlPath(p, cwd, { includeDirs: true });
      if (hit) return hit;
    }
    return null;
  }
  if (toolName === "Bash" && typeof call.command === "string" && call.command) {
    return extractBashControlTarget(cwd, call.command, { onlyManifest: false });
  }
  return null;
}

/**
 * Unconditional Role OS control-file write protection (runs on every PreToolUse call,
 * independent of `ROLEOS_CAPABILITY_GATE`). Fails closed on unexpected evaluation errors.
 *
 * @param {string} cwd
 * @param {string} toolName
 * @param {object} toolInput
 * @returns {{ denied: boolean, action?: string, target?: string, reason?: string }}
 */
export function checkControlFileProtection(cwd, toolName, toolInput) {
  try {
    const call = toolInput && typeof toolInput === "object" ? toolInput : {};
    const target = targetsControlFileWrite(cwd, toolName, call);
    if (!target) return { denied: false };
    if (target === CAPABILITIES_FILE) {
      return {
        denied: true,
        action: "capabilities:write",
        target,
        reason:
          `Role OS control-file protection: modifying "${CAPABILITIES_FILE}" is forbidden. ` +
          `Agents cannot self-grant capabilities; the director must edit ${CAPABILITIES_FILE} manually.`,
      };
    }
    return {
      denied: true,
      action: "control-file:write",
      target,
      reason:
        `Role OS control-file protection: modifying protected Role OS control path "${target}" is forbidden. ` +
        `Agents cannot tamper with hooks, settings, or session state; the director must update Role OS control files manually.`,
    };
  } catch (err) {
    return {
      denied: true,
      action: "control-file:error",
      reason:
        `Role OS control-file protection errored (${err && err.message ? err.message : String(err)}); failing closed.`,
    };
  }
}

/** Opt-in flag, mirroring conformanceConsultEnabled(). Default OFF. */
export function capabilityGateEnabled() {
  const v = process.env.ROLEOS_CAPABILITY_GATE;
  return v === "1" || v === "true";
}

const _bash = (re) => (toolName, call) =>
  toolName === "Bash" && typeof call?.command === "string" && re.test(call.command);

/**
 * The GATED SET — the irreversible / world-touching actions from the NAMED_COMPENSATORS standard.
 */
export const GATED_ACTIONS = [
  { id: "npm:publish", label: "npm/pnpm/yarn publish", test: _bash(/\b(?:npm|pnpm|yarn)\b[^|;&\n]*\bpublish\b/) },
  { id: "pypi:publish", label: "PyPI publish (twine/uv)", test: _bash(/\btwine\b[^|;&\n]*\bupload\b|\buv\b[^|;&\n]*\bpublish\b/) },
  { id: "gh:release", label: "gh release create", test: _bash(/\bgh\b[^|;&\n]*\brelease\b[^|;&\n]*\bcreate\b/) },
  { id: "gh:pr-create", label: "gh pr create", test: _bash(/\bgh\b[^|;&\n]*\bpr\b[^|;&\n]*\bcreate\b/) },
  { id: "gh:repo-edit", label: "gh repo edit/delete", test: _bash(/\bgh\b[^|;&\n]*\brepo\b[^|;&\n]*\b(?:edit|delete)\b/) },
  { id: "git:push", label: "git push", test: _bash(/\bgit\b[^|;&\n]*\bpush\b/) },
  { id: "pages:deploy", label: "GitHub Pages / gh-pages deploy", test: _bash(/\bgh-pages\b|\bpages\b[^|;&\n]*\bdeploy\b/) },
];

/**
 * Read the director's capability manifest.
 */
export function loadCapabilities(cwd) {
  const p = join(cwd, CAPABILITIES_FILE);
  if (!existsSync(p)) return {};
  let raw;
  try {
    raw = readFileSync(p, "utf-8");
  } catch (err) {
    throw _unparseable(err && err.message ? err.message : err);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw _unparseable(err && err.message ? err.message : err);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw _unparseable(`expected a JSON object, got ${_jsonShape(data)}`);
  }
  return data;
}

function _unparseable(detail) {
  const err = new Error(`capabilities.json is unparseable: ${detail} — failing closed`);
  err.code = "CAPABILITIES_UNPARSEABLE";
  return err;
}

function _jsonShape(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function _grantProblem(manifest, actionId, now) {
  const g = manifest && Object.hasOwn(manifest, actionId) ? manifest[actionId] : null;
  if (!g || typeof g !== "object" || g.granted !== true) {
    return {
      kind: "missing",
      message: `No capability "${actionId}" is granted in ${CAPABILITIES_FILE}`,
    };
  }
  if (Object.prototype.hasOwnProperty.call(g, "expires")) {
    if (typeof g.expires !== "string") {
      return {
        kind: "bad-expires",
        message: `The grant for "${actionId}" has an unparseable "expires" value (${JSON.stringify(g.expires)}) — an invalid expiry DENIES (fail-closed), it never extends the grant; fix the date`,
      };
    }
    const t = Date.parse(g.expires);
    if (Number.isNaN(t)) {
      return {
        kind: "bad-expires",
        message: `The grant for "${actionId}" has an unparseable "expires" value ("${g.expires}") — an invalid expiry DENIES (fail-closed), it never extends the grant; fix the date`,
      };
    }
    if (t < now) {
      return {
        kind: "expired",
        message: `The grant for "${actionId}" expired at ${g.expires}`,
      };
    }
  }
  return null;
}

function _grantHint(kind, actionId) {
  if (kind === "expired") {
    return `To authorize it, the director renews "expires" on the existing "${actionId}" grant; do not drop "expires".`;
  }
  if (kind === "bad-expires") {
    return `To authorize it, the director fixes the "expires" date on the existing "${actionId}" grant; do not drop "expires".`;
  }
  return `To authorize it, the director adds {"${actionId}": {"granted": true, "expires": "YYYY-MM-DD"}}.`;
}

/**
 * Capability gate for a proposed tool call.
 *
 * OPT-IN: when disabled it ALWAYS returns { denied:false } (pure no-op). When enabled, a gated
 * irreversible action (or write to a protected Role OS control file) is DENIED (fail-closed).
 * Any unexpected runtime error while enabled also fails CLOSED (`{ denied: true }`).
 *
 * @param {string} cwd
 * @param {string} toolName
 * @param {object} toolInput
 * @param {object} [opts]
 * @returns {{ denied: boolean, action?: string, reason?: string }}
 */
export function capabilityGate(cwd, toolName, toolInput, opts = {}) {
  if (!opts.force && !capabilityGateEnabled()) return { denied: false };
  let matched = [];
  try {
    const call = toolInput && typeof toolInput === "object" ? toolInput : {};

    // Control-file / self-grant protection.
    const controlCheck = checkControlFileProtection(cwd, toolName, call);
    if (controlCheck.denied) {
      return controlCheck;
    }

    matched = GATED_ACTIONS.filter((a) => a.test(toolName, call));
    if (matched.length === 0) return { denied: false };

    let manifest;
    if (Object.hasOwn(opts, "capabilities") && opts.capabilities !== undefined) {
      manifest = opts.capabilities;
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        const action = matched[0];
        const problem = `capabilities.json is unparseable: expected a JSON object, got ${_jsonShape(manifest)} — failing closed`;
        return {
          denied: true,
          action: action.id,
          reason:
            `Capability gate: "${action.label}" is an irreversible action requiring an explicit grant. ` +
            `${problem}. Repair ${CAPABILITIES_FILE} so it is valid UTF-8 JSON (an object of action-id grants; ` +
            `no trailing commas). Do not add a grant until the file parses — a malformed file denies every gated action.`,
        };
      }
    } else {
      try {
        manifest = loadCapabilities(cwd);
      } catch (err) {
        const action = matched[0];
        const problem = err && err.code === "CAPABILITIES_UNPARSEABLE"
          ? err.message
          : `capabilities.json is unparseable: ${err && err.message ? err.message : err} — failing closed`;
        return {
          denied: true,
          action: action.id,
          reason:
            `Capability gate: "${action.label}" is an irreversible action requiring an explicit grant. ` +
            `${problem}. Repair ${CAPABILITIES_FILE} so it is valid UTF-8 JSON (an object of action-id grants; ` +
            `no trailing commas). Do not add a grant until the file parses — a malformed file denies every gated action.`,
        };
      }
    }

    const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
    for (const action of matched) {
      const problem = _grantProblem(manifest, action.id, now);
      if (problem) {
        return {
          denied: true,
          action: action.id,
          reason:
            `Capability gate: "${action.label}" is an irreversible action requiring an explicit grant. ` +
            `${problem.message}. ${_grantHint(problem.kind, action.id)} ` +
            `(Note: the gate enforces only "granted"/"expires" — ` +
            `a grant authorizes ALL matching ${action.label} calls; a "scope" field is informational only.)`,
        };
      }
    }
    return { denied: false };
  } catch (err) {
    // Fail CLOSED on ANY unexpected error during gate or path evaluation.
    const actionId = matched.length > 0 ? matched[0].id : "capability-gate:error";
    return {
      denied: true,
      action: actionId,
      reason: `Capability gate errored (${err && err.message ? err.message : String(err)}); failing closed.`,
    };
  }
}
