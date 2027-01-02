// @ts-check
/**
 * Capability gate & Role OS control-file write guard — deterministic least-privilege (POLA).
 *
 * Stdlib-only (`node:fs`, `node:os`, `node:path`) so this module is BOTH the library implementation
 * AND co-scaffolded verbatim into `.claude/hooks/capability-gate.mjs` with zero drift.
 *
 * Two layers:
 *   1. UNCONDITIONAL Role OS control-file & HMAC state-key protection (`checkControlFileProtection`):
 *      - Blocks Write/Edit/NotebookEdit/Bash mutations targeting Role OS hooks, settings,
 *        session state, capability manifests, or their parent directories (`.claude`,
 *        `.claude/hooks`, `.claude/role-os`) even when `ROLEOS_CAPABILITY_GATE` is unset.
 *      - Blocks Read/Glob/Grep/Write/Edit/NotebookEdit/Bash access to the out-of-repo HMAC
 *        session-state signing key file & directory (`ROLEOS_STATE_KEY_DIR/state-key`,
 *        `~/.role-os/state-key`, `<tmpdir>/role-os-keys[-<uid>]/state-key`).
 *      - Resolves symlinks component-by-component left-to-right BEFORE collapsing `..`
 *        (POSIX `realpath` semantics) so symlink + `..` escapes cannot bypass guards.
 *      - Parses Bash via a linear-time single-pass POSIX tokenizer (no backtracking regexes)
 *        tracking quotes, escapes, line continuations, variables, `cd`/`pushd`/`git -C`,
 *        command substitutions, indirect expansions, shell wrappers, and segment globs.
 *   2. OPT-IN irreversible-action capability gate (`capabilityGate`, enabled by
 *      `ROLEOS_CAPABILITY_GATE=1|true`):
 *      FAIL-CLOSED on every matched gated action evaluated against dequoted/expanded shell
 *      command tokens unless `.claude/role-os/capabilities.json` has a valid, unexpired grant.
 *      Unexpected runtime errors while enabled ALSO fail closed.
 */

import { existsSync, lstatSync, opendirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";

export const CAPABILITIES_FILE = ".claude/role-os/capabilities.json";
export const TOOL_CONTRACTS_FILE = ".claude/role-os/tool-contracts.json";
export const STATE_KEY_FILENAME = "state-key";

export const PROTECTED_CONTROL_FILES = [
  ".claude/hooks/pre-tool-use.mjs",
  ".claude/hooks/session-start.mjs",
  ".claude/hooks/prompt-submit.mjs",
  ".claude/hooks/subagent-start.mjs",
  ".claude/hooks/stop.mjs",
  ".claude/hooks/capability-gate.mjs",
  ".claude/hooks/hook-utils.mjs",
  ".claude/hooks/conformance-floor.mjs",
  ".claude/hooks/session-state.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  CAPABILITIES_FILE,
  TOOL_CONTRACTS_FILE,
  "node_modules/role-os/src/specialist/conformance-consult.mjs",
  "node_modules/@mcptoolshop/role-os/src/specialist/conformance-consult.mjs",
];

export const PROTECTED_CONTROL_DIRS = [
  ".claude",
  ".claude/hooks",
  ".claude/role-os",
  "node_modules/role-os",
  "node_modules/@mcptoolshop/role-os",
];

const PROTECTED_CONTROL_TREES = [
  ".claude/hooks",
  ".claude/role-os",
  "node_modules/role-os",
  "node_modules/@mcptoolshop/role-os",
];

const PROTECTED_BASENAMES = new Set([
  "conformance-consult.mjs",
]);

const PROTECTED_PATH_HINTS = [
  ".claude",
  "capabilities.json",
  "tool-contracts.json",
  "settings.json",
  "settings.local.json",
  "session-state.json",
  "pre-tool-use.mjs",
  "capability-gate.mjs",
  "hook-utils.mjs",
  "conformance-floor.mjs",
  "conformance-consult.mjs",
  "node_modules/role-os",
  "node_modules/@mcptoolshop/role-os",
  "session-start.mjs",
  "prompt-submit.mjs",
  "subagent-start.mjs",
  "stop.mjs",
  "state-key",
  "role-os-keys",
  ".role-os",
];

const STATE_KEY_HINTS = [
  "state-key",
  "role-os-keys",
  ".role-os",
  "roleos_state_key_dir",
];

const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const WRITE_COMMANDS = new Set([
  "tee",
  "cp",
  "mv",
  "rm",
  "rmdir",
  "unlink",
  "truncate",
  "touch",
  "dd",
  "install",
  "ln",
  "chmod",
  "chown",
  "patch",
  "shred",
  "set-content",
  "add-content",
  "out-file",
  "remove-item",
  "move-item",
  "copy-item",
  "new-item",
]);

const GIT_WRITE_SUBCOMMANDS = new Set([
  "checkout",
  "restore",
  "reset",
  "clean",
  "rm",
  "mv",
  "apply",
]);

const SHELL_WRAPPERS = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "mksh",
  "pwsh",
  "powershell",
]);

const INLINE_INTERPRETERS = new Set([
  "node",
  "nodejs",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "pwsh",
  "powershell",
  "bash",
  "sh",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "mksh",
]);

const SHELL_COMMAND_INTRODUCERS = new Set([
  "if", "then", "elif", "else", "while", "until", "do", "!", "{",
]);

const PREFIX_OPERANDS = new Map([
  ["nice", ["-n", "--adjustment"]],
  ["time", ["-f", "--format", "-o", "--output"]],
  ["stdbuf", ["-i", "-o", "-e", "--input", "--output", "--error"]],
  ["ionice", ["-c", "-n", "--class", "--classdata"]],
  ["exec", ["-a"]],
  ["doas", ["-u", "-C"]],
]);

const COMMAND_PREFIX_WRAPPERS = new Set([
  ...PREFIX_OPERANDS.keys(),
  "setsid",
  "noglob",
  "coproc",
  "chronic",
  "unbuffer",
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "sudo",
  "timeout",
]);

const RECURSIVE_SEARCH_COMMANDS = new Set([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "find",
  "fd",
  "tar",
  "zip",
  "rsync",
  "cp",
]);

const ALWAYS_RECURSIVE_SEARCH_COMMANDS = new Set([
  "rg",
  "ag",
  "ack",
  "find",
  "fd",
  "tar",
  "zip",
  "rsync",
]);

const ASSIGNMENT_BUILTINS = new Set([
  "export",
  "declare",
  "local",
  "typeset",
  "readonly",
]);

const INLINE_WRITE_API_TOKENS = [
  "writefilesync",
  "writefile",
  "appendfilesync",
  "appendfile",
  "copyfilesync",
  "copyfile",
  "renamesync",
  "rename",
  "rmsync",
  "unlinksync",
  "opensync",
  "createwritestream",
];

const GATED_BINARY_NAMES = new Set([
  "npm",
  "pnpm",
  "yarn",
  "twine",
  "uv",
  "gh",
  "git",
  "gh-pages",
]);

const MAX_SYMLINK_HOPS = 32;
const MAX_SHELL_DEPTH = 4;
const MAX_BRACE_EXPANSIONS = 128;
const MAX_BRACE_DEPTH = 6;
const MAX_PARAM_DEPTH = 4;

const FAIL_CLOSED_SHELL_GATES = {
  "shell:stdin-exec": "stdin-fed shell execution",
  "shell:depth-exceeded": "nested shell/eval depth exceeded limit",
  "shell:xargs-opaque": "xargs execution with unanalyzable input",
  "shell:brace-overflow": "brace expansion exceeded analysis cap",
};

// ── Path normalization & POSIX-semantics symlink resolution ──────────────────

function normPosix(p) {
  return posix.normalize(String(p || "").replace(/\\/g, "/")).replace(/^\.\//, "").replace(/\/+$/, "");
}

function stripWindowsExtendedPrefix(p) {
  const s = String(p || "");
  if (s.startsWith("\\\\?\\UNC\\") || s.startsWith("//?/UNC/")) {
    return "//" + s.slice(8).replace(/\\/g, "/");
  }
  if (s.startsWith("\\\\?\\") || s.startsWith("//?/")) {
    return s.slice(4);
  }
  return s;
}

function samePath(a, b) {
  const na = stripWindowsExtendedPrefix(a).replace(/\\/g, "/").replace(/\/+$/, "");
  const nb = stripWindowsExtendedPrefix(b).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isInsideDir(candidate, dir) {
  if (!candidate || !dir) return false;
  const nc = stripWindowsExtendedPrefix(candidate).replace(/\\/g, "/").replace(/\/+$/, "");
  const nd = stripWindowsExtendedPrefix(dir).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") {
    const lc = nc.toLowerCase();
    const ld = nd.toLowerCase();
    return lc === ld || lc.startsWith(ld + "/");
  }
  return nc === nd || nc.startsWith(nd + "/");
}

function foldCase(s) {
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function isAsciiLetter(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(ch) {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isVarNameStart(ch) {
  return ch === "_" || isAsciiLetter(ch);
}

function isVarNameChar(ch) {
  return ch === "_" || isAsciiLetter(ch) || isAsciiDigit(ch);
}

function stripOuterQuotes(s) {
  const t = String(s || "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function expandTilde(raw) {
  if (raw === "~") {
    try {
      return homedir() || raw;
    } catch {
      return raw;
    }
  }
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    try {
      const home = homedir();
      if (home) return join(home, raw.slice(2));
    } catch {
      return raw;
    }
  }
  return raw;
}

/**
 * Split a path into its filesystem root (if absolute) and raw path segments WITHOUT
 * collapsing `..` or `.`. Normalizes `\` to `/` for cross-platform safety.
 *
 * @param {string} rawPath
 * @returns {{ root: string, parts: string[] }}
 */
function parseRawPath(rawPath) {
  const normalized = stripWindowsExtendedPrefix(rawPath).replace(/\\/g, "/");
  let root = "";
  let rest = normalized;

  // Windows drive root: `C:/...`
  if (normalized.length >= 3 && isAsciiLetter(normalized[0]) && normalized[1] === ":" && normalized[2] === "/") {
    root = normalized.slice(0, 3);
    rest = normalized.slice(3);
  } else if (normalized.startsWith("//")) {
    // UNC path: `//server/share/...`
    const firstSlash = normalized.indexOf("/", 2);
    if (firstSlash === -1) {
      root = normalized + "/";
      rest = "";
    } else {
      const secondSlash = normalized.indexOf("/", firstSlash + 1);
      if (secondSlash === -1) {
        root = normalized + "/";
        rest = "";
      } else {
        root = normalized.slice(0, secondSlash + 1);
        rest = normalized.slice(secondSlash + 1);
      }
    }
  } else if (normalized.startsWith("/")) {
    root = "/";
    rest = normalized.slice(1);
  }

  const parts = rest.split("/").filter((seg) => seg.length > 0);
  return { root, parts };
}

/**
 * Resolve `targetPath` relative to `baseDir` to its canonical real path by walking
 * segments left-to-right and expanding symlinks via `lstatSync` + `readlinkSync`
 * BEFORE collapsing `..` (true POSIX `realpath` semantics).
 *
 * Handles dangling symlinks, symlinked ancestor directories, relative/absolute
 * symlink targets containing `..`, Windows junctions, and symlink loops (`ELOOP`).
 *
 * @param {string} targetPath
 * @param {string} [baseDir]
 * @returns {{ path: string | null, loop?: boolean }}
 */
/**
 * Scoped per-evaluation path canonicalization cache (8905b80a).
 * Created for the duration of a single `checkControlFileProtection` / `capabilityGate`
 * call and torn down in `finally`, so static protected control paths (24) and state-key
 * directories (4) are canonicalized once per PreToolUse call instead of once per shell
 * token — with zero cross-call staleness when symlinks or env vars change between calls.
 *
 * @type {{ controlCandidates: Map<string, string[]>, canonicalPaths: Map<string, { path: string | null, loop?: boolean }>, stateKeyTargets: { files: string[], dirs: string[] } | null } | null}
 */
let _activeEvalCache = null;

function withEvalCache(fn) {
  if (_activeEvalCache) return fn();
  const cache = {
    controlCandidates: new Map(),
    canonicalPaths: new Map(),
    stateKeyTargets: null,
  };
  _activeEvalCache = cache;
  try {
    return fn();
  } finally {
    _activeEvalCache = null;
  }
}

export function resolveCanonicalPath(targetPath, baseDir = process.cwd()) {
  if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0")) {
    return { path: null };
  }

  const cache = _activeEvalCache;
  const cacheKey = cache ? `${baseDir || ""}\0${targetPath}` : "";
  if (cache) {
    const hit = cache.canonicalPaths.get(cacheKey);
    if (hit !== undefined) return hit;
  }

  const expandedTarget = expandTilde(targetPath);
  const targetParsed = parseRawPath(expandedTarget);

  let current = "";
  /** @type {string[]} */
  let queue;

  if (targetParsed.root) {
    current = targetParsed.root;
    queue = [...targetParsed.parts];
  } else {
    const baseStr = typeof baseDir === "string" && baseDir ? baseDir : process.cwd();
    const baseParsed = parseRawPath(baseStr);
    if (baseParsed.root) {
      current = baseParsed.root;
      queue = [...baseParsed.parts, ...targetParsed.parts];
    } else {
      const cwdParsed = parseRawPath(process.cwd());
      current = cwdParsed.root || "/";
      queue = [...cwdParsed.parts, ...baseParsed.parts, ...targetParsed.parts];
    }
  }

  /** @type {string[]} */
  const tail = [];
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") continue;

    if (seg === "..") {
      if (tail.length > 0) {
        tail.pop();
      } else {
        const parent = dirname(current);
        if (parent !== current) current = parent;
      }
      continue;
    }

    if (tail.length > 0) {
      tail.push(seg);
      continue;
    }

    const next = join(current, seg);
    let st;
    try {
      st = lstatSync(next);
    } catch (err) {
      const code = err && err.code;
      if (code === "ELOOP") {
        return { path: null, loop: true };
      }
      tail.push(seg);
      continue;
    }

    if (st.isSymbolicLink()) {
      hops++;
      if (hops > MAX_SYMLINK_HOPS) {
        return { path: null, loop: true };
      }
      let linkTarget;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        // An existing symlink whose target cannot be read must fail closed.
        return { path: null, loop: true };
      }
      const linkParsed = parseRawPath(linkTarget);
      if (linkParsed.root) {
        current = linkParsed.root;
      }
      queue = [...linkParsed.parts, ...queue];
      continue;
    }

    current = next;
  }

  // Normalize existing prefix with realpathSync (OS short names, case, macOS firmlinks)
  // only AFTER all symlinks and `..` segments have been resolved in left-to-right order.
  try {
    current = stripWindowsExtendedPrefix(realpathSync(current));
  } catch {
    current = stripWindowsExtendedPrefix(current);
  }

  const finalPath = tail.length > 0 ? join(current, ...tail) : current;
  const result = { path: finalPath };
  if (cache) cache.canonicalPaths.set(cacheKey, result);
  return result;
}

function controlPathCandidates(cwd, rel) {
  const cache = _activeEvalCache;
  const key = cache ? `${cwd}\0${rel}` : "";
  if (cache) {
    const hit = cache.controlCandidates.get(key);
    if (hit !== undefined) return hit;
  }
  const lexical = resolve(cwd, rel);
  const canon = resolveCanonicalPath(rel, cwd).path;
  const res = canon && !samePath(canon, lexical) ? [lexical, canon] : [lexical];
  if (cache) cache.controlCandidates.set(key, res);
  return res;
}

// ── HMAC state-key path protection ───────────────────────────────────────────

/**
 * Return the concrete out-of-repo HMAC state-key file and directory paths matching
 * `resolveStateSecret()` in `src/hook-utils.mjs` (plus canonical real paths).
 *
 * @returns {{ files: string[], dirs: string[] }}
 */
export function getStateKeyTargets() {
  const cache = _activeEvalCache;
  if (cache && cache.stateKeyTargets) {
    return cache.stateKeyTargets;
  }
  const files = new Set();
  const dirs = new Set();

  const addDir = (dirRaw) => {
    if (!dirRaw || typeof dirRaw !== "string" || !dirRaw.trim()) return;
    const abs = resolve(dirRaw.trim());
    dirs.add(abs);
    files.add(join(abs, STATE_KEY_FILENAME));
    const canon = resolveCanonicalPath(abs, dirname(abs));
    if (canon.path) {
      dirs.add(canon.path);
      files.add(join(canon.path, STATE_KEY_FILENAME));
    }
  };

  if (typeof process.env.ROLEOS_STATE_KEY_DIR === "string" && process.env.ROLEOS_STATE_KEY_DIR.trim()) {
    addDir(process.env.ROLEOS_STATE_KEY_DIR);
  }
  try {
    const home = homedir();
    if (home) addDir(join(home, ".role-os"));
  } catch {
    // ignore homedir failure
  }
  if (typeof process.env.HOME === "string" && process.env.HOME.trim()) {
    addDir(join(process.env.HOME.trim(), ".role-os"));
  }
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const tmpSubdir = uid !== null ? `role-os-keys-${uid}` : "role-os-keys";
    addDir(join(tmpdir(), tmpSubdir));
    // Also cover the non-uid variant in case a test or alternate runtime omits getuid.
    if (uid !== null) {
      addDir(join(tmpdir(), "role-os-keys"));
    }
  } catch {
    // ignore tmpdir failure
  }

  const result = { files: [...files], dirs: [...dirs] };
  if (cache) cache.stateKeyTargets = result;
  return result;
}

function isRoleOsKeysSegment(seg) {
  const low = seg.toLowerCase();
  if (low === "role-os-keys") return true;
  if (!low.startsWith("role-os-keys-")) return false;
  const suffix = low.slice("role-os-keys-".length);
  if (suffix.length === 0) return false;
  for (let i = 0; i < suffix.length; i++) {
    if (!isAsciiDigit(suffix[i])) return false;
  }
  return true;
}

function checkLexicalStateKeyPath(raw) {
  const normalized = stripWindowsExtendedPrefix(raw).replace(/\\/g, "/");
  const segs = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  for (let i = 0; i < segs.length; i++) {
    const low = segs[i].toLowerCase();
    if (low === ".role-os") {
      if (i === segs.length - 1) return "~/.role-os";
      if (segs[i + 1].toLowerCase() === STATE_KEY_FILENAME) return "~/.role-os/state-key";
    }
    if (isRoleOsKeysSegment(low)) {
      if (i === segs.length - 1) return `${segs[i]}`;
      if (segs[i + 1].toLowerCase() === STATE_KEY_FILENAME) return `${segs[i]}/state-key`;
    }
  }
  return null;
}

/**
 * Determine whether `rawPath` targets the out-of-repo HMAC session-state signing key
 * file or directory (via direct path, `~`, `..`, symlink, or glob).
 * Fails CLOSED when symlink resolution hits the hop limit or a loop (`canonRes.loop`).
 * When `opts.matchAncestors` is true (used by recursive Grep/Glob/find/grep), also matches
 * any directory that is an ancestor of (contains) a protected state-key directory or file.
 *
 * @param {string} rawPath
 * @param {string} [cwd]
 * @param {string | null} [baseDir]
 * @param {Token | null} [token]
 * @param {{ matchAncestors?: boolean }} [opts]
 * @returns {string | null}
 */
export function matchProtectedStateKeyPath(rawPath, cwd = process.cwd(), baseDir = null, token = null, opts = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const trimmed = stripOuterQuotes(rawPath);
  if (!trimmed) return null;

  const expanded = expandTilde(trimmed);
  const effectiveBase = baseDir || cwd || process.cwd();
  const targets = getStateKeyTargets();
  const matchAncestors = Boolean(opts && opts.matchAncestors);

  const lexHit = checkLexicalStateKeyPath(expanded);
  if (lexHit) return lexHit;

  const resolvedLex = resolve(effectiveBase, expanded);
  const canonRes = resolveCanonicalPath(expanded, effectiveBase);
  if (canonRes.loop) {
    // Fail CLOSED on symlink hop-limit (> MAX_SYMLINK_HOPS) or symlink loop/readlink error.
    return "state-key (symlink hop limit / loop)";
  }

  const candidates = [resolvedLex];
  if (canonRes.path && !samePath(canonRes.path, resolvedLex)) {
    candidates.push(canonRes.path);
    const canonLexHit = checkLexicalStateKeyPath(canonRes.path);
    if (canonLexHit) return canonLexHit;
  }

  for (const cand of candidates) {
    for (const filePath of targets.files) {
      if (samePath(cand, filePath)) return filePath;
      if (matchAncestors && isInsideDir(filePath, cand)) return filePath;
    }
    for (const dirPath of targets.dirs) {
      if (isInsideDir(cand, dirPath)) return dirPath;
      if (matchAncestors && isInsideDir(dirPath, cand)) return dirPath;
    }
  }

  // Glob check against state-key files & dirs
  const hasGlob = token ? token.hasUnquotedGlob : hasRawGlobChars(expanded);
  if (hasGlob) {
    const globHit = matchGlobAgainstTargets(
      token ? token.globChars : stringToGlobChars(expanded),
      effectiveBase,
      cwd || effectiveBase,
      targets.files,
      targets.dirs,
      true,
    );
    if (globHit) return globHit;
  }

  return null;
}

// ── Linear-time glob matcher (zero regex, zero backtracking) ─────────────────

/**
 * @typedef {{ ch: string, quoted: boolean, braceMeta?: "{" | "," | "}" }} GlobChar
 * @typedef {{ kind: "lit", ch: string } | { kind: "any" } | { kind: "star" } | { kind: "class", negated: boolean, singles: Set<string>, ranges: Array<[string, string]> }} GlobAtom
 */

function hasRawGlobChars(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "*" || c === "?" || c === "[") return true;
  }
  return false;
}

/**
 * @param {string} s
 * @returns {GlobChar[]}
 */
function stringToGlobChars(s) {
  /** @type {GlobChar[]} */
  const out = [];
  for (let i = 0; i < s.length; i++) {
    out.push({ ch: s[i], quoted: false });
  }
  return out;
}

/**
 * @param {GlobChar[]} chars
 * @returns {GlobAtom[]}
 */
function compileGlobSegment(chars) {
  /** @type {GlobAtom[]} */
  const atoms = [];
  let i = 0;
  while (i < chars.length) {
    const { ch, quoted } = chars[i];
    if (!quoted && ch === "*") {
      if (atoms.length === 0 || atoms[atoms.length - 1].kind !== "star") {
        atoms.push({ kind: "star" });
      }
      i++;
      continue;
    }
    if (!quoted && ch === "?") {
      atoms.push({ kind: "any" });
      i++;
      continue;
    }
    if (!quoted && ch === "[") {
      let j = i + 1;
      let negated = false;
      if (j < chars.length && !chars[j].quoted && (chars[j].ch === "!" || chars[j].ch === "^")) {
        negated = true;
        j++;
      }
      // Allow literal `]` as first char of class
      let closeIdx = -1;
      for (let k = j; k < chars.length; k++) {
        if (k > j && !chars[k].quoted && chars[k].ch === "]") {
          closeIdx = k;
          break;
        }
      }
      if (closeIdx !== -1) {
        const singles = new Set();
        /** @type {Array<[string, string]>} */
        const ranges = [];
        let m = j;
        while (m < closeIdx) {
          if (m + 2 < closeIdx && !chars[m + 1].quoted && chars[m + 1].ch === "-") {
            const a = foldCase(chars[m].ch);
            const b = foldCase(chars[m + 2].ch);
            ranges.push(a <= b ? [a, b] : [b, a]);
            m += 3;
          } else {
            singles.add(foldCase(chars[m].ch));
            m++;
          }
        }
        atoms.push({ kind: "class", negated, singles, ranges });
        i = closeIdx + 1;
        continue;
      }
    }
    atoms.push({ kind: "lit", ch: foldCase(ch) });
    i++;
  }
  return atoms;
}

/**
 * @param {GlobAtom} atom
 * @param {string} ch
 */
function atomMatchesChar(atom, ch) {
  const c = foldCase(ch);
  if (atom.kind === "lit") return atom.ch === c;
  if (atom.kind === "any") return true;
  if (atom.kind === "class") {
    let hit = atom.singles.has(c);
    if (!hit) {
      for (let i = 0; i < atom.ranges.length; i++) {
        const [lo, hi] = atom.ranges[i];
        if (c >= lo && c <= hi) {
          hit = true;
          break;
        }
      }
    }
    return atom.negated ? !hit : hit;
  }
  return false;
}

/**
 * Iterative two-pointer glob segment matcher — zero regex, zero recursion.
 *
 * @param {GlobChar[]} segChars
 * @param {string} targetSeg
 * @param {boolean} allowLeadingDot
 */
function matchGlobSegment(segChars, targetSeg, allowLeadingDot) {
  if (targetSeg.startsWith(".") && !allowLeadingDot) {
    const first = segChars[0];
    if (!first || first.ch !== ".") {
      return false;
    }
  }
  const atoms = compileGlobSegment(segChars);
  let ai = 0;
  let ti = 0;
  let starAi = -1;
  let starTi = 0;

  while (ti < targetSeg.length) {
    if (ai < atoms.length && atoms[ai].kind !== "star" && atomMatchesChar(atoms[ai], targetSeg[ti])) {
      ai++;
      ti++;
    } else if (ai < atoms.length && atoms[ai].kind === "star") {
      starAi = ai;
      starTi = ti;
      ai++;
    } else if (starAi !== -1) {
      ai = starAi + 1;
      starTi++;
      ti = starTi;
    } else {
      return false;
    }
  }
  while (ai < atoms.length && atoms[ai].kind === "star") ai++;
  return ai === atoms.length;
}

function isGlobstarSegment(segChars) {
  return (
    segChars.length === 2 &&
    !segChars[0].quoted &&
    segChars[0].ch === "*" &&
    !segChars[1].quoted &&
    segChars[1].ch === "*"
  );
}

function segmentHasUnquotedGlob(segChars) {
  for (let i = 0; i < segChars.length; i++) {
    const { ch, quoted } = segChars[i];
    if (!quoted && (ch === "*" || ch === "?" || ch === "[")) return true;
  }
  return false;
}

/**
 * @param {GlobChar[]} globChars
 * @returns {{ root: string, segments: GlobChar[][] }}
 */
function splitGlobChars(globChars) {
  // Expand unquoted leading `~` if present
  let chars = globChars;
  if (
    chars.length >= 1 &&
    !chars[0].quoted &&
    chars[0].ch === "~" &&
    (chars.length === 1 || chars[1].ch === "/" || chars[1].ch === "\\")
  ) {
    try {
      const home = homedir();
      if (home) {
        /** @type {GlobChar[]} */
        const homeChars = [];
        for (let i = 0; i < home.length; i++) {
          homeChars.push({ ch: home[i], quoted: true });
        }
        chars = [...homeChars, ...chars.slice(1)];
      }
    } catch {
      // keep raw
    }
  }

  const normalized = chars.map((c) => ({ ch: c.ch === "\\" ? "/" : c.ch, quoted: c.quoted }));
  let root = "";
  let start = 0;

  if (
    normalized.length >= 3 &&
    isAsciiLetter(normalized[0].ch) &&
    normalized[1].ch === ":" &&
    normalized[2].ch === "/"
  ) {
    root = normalized[0].ch + ":/";
    start = 3;
  } else if (normalized.length >= 1 && normalized[0].ch === "/") {
    root = "/";
    start = 1;
  }

  /** @type {GlobChar[][]} */
  const segments = [];
  /** @type {GlobChar[]} */
  let cur = [];
  for (let i = start; i < normalized.length; i++) {
    if (normalized[i].ch === "/") {
      if (cur.length > 0) {
        segments.push(cur);
        cur = [];
      }
    } else {
      cur.push(normalized[i]);
    }
  }
  if (cur.length > 0) segments.push(cur);
  return { root, segments };
}

/**
 * Match segmented glob pattern against segmented target path using iterative two-pointer
 * `**` globstar matching (zero recursion, zero regex).
 *
 * @param {GlobChar[][]} patSegs
 * @param {string[]} targetSegs
 * @param {boolean} allowLeadingDot
 */
function matchGlobSegments(patSegs, targetSegs, allowLeadingDot) {
  let pi = 0;
  let ti = 0;
  let starPi = -1;
  let starTi = 0;

  while (ti < targetSegs.length) {
    if (pi < patSegs.length && isGlobstarSegment(patSegs[pi])) {
      starPi = pi;
      starTi = ti;
      pi++;
    } else if (pi < patSegs.length && matchGlobSegment(patSegs[pi], targetSegs[ti], allowLeadingDot)) {
      pi++;
      ti++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starTi++;
      ti = starTi;
    } else {
      return false;
    }
  }
  while (pi < patSegs.length && isGlobstarSegment(patSegs[pi])) pi++;
  return pi === patSegs.length;
}

/**
 * Match a glob pattern (with per-char quote tracking) against concrete protected file/dir
 * paths. Resolves the longest non-glob prefix via `resolveCanonicalPath` FIRST so patterns
 * like `workspace/link/../hooks/*` catch symlink + `..` + glob combinations!
 *
 * @param {GlobChar[]} globChars
 * @param {string} baseDir
 * @param {string} cwd
 * @param {string[]} targetFiles
 * @param {string[]} targetDirs
 * @param {boolean} includeDirs
 * @returns {string | null}
 */
function matchGlobAgainstTargets(globChars, baseDir, cwd, targetFiles, targetDirs, includeDirs) {
  const { root, segments } = splitGlobChars(globChars);
  if (segments.length === 0) return null;

  // Split at the FIRST segment containing an unquoted glob metacharacter.
  let firstGlobIdx = -1;
  for (let i = 0; i < segments.length; i++) {
    if (segmentHasUnquotedGlob(segments[i])) {
      firstGlobIdx = i;
      break;
    }
  }
  if (firstGlobIdx === -1) return null;

  const prefixSegs = segments.slice(0, firstGlobIdx).map((s) => s.map((c) => c.ch).join(""));
  const suffixSegs = segments.slice(firstGlobIdx);

  let prefixPath;
  if (root) {
    prefixPath = root + prefixSegs.join("/");
  } else if (prefixSegs.length > 0) {
    prefixPath = prefixSegs.join("/");
  } else {
    prefixPath = ".";
  }

  const resolvedPrefixRes = resolveCanonicalPath(prefixPath, baseDir || cwd);
  if (resolvedPrefixRes.loop) return ".claude/* (symlink loop)";
  const resolvedPrefix = resolvedPrefixRes.path || resolve(baseDir || cwd, prefixPath);
  const prefixParsed = parseRawPath(resolvedPrefix);

  const fullPatSegs = [
    ...prefixParsed.parts.map((s) => s.split("").map((ch) => ({ ch, quoted: true }))),
    ...suffixSegs,
  ];

  // Be conservative on leading dot when pattern has >= 2 wildcard/suffix segments (e.g. `*/hooks/*`,
  // `*laude/settings.json`) or when explicitly starting with `.`/`?`/`[` or targeting inside a dir.
  const firstGlobSeg = suffixSegs[0];
  const startsWithExplicitDot = firstGlobSeg.length > 0 && firstGlobSeg[0].ch === ".";
  const startsWithSingleWild = firstGlobSeg.length > 0 && !firstGlobSeg[0].quoted && (firstGlobSeg[0].ch === "?" || firstGlobSeg[0].ch === "[");
  const allowLeadingDot = startsWithExplicitDot || startsWithSingleWild || suffixSegs.length >= 2;

  const checkCandidate = (candPath, label) => {
    const cp = parseRawPath(candPath);
    if (foldCase(cp.root) !== foldCase(prefixParsed.root)) return null;
    if (matchGlobSegments(fullPatSegs, cp.parts, allowLeadingDot)) {
      return label;
    }
    // Also match when the glob hits a parent directory of a protected file (e.g. `.cl*ude/*` or `.claude/ho*`)
    if (includeDirs && !fullPatSegs.some(isGlobstarSegment) && cp.parts.length >= fullPatSegs.length) {
      if (matchGlobSegments(fullPatSegs, cp.parts.slice(0, fullPatSegs.length), allowLeadingDot)) {
        return label;
      }
    }
    return null;
  };

  for (const file of targetFiles) {
    const hit = checkCandidate(file, file);
    if (hit) return hit;
  }
  if (includeDirs) {
    for (const dir of targetDirs) {
      const hit = checkCandidate(dir, dir);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Public glob-path matcher for control files (used directly by tests and guards).
 *
 * @param {string} rawPattern
 * @param {string} cwd
 * @param {{ includeDirs?: boolean, baseDir?: string | null, globChars?: GlobChar[] }} [opts]
 * @returns {string | null}
 */
export function matchGlobPath(rawPattern, cwd, { includeDirs = false, baseDir = null, globChars = null } = {}) {
  const effectiveBase = baseDir || cwd || process.cwd();
  const chars = globChars || stringToGlobChars(String(rawPattern || ""));

  const fileTargets = [];
  const fileLabels = new Map();
  for (const rel of PROTECTED_CONTROL_FILES) {
    for (const abs of controlPathCandidates(cwd, rel)) {
      fileTargets.push(abs);
      fileLabels.set(abs, rel);
    }
  }
  // Also match any file pattern inside `.claude/hooks/*`
  for (const hooksDir of controlPathCandidates(cwd, ".claude/hooks")) {
    const sentinel = join(hooksDir, "pre-tool-use.mjs");
    if (!fileLabels.has(sentinel)) {
      fileTargets.push(sentinel);
      fileLabels.set(sentinel, ".claude/hooks/*");
    }
  }

  const dirTargets = [];
  const dirLabels = new Map();
  if (includeDirs) {
    for (const rel of PROTECTED_CONTROL_DIRS) {
      for (const abs of controlPathCandidates(cwd, rel)) {
        dirTargets.push(abs);
        dirLabels.set(abs, rel);
      }
    }
  }

  const { root, segments } = splitGlobChars(chars);
  if (segments.length === 0) return null;

  let firstGlobIdx = -1;
  for (let i = 0; i < segments.length; i++) {
    if (segmentHasUnquotedGlob(segments[i])) {
      firstGlobIdx = i;
      break;
    }
  }
  if (firstGlobIdx === -1) return null;

  const prefixSegs = segments.slice(0, firstGlobIdx).map((s) => s.map((c) => c.ch).join(""));
  const suffixSegs = segments.slice(firstGlobIdx);
  const prefixPath = root
    ? root + prefixSegs.join("/")
    : (prefixSegs.length > 0 ? prefixSegs.join("/") : ".");

  const resolvedPrefixRes = resolveCanonicalPath(prefixPath, effectiveBase);
  if (resolvedPrefixRes.loop) return ".claude/* (symlink loop)";
  const resolvedPrefix = resolvedPrefixRes.path || resolve(effectiveBase, prefixPath);
  const prefixParsed = parseRawPath(resolvedPrefix);

  const fullPatSegs = [
    ...prefixParsed.parts.map((s) => s.split("").map((ch) => ({ ch, quoted: true }))),
    ...suffixSegs,
  ];

  // Check if a glob hits a file inside `.claude/hooks/` directly (e.g. `.claude/hooks/foo*` or `.claude/hooks/*`)
  const firstGlobSeg = suffixSegs[0];
  const startsWithExplicitDot = firstGlobSeg.length > 0 && firstGlobSeg[0].ch === ".";
  const startsWithSingleWild = firstGlobSeg.length > 0 && !firstGlobSeg[0].quoted && (firstGlobSeg[0].ch === "?" || firstGlobSeg[0].ch === "[");
  const allowLeadingDot = startsWithExplicitDot || startsWithSingleWild || suffixSegs.length >= 2;

  for (const file of fileTargets) {
    const cp = parseRawPath(file);
    if (foldCase(cp.root) !== foldCase(prefixParsed.root)) continue;
    if (matchGlobSegments(fullPatSegs, cp.parts, allowLeadingDot)) {
      return fileLabels.get(file) || file;
    }
  }

  for (const treeRel of PROTECTED_CONTROL_TREES) {
    for (const treeDir of controlPathCandidates(cwd, treeRel)) {
      const tp = parseRawPath(treeDir);
      if (foldCase(tp.root) !== foldCase(prefixParsed.root)) continue;
      // Pattern like `.claude/hooks/*`, `.claude/role-os/*`, `node_modules/role-os/*`
      if (fullPatSegs.length > tp.parts.length) {
        if (matchGlobSegments(fullPatSegs.slice(0, tp.parts.length), tp.parts, true)) {
          return `${treeRel}/*`;
        }
      }
    }
  }

  // Basename glob check for protected runtime filenames (e.g. `**/conformance-con*.mjs`),
  // requiring the filename segment to explicitly reference `conformance` so generic globs
  // like `src/*.mjs` never false-positive.
  const lastSeg = suffixSegs[suffixSegs.length - 1];
  if (lastSeg) {
    const lastText = lastSeg.map((c) => c.ch).join("").toLowerCase();
    if (lastText.includes("conformance")) {
      for (const baseName of PROTECTED_BASENAMES) {
        if (matchGlobSegment(lastSeg, baseName, true)) {
          return `**/${baseName}`;
        }
      }
    }
  }

  if (includeDirs) {
    for (const dir of dirTargets) {
      const cp = parseRawPath(dir);
      if (foldCase(cp.root) !== foldCase(prefixParsed.root)) continue;
      if (matchGlobSegments(fullPatSegs, cp.parts, allowLeadingDot)) {
        return dirLabels.get(dir) || dir;
      }
    }
  }

  return null;
}

// ── Control-file path matching ───────────────────────────────────────────────

/**
 * Determine whether `rawPath` targets `.claude/role-os/capabilities.json`, handling relative,
 * `./`, `../`, Windows backslash, normalized, symlink + `..`, and globbed paths.
 */
export function targetsCapabilitiesManifest(rawPath, cwd, baseDir = null, token = null) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const trimmed = stripOuterQuotes(rawPath);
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

    const hasGlob = token ? token.hasUnquotedGlob : hasRawGlobChars(trimmed);
    if (hasGlob) {
      const hit = matchGlobAgainstTargets(
        token ? token.globChars : stringToGlobChars(trimmed),
        effectiveBase,
        cwd,
        manifestPaths,
        [],
        false,
      );
      if (hit) return true;
    }
  }
  return false;
}

/**
 * Determine whether `rawPath` targets any Role OS control file (hooks, settings, session state,
 * capability manifest, tool-contracts catalog, or Role OS `node_modules` runtime files) or, when
 * `includeDirs` is true, a protected control directory. When `matchAncestors` is true (used by
 * recursive `find -delete`/`find -exec`), also matches ancestors of protected control trees.
 * Resolves symlinks component-by-component BEFORE collapsing `..`, and evaluates globs.
 *
 * Returns the matched canonical control target string, or null if not protected.
 */
export function matchProtectedControlPath(rawPath, cwd, { includeDirs = false, matchAncestors = false, baseDir = null, token = null } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const trimmed = stripOuterQuotes(rawPath);
  if (!trimmed) return null;

  if (targetsCapabilitiesManifest(trimmed, cwd, baseDir, token)) {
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
    for (const treeRel of PROTECTED_CONTROL_TREES) {
      const lowerTree = treeRel.toLowerCase();
      if (lowerPosix.startsWith(lowerTree + "/") || lowerPosix.includes("/" + lowerTree + "/")) {
        return `${treeRel}/*`;
      }
    }
    const lastSlash = lowerPosix.lastIndexOf("/");
    const baseName = lastSlash >= 0 ? lowerPosix.slice(lastSlash + 1) : lowerPosix;
    if (PROTECTED_BASENAMES.has(baseName)) {
      return `**/${baseName}`;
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
    const hasGlob = token ? token.hasUnquotedGlob : hasRawGlobChars(trimmed);
    if (hasGlob) {
      const globHit = matchGlobPath(trimmed, cwd, {
        includeDirs,
        baseDir: effectiveBase,
        globChars: token ? token.globChars : null,
      });
      if (globHit) return globHit;
    }

    const resolvedTarget = resolve(effectiveBase, trimmed);
    const canonicalRes = resolveCanonicalPath(trimmed, effectiveBase);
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
      for (const treeRel of PROTECTED_CONTROL_TREES) {
        for (const treeDirAbs of controlPathCandidates(cwd, treeRel)) {
          if (isInsideDir(target, treeDirAbs)) {
            if (!samePath(target, treeDirAbs)) return `${treeRel}/*`;
            if (includeDirs) return treeRel;
          }
          if (matchAncestors && isInsideDir(treeDirAbs, target)) {
            return treeRel;
          }
        }
      }
      if (includeDirs || matchAncestors) {
        for (const dirRel of PROTECTED_CONTROL_DIRS) {
          for (const dirAbs of controlPathCandidates(cwd, dirRel)) {
            if (includeDirs && samePath(target, dirAbs)) return dirRel;
            if (matchAncestors && isInsideDir(dirAbs, target)) return dirRel;
          }
        }
      }
    }
  }

  return null;
}

// ── Linear-time POSIX shell tokenizer (zero regex backtracking) ──────────────

/**
 * @typedef {{
 *   value: string,
 *   raw: string,
 *   globChars: GlobChar[],
 *   hasUnquotedGlob: boolean,
 *   hasCommandSubst: boolean,
 *   hasIndirectVar: boolean,
 *   hasBraceOverflow?: boolean,
 *   braceGroupId?: number,
 *   isProcSubst?: "<(" | ">(",
 *   substitutions: string[],
 *   usedVars: string[],
 *   isOperator?: boolean,
 *   op?: string,
 * }} Token
 */

/**
 * @typedef {{
 *   tokens: Token[],
 *   assignments: Array<{ name: string, value: string, append: boolean, tainted: boolean, substitutions: string[] }>,
 *   commandTokens: Token[],
 *   redirTargets: Token[],
 *   redirInTargets: Array<{ op: string, token: Token | null }>,
 *   hasRedirOut: boolean,
 *   hasRedirIn: boolean,
 *   subshellDepth: number,
 * }} ShellSegment
 */

function seedShellVars() {
  const vars = new Map();
  try {
    const home = homedir();
    if (home) vars.set("HOME", home);
  } catch {
    // ignore
  }
  if (typeof process.env.HOME === "string" && process.env.HOME) {
    vars.set("HOME", process.env.HOME);
  }
  try {
    const td = tmpdir();
    if (td) {
      vars.set("TMPDIR", td);
      vars.set("TEMP", td);
      vars.set("TMP", td);
    }
  } catch {
    // ignore
  }
  if (typeof process.env.TMPDIR === "string" && process.env.TMPDIR) vars.set("TMPDIR", process.env.TMPDIR);
  if (typeof process.env.TEMP === "string" && process.env.TEMP) vars.set("TEMP", process.env.TEMP);
  if (typeof process.env.TMP === "string" && process.env.TMP) vars.set("TMP", process.env.TMP);
  if (typeof process.env.ROLEOS_STATE_KEY_DIR === "string" && process.env.ROLEOS_STATE_KEY_DIR) {
    vars.set("ROLEOS_STATE_KEY_DIR", process.env.ROLEOS_STATE_KEY_DIR);
  }
  return vars;
}

function isHexDigit(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isOctalDigit(ch) {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 55;
}

/**
 * Decode an ANSI-C quoted string `$'...'` starting right after `$'`.
 * Supports standard POSIX/Bash escapes: \\ \' \" \? \a \b \e \E \f \n \r \t \v
 * \xHH, \uHHHH, \UHHHHHHHH, \NNN octal, and \cX control chars.
 *
 * @param {string} src
 * @param {number} start
 * @returns {{ decoded: string, nextIndex: number }}
 */
function readAnsiCQuote(src, start) {
  let i = start;
  let decoded = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'") {
      return { decoded, nextIndex: i + 1 };
    }
    if (ch === "\\" && i + 1 < src.length) {
      const nxt = src[i + 1];
      if (nxt === "\\" || nxt === "'" || nxt === '"' || nxt === "?") {
        decoded += nxt;
        i += 2;
        continue;
      }
      if (nxt === "a") { decoded += "\x07"; i += 2; continue; }
      if (nxt === "b") { decoded += "\b"; i += 2; continue; }
      if (nxt === "e" || nxt === "E") { decoded += "\x1b"; i += 2; continue; }
      if (nxt === "f") { decoded += "\f"; i += 2; continue; }
      if (nxt === "n") { decoded += "\n"; i += 2; continue; }
      if (nxt === "r") { decoded += "\r"; i += 2; continue; }
      if (nxt === "t") { decoded += "\t"; i += 2; continue; }
      if (nxt === "v") { decoded += "\v"; i += 2; continue; }
      if (nxt === "x") {
        let j = i + 2;
        while (j < src.length && j < i + 4 && isHexDigit(src[j])) j++;
        if (j > i + 2) {
          decoded += String.fromCharCode(parseInt(src.slice(i + 2, j), 16));
          i = j;
          continue;
        }
        decoded += "\\x";
        i += 2;
        continue;
      }
      if (nxt === "u" || nxt === "U") {
        const maxDigits = nxt === "u" ? 4 : 8;
        let j = i + 2;
        while (j < src.length && j < i + 2 + maxDigits && isHexDigit(src[j])) j++;
        if (j > i + 2) {
          const cp = parseInt(src.slice(i + 2, j), 16);
          decoded += cp <= 0x10ffff ? String.fromCodePoint(cp) : "\uFFFD";
          i = j;
          continue;
        }
        decoded += "\\" + nxt;
        i += 2;
        continue;
      }
      if (isOctalDigit(nxt)) {
        let j = i + 1;
        while (j < src.length && j < i + 4 && isOctalDigit(src[j])) j++;
        decoded += String.fromCharCode(parseInt(src.slice(i + 1, j), 8) & 0xff);
        i = j;
        continue;
      }
      if (nxt === "c" && i + 2 < src.length) {
        if (src[i + 2] === "\\" && i + 3 < src.length && src[i + 3] === "\\") {
          decoded += "\x1c";
          i += 4;
          continue;
        }
        const cc = src[i + 2];
        decoded += cc === "?" ? "\x7f" : String.fromCharCode(cc.toUpperCase().charCodeAt(0) ^ 64);
        i += 3;
        continue;
      }
      decoded += "\\" + nxt;
      i += 2;
      continue;
    }
    decoded += ch;
    i++;
  }
  return { decoded, nextIndex: src.length };
}

/**
 * Read a balanced `$(...)` command substitution (or `<(...)`/`>(...)`) starting right after `(`.
 * Returns `{ inner, nextIndex }`.
 *
 * @param {string} src
 * @param {number} start
 */
function readDollarParen(src, start) {
  let i = start;
  let depth = 1;
  let quote = "";
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      i++;
      continue;
    }
    if (quote === "$'") {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === "'") quote = "";
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      i++;
      continue;
    }
    if (ch === "$" && src[i + 1] === "'") {
      quote = "$'";
      i += 2;
      continue;
    }
    if (ch === "$" && src[i + 1] === '"') {
      quote = '"';
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return { inner: src.slice(start, i), nextIndex: i + 1 };
      }
    }
    i++;
  }
  return { inner: src.slice(start), nextIndex: src.length };
}

/**
 * Read a backtick `` `...` `` command substitution starting right after the opening backtick.
 *
 * @param {string} src
 * @param {number} start
 */
function readBacktick(src, start) {
  let i = start;
  let inner = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      const nxt = src[i + 1];
      if (nxt === "`" || nxt === "\\" || nxt === "$") {
        inner += nxt;
        i += 2;
        continue;
      }
    }
    if (ch === "`") {
      return { inner, nextIndex: i + 1 };
    }
    inner += ch;
    i++;
  }
  return { inner, nextIndex: src.length };
}

/**
 * Expand and unquote the word operand inside `${VAR:-word}`, `${VAR:=word}`, `${VAR:+word}`, etc.
 * Handles `'...'`, `"..."`, `$'...'`, `$"..."`, backslash escapes, nested `$VAR`/`${...}`,
 * and command substitutions.
 *
 * @param {string} word
 * @param {boolean} inDoubleQuote
 * @param {Map<string, string>} vars
 * @param {Set<string>} taintedVars
 * @param {number} depth
 */
function expandParamWord(word, inDoubleQuote, vars, taintedVars, depth) {
  /** @type {GlobChar[]} */
  const globChars = [];
  let value = "";
  let hasUnquotedGlob = false;
  let hasCommandSubst = false;
  let hasIndirectVar = false;
  /** @type {string[]} */
  const substitutions = [];
  /** @type {string[]} */
  const usedVars = [];

  const append = (text, quoted) => {
    value += text;
    for (let k = 0; k < text.length; k++) {
      const ch = text[k];
      globChars.push({ ch, quoted });
      if (!quoted && (ch === "*" || ch === "?" || ch === "[")) {
        hasUnquotedGlob = true;
      }
    }
  };

  if (depth > MAX_PARAM_DEPTH) {
    append(word, inDoubleQuote);
    return { value, globChars, hasUnquotedGlob, hasCommandSubst: true, hasIndirectVar: true, substitutions, usedVars };
  }

  let i = 0;
  while (i < word.length) {
    const c = word[i];

    // ANSI-C quoting `$'...'` inside unquoted parameter word
    if (!inDoubleQuote && c === "$" && word[i + 1] === "'") {
      const ansi = readAnsiCQuote(word, i + 2);
      append(ansi.decoded, true);
      i = ansi.nextIndex;
      continue;
    }

    // Locale quoting `$"..."` inside unquoted parameter word
    if (!inDoubleQuote && c === "$" && word[i + 1] === '"') {
      i += 1;
      continue;
    }

    // Single-quoted literal span (outside outer double quotes)
    if (!inDoubleQuote && c === "'") {
      i++;
      while (i < word.length && word[i] !== "'") {
        append(word[i], true);
        i++;
      }
      if (i < word.length && word[i] === "'") i++;
      continue;
    }

    // Double-quoted span (Bash strips inner `"..."` both unquoted and inside `"${V:-"x"}"`)
    if (c === '"') {
      i++;
      while (i < word.length && word[i] !== '"') {
        const dc = word[i];
        if (dc === "\\" && i + 1 < word.length) {
          const dn = word[i + 1];
          if (dn === '"' || dn === "\\" || dn === "$" || dn === "`") {
            append(dn, true);
            i += 2;
            continue;
          }
          append(dc, true);
          append(dn, true);
          i += 2;
          continue;
        }
        if (dc === "$" && word[i + 1] === "(") {
          const sub = readDollarParen(word, i + 2);
          hasCommandSubst = true;
          substitutions.push(sub.inner);
          append("$(" + sub.inner + ")", true);
          i = sub.nextIndex;
          continue;
        }
        if (dc === "`") {
          const sub = readBacktick(word, i + 1);
          hasCommandSubst = true;
          substitutions.push(sub.inner);
          append("`" + sub.inner + "`", true);
          i = sub.nextIndex;
          continue;
        }
        if (dc === "$") {
          const v = readDollarVar(word, i, vars, taintedVars, true, depth + 1);
          if (v) {
            if (v.name) usedVars.push(v.name);
            if (v.usedVars) usedVars.push(...v.usedVars);
            if (v.substitutions) substitutions.push(...v.substitutions);
            if (v.indirect) hasIndirectVar = true;
            if (v.tainted) hasCommandSubst = true;
            append(v.expanded, true);
            i = v.nextIndex;
            continue;
          }
        }
        append(dc, true);
        i++;
      }
      if (i < word.length && word[i] === '"') i++;
      continue;
    }

    // Backslash escape
    if (c === "\\" && i + 1 < word.length) {
      append(word[i + 1], true);
      i += 2;
      continue;
    }

    // Command substitution
    if (c === "$" && word[i + 1] === "(") {
      const sub = readDollarParen(word, i + 2);
      hasCommandSubst = true;
      substitutions.push(sub.inner);
      append("$(" + sub.inner + ")", true);
      i = sub.nextIndex;
      continue;
    }
    if (c === "`") {
      const sub = readBacktick(word, i + 1);
      hasCommandSubst = true;
      substitutions.push(sub.inner);
      append("`" + sub.inner + "`", true);
      i = sub.nextIndex;
      continue;
    }

    // Nested variable expansion
    if (c === "$") {
      const v = readDollarVar(word, i, vars, taintedVars, inDoubleQuote, depth + 1);
      if (v) {
        if (v.name) usedVars.push(v.name);
        if (v.usedVars) usedVars.push(...v.usedVars);
        if (v.substitutions) substitutions.push(...v.substitutions);
        if (v.indirect) hasIndirectVar = true;
        if (v.tainted) hasCommandSubst = true;
        if (v.globChars && !inDoubleQuote) {
          for (const gc of v.globChars) {
            value += gc.ch;
            globChars.push(gc);
            if (!gc.quoted && (gc.ch === "*" || gc.ch === "?" || gc.ch === "[")) {
              hasUnquotedGlob = true;
            }
          }
        } else {
          append(v.expanded, inDoubleQuote);
        }
        i = v.nextIndex;
        continue;
      }
    }

    append(c, inDoubleQuote);
    i++;
  }

  return { value, globChars, hasUnquotedGlob, hasCommandSubst, hasIndirectVar, substitutions, usedVars };
}

/**
 * Scan `${...}` body starting right after `${` while honoring quotes (`'`, `"`, `$'...'`,
 * `$"..."`), escapes, nested `${...}`, and `$(...)`.
 *
 * @param {string} src
 * @param {number} start
 */
function findClosingParamBrace(src, start) {
  let i = start;
  let depth = 1;
  let quote = "";
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      i++;
      continue;
    }
    if (quote === "$'") {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === "'") quote = "";
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "$" && src[i + 1] === "(") {
        i = readDollarParen(src, i + 2).nextIndex;
        continue;
      } else if (ch === "`") {
        i = readBacktick(src, i + 1).nextIndex;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "$" && src[i + 1] === "'") {
      quote = "$'";
      i += 2;
      continue;
    }
    if (ch === "$" && src[i + 1] === '"') {
      quote = '"';
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "$" && src[i + 1] === "(") {
      i = readDollarParen(src, i + 2).nextIndex;
      continue;
    }
    if (ch === "`") {
      i = readBacktick(src, i + 1).nextIndex;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) break;
    }
    i++;
  }
  return i;
}

/**
 * Parse a `$VAR` / `${...}` reference starting at `$`.
 * Supports quoted parameter defaults/alternates/assignments (`${VAR:-"val"}`,
 * `${VAR:="val"}`, `${VAR:+"val"}`, `${VAR:-'val'}`, `${VAR:-$'val'}`, `${VAR:-$"val"}`)
 * as well as positional parameters (`$1`..`$9`, `$@`, `$*`) when bound in `vars`.
 *
 * @param {string} src
 * @param {number} pos
 * @param {Map<string, string>} vars
 * @param {Set<string>} taintedVars
 * @param {boolean} [inDoubleQuote]
 * @param {number} [depth]
 */
function readDollarVar(src, pos, vars, taintedVars, inDoubleQuote = false, depth = 0) {
  const next = src[pos + 1];
  if (!next) return null;

  if (next === "{") {
    const closeIdx = findClosingParamBrace(src, pos + 2);
    const body = src.slice(pos + 2, closeIdx);
    const nextIndex = closeIdx < src.length ? closeIdx + 1 : src.length;
    const raw = src.slice(pos, nextIndex);

    if (body.startsWith("!")) {
      return { expanded: raw, name: body.slice(1), indirect: true, tainted: true, nextIndex, raw };
    }

    // Support `${1}`, `${@}`, `${*}` positional parameters and normal variable names
    let nameEnd = 0;
    if (body.length > 0 && (body[0] === "@" || body[0] === "*")) {
      nameEnd = 1;
    } else if (body.length > 0 && isAsciiDigit(body[0])) {
      while (nameEnd < body.length && isAsciiDigit(body[nameEnd])) nameEnd++;
    } else {
      while (nameEnd < body.length && isVarNameChar(body[nameEnd])) nameEnd++;
    }
    const name = body.slice(0, nameEnd);
    const rest = body.slice(nameEnd);

    if (name && rest === "") {
      const val = vars.has(name) ? vars.get(name) : "";
      return { expanded: val, name, indirect: false, tainted: taintedVars.has(name), nextIndex, raw };
    }

    // Support `${VAR:-word}`, `${VAR-word}`, `${VAR:=word}`, `${VAR=word}`,
    // `${VAR:+word}`, `${VAR+word}`, `${VAR:?word}`, `${VAR?word}` with full unquoting.
    const colon = rest.startsWith(":");
    const opChar = colon ? rest[1] : rest[0];
    if (name && (opChar === "-" || opChar === "=" || opChar === "+" || opChar === "?")) {
      const opLen = colon ? 2 : 1;
      const wordRaw = rest.slice(opLen);
      const wordExp = expandParamWord(wordRaw, inDoubleQuote, vars, taintedVars, depth + 1);
      const isSet = vars.has(name);
      const curVal = isSet ? vars.get(name) : "";
      const isNonEmpty = isSet && Boolean(curVal);

      if (opChar === "-" || opChar === "=") {
        const useVar = colon ? isNonEmpty : isSet;
        if (useVar) {
          return {
            expanded: curVal,
            name,
            indirect: false,
            tainted: taintedVars.has(name),
            nextIndex,
            raw,
          };
        }
        if (opChar === "=") {
          vars.set(name, wordExp.value);
          if (wordExp.hasCommandSubst || wordExp.hasIndirectVar) taintedVars.add(name);
          else taintedVars.delete(name);
        }
        return {
          expanded: wordExp.value,
          globChars: wordExp.globChars,
          name,
          indirect: wordExp.hasIndirectVar,
          tainted: taintedVars.has(name) || wordExp.hasCommandSubst,
          substitutions: wordExp.substitutions,
          usedVars: wordExp.usedVars,
          nextIndex,
          raw,
        };
      }

      if (opChar === "+") {
        // If explicitly known to be empty (and `:+`), alternate is inactive; if set OR unknown
        // ambient env var (e.g. `${PATH:+"push"}`), conservatively evaluate the alternate word!
        const active = isSet ? (colon ? isNonEmpty : true) : true;
        if (!active) {
          return { expanded: "", name, indirect: false, tainted: taintedVars.has(name), nextIndex, raw };
        }
        return {
          expanded: wordExp.value,
          globChars: wordExp.globChars,
          name,
          indirect: wordExp.hasIndirectVar,
          tainted: taintedVars.has(name) || wordExp.hasCommandSubst,
          substitutions: wordExp.substitutions,
          usedVars: wordExp.usedVars,
          nextIndex,
          raw,
        };
      }

      // `:?` / `?`
      return {
        expanded: curVal,
        name,
        indirect: wordExp.hasIndirectVar,
        tainted: taintedVars.has(name) || wordExp.hasCommandSubst,
        substitutions: wordExp.substitutions,
        usedVars: wordExp.usedVars,
        nextIndex,
        raw,
      };
    }

    // Complex parameter expansions (e.g. `${VAR/a/b}`, `${VAR@Q}`, `${VAR:0:2}`)
    if (name) {
      const val = vars.has(name) ? vars.get(name) : raw;
      return { expanded: val, name, indirect: true, tainted: true, nextIndex, raw };
    }
    return { expanded: raw, name: "", indirect: true, tainted: true, nextIndex, raw };
  }

  // Positional parameters `$0`..`$9`, `$@`, `$*` when bound in vars
  if (isAsciiDigit(next) || next === "@" || next === "*") {
    const name = next;
    const raw = src.slice(pos, pos + 2);
    const val = vars.has(name) ? vars.get(name) : "";
    return { expanded: val, name, indirect: false, tainted: taintedVars.has(name), nextIndex: pos + 2, raw };
  }

  if (isVarNameStart(next)) {
    let i = pos + 2;
    while (i < src.length && isVarNameChar(src[i])) i++;
    const name = src.slice(pos + 1, i);
    const raw = src.slice(pos, i);
    const val = vars.has(name) ? vars.get(name) : "";
    return { expanded: val, name, indirect: false, tainted: taintedVars.has(name), nextIndex: i, raw };
  }

  return null;
}

// ── Bounded Bash brace expansion (`{a,b}`, `{a..c}`, nested) ─────────────────

function findMatchingBraceMeta(chars, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < chars.length; i++) {
    if (chars[i].braceMeta === "{") depth++;
    else if (chars[i].braceMeta === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelBraceCommas(innerChars) {
  /** @type {GlobChar[][]} */
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < innerChars.length; i++) {
    const m = innerChars[i].braceMeta;
    if (m === "{") depth++;
    else if (m === "}") depth--;
    else if (m === "," && depth === 0) {
      parts.push(innerChars.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(innerChars.slice(start));
  return parts;
}

function parseBraceSequence(innerChars) {
  if (innerChars.length < 4) return null;
  for (let i = 0; i < innerChars.length; i++) {
    if (innerChars[i].quoted) return null;
  }
  const text = innerChars.map((c) => c.ch).join("");
  const parts = text.split("..");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [startStr, endStr, stepStr] = parts;
  if (stepStr !== undefined && !/^-?\d+$/.test(stepStr)) return null;

  const rawStep = stepStr !== undefined ? Math.abs(parseInt(stepStr, 10)) : 1;
  const step = rawStep === 0 ? 1 : rawStep;

  // Integer sequence: `{1..5}`, `{01..05}`, `{5..1..2}`
  if (/^-?\d+$/.test(startStr) && /^-?\d+$/.test(endStr)) {
    const start = parseInt(startStr, 10);
    const end = parseInt(endStr, 10);
    const padWidth =
      ((startStr.startsWith("0") && startStr.length > 1) ||
        (startStr.startsWith("-0") && startStr.length > 2) ||
        (endStr.startsWith("0") && endStr.length > 1) ||
        (endStr.startsWith("-0") && endStr.length > 2))
        ? Math.max(startStr.length, endStr.length)
        : 0;
    const delta = start <= end ? step : -step;
    const total = Math.floor(Math.abs(end - start) / step) + 1;
    const overflow = total > MAX_BRACE_EXPANSIONS;
    const limit = Math.min(total, MAX_BRACE_EXPANSIONS);
    /** @type {GlobChar[][]} */
    const variants = [];
    for (let k = 0; k < limit; k++) {
      const num = start + k * delta;
      let s = String(num);
      if (padWidth > 0) {
        if (num < 0) s = "-" + String(Math.abs(num)).padStart(padWidth - 1, "0");
        else s = s.padStart(padWidth, "0");
      }
      variants.push(stringToGlobChars(s));
    }
    return { variants, overflow };
  }

  // Single ASCII letter sequence: `{a..e}`, `{r..t}`, `{Z..A..2}`
  if (
    startStr.length === 1 &&
    endStr.length === 1 &&
    isAsciiLetter(startStr[0]) &&
    isAsciiLetter(endStr[0])
  ) {
    const startCode = startStr.charCodeAt(0);
    const endCode = endStr.charCodeAt(0);
    const delta = startCode <= endCode ? step : -step;
    const total = Math.floor(Math.abs(endCode - startCode) / step) + 1;
    const overflow = total > MAX_BRACE_EXPANSIONS;
    const limit = Math.min(total, MAX_BRACE_EXPANSIONS);
    /** @type {GlobChar[][]} */
    const variants = [];
    for (let k = 0; k < limit; k++) {
      variants.push([{ ch: String.fromCharCode(startCode + k * delta), quoted: false }]);
    }
    return { variants, overflow };
  }

  return null;
}

/**
 * Expand unquoted Bash brace expressions (`{a,b}`, `{a..c}`, `{1..5}`, nested) within a
 * tokenized word while preserving per-character quote flags. Bounded by `MAX_BRACE_EXPANSIONS`
 * and `MAX_BRACE_DEPTH`; reports `overflow: true` so security guards fail closed.
 *
 * @param {GlobChar[]} chars
 * @param {number} [depth]
 * @returns {{ variants: GlobChar[][], overflow: boolean }}
 */
function expandBraceWord(chars, depth = 0) {
  let openIdx = -1;
  let closeIdx = -1;
  /** @type {GlobChar[][] | null} */
  let commaBranches = null;
  /** @type {{ variants: GlobChar[][], overflow: boolean } | null} */
  let seqRes = null;

  for (let i = 0; i < chars.length; i++) {
    if (chars[i].braceMeta !== "{") continue;
    const cIdx = findMatchingBraceMeta(chars, i);
    if (cIdx === -1) continue;
    const inner = chars.slice(i + 1, cIdx);
    const branches = splitTopLevelBraceCommas(inner);
    if (branches.length >= 2) {
      openIdx = i;
      closeIdx = cIdx;
      commaBranches = branches;
      break;
    }
    const seq = parseBraceSequence(inner);
    if (seq) {
      openIdx = i;
      closeIdx = cIdx;
      seqRes = seq;
      break;
    }
  }

  if (openIdx === -1) {
    return { variants: [chars], overflow: false };
  }
  if (depth >= MAX_BRACE_DEPTH) {
    return { variants: [chars], overflow: true };
  }

  const prefix = chars.slice(0, openIdx);
  const suffix = chars.slice(closeIdx + 1);
  let overflow = false;
  /** @type {GlobChar[][]} */
  const middleVariants = [];

  if (commaBranches) {
    for (const branch of commaBranches) {
      const sub = expandBraceWord(branch, depth + 1);
      if (sub.overflow) overflow = true;
      for (const v of sub.variants) {
        if (middleVariants.length >= MAX_BRACE_EXPANSIONS) {
          overflow = true;
          break;
        }
        middleVariants.push(v);
      }
      if (middleVariants.length >= MAX_BRACE_EXPANSIONS) break;
    }
  } else if (seqRes) {
    if (seqRes.overflow) overflow = true;
    middleVariants.push(...seqRes.variants);
  }

  const suffixRes = expandBraceWord(suffix, depth);
  if (suffixRes.overflow) overflow = true;

  /** @type {GlobChar[][]} */
  const out = [];
  for (const mid of middleVariants) {
    for (const suf of suffixRes.variants) {
      if (out.length >= MAX_BRACE_EXPANSIONS) {
        overflow = true;
        return { variants: out, overflow };
      }
      out.push([...prefix, ...mid, ...suf]);
    }
  }
  return { variants: out.length > 0 ? out : [chars], overflow };
}

/**
 * Single-pass linear-time POSIX shell tokenizer.
 * Produces raw tokens including operators so `parseShellCommands` can track segments,
 * redirections, variable assignments, and subshells accurately.
 * Supports ANSI-C quoting (`$'...'`), locale quoting (`$"..."`), brace expansion
 * (`{a,b}`, `{a..c}`), quoted parameter defaults (`${VAR:-"val"}`), and process
 * substitutions (`<(...)`, `>(...)`).
 *
 * @param {string} command
 * @param {Map<string, string>} [vars]
 * @param {Set<string>} [taintedVars]
 * @returns {Token[]}
 */
export function tokenizeShell(command, vars = seedShellVars(), taintedVars = new Set()) {
  const src = String(command || "");
  /** @type {Token[]} */
  const tokens = [];
  let i = 0;
  let nextBraceGroupId = 1;

  while (i < src.length) {
    const ch = src[i];

    // Skip line continuations outside quotes
    if (ch === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (ch === "\\" && src[i + 1] === "\r" && src[i + 2] === "\n") {
      i += 3;
      continue;
    }

    // Whitespace (except newline, which is a command separator)
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // Comment starting a new word
    if (ch === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }

    // Operators & separators
    if (ch === "\n" || ch === ";" || ch === "(" || ch === ")") {
      tokens.push({
        value: ch,
        raw: ch,
        globChars: [],
        hasUnquotedGlob: false,
        hasCommandSubst: false,
        hasIndirectVar: false,
        substitutions: [],
        usedVars: [],
        isOperator: true,
        op: ch,
      });
      i++;
      continue;
    }

    if (ch === "&" || ch === "|") {
      const two = src.slice(i, i + 2);
      const three = src.slice(i, i + 3);
      let op = ch;
      if (three === "&>>") op = "&>>";
      else if (two === "&&" || two === "||" || two === "|&" || two === "&>") op = two;
      tokens.push({
        value: op,
        raw: op,
        globChars: [],
        hasUnquotedGlob: false,
        hasCommandSubst: false,
        hasIndirectVar: false,
        substitutions: [],
        usedVars: [],
        isOperator: true,
        op,
      });
      i += op.length;
      continue;
    }

    // Process substitution `<(...)` and `>(...)`
    if ((ch === "<" || ch === ">") && src[i + 1] === "(") {
      const sub = readDollarParen(src, i + 2);
      const kind = ch === "<" ? "<(" : ">(";
      const raw = src.slice(i, sub.nextIndex);
      tokens.push({
        value: raw,
        raw,
        globChars: stringToGlobChars(raw).map((g) => ({ ...g, quoted: true })),
        hasUnquotedGlob: false,
        hasCommandSubst: true,
        hasIndirectVar: false,
        isProcSubst: kind,
        substitutions: [sub.inner],
        usedVars: [],
      });
      i = sub.nextIndex;
      continue;
    }

    // Optional fd digit prefix immediately before `<` or `>` (e.g. `2>`, `1>>`, `0<`)
    if (isAsciiDigit(ch) && (src[i + 1] === ">" || src[i + 1] === "<")) {
      const redirStart = i;
      i++;
      let op = src[i];
      const rem3 = src.slice(i, i + 3);
      const rem2 = src.slice(i, i + 2);
      if (rem3 === "<<<" || rem3 === "<<-") op = rem3;
      else if (rem2 === ">>" || rem2 === ">|" || rem2 === "<>" || rem2 === "<<") op = rem2;
      i += op.length;
      const raw = src.slice(redirStart, i);
      tokens.push({
        value: raw,
        raw,
        globChars: [],
        hasUnquotedGlob: false,
        hasCommandSubst: false,
        hasIndirectVar: false,
        substitutions: [],
        usedVars: [],
        isOperator: true,
        op,
      });
      continue;
    }

    if (ch === ">" || ch === "<") {
      let op = ch;
      const rem3 = src.slice(i, i + 3);
      const rem2 = src.slice(i, i + 2);
      if (rem3 === "<<<" || rem3 === "<<-") op = rem3;
      else if (rem2 === ">>" || rem2 === ">|" || rem2 === "<>" || rem2 === "<<") op = rem2;
      tokens.push({
        value: op,
        raw: op,
        globChars: [],
        hasUnquotedGlob: false,
        hasCommandSubst: false,
        hasIndirectVar: false,
        substitutions: [],
        usedVars: [],
        isOperator: true,
        op,
      });
      i += op.length;
      continue;
    }

    // Word token (supports intra-word quote concatenation, ANSI-C/locale quoting,
    // escapes, vars, quoted parameter defaults, substitutions, and brace expansion)
    const wordStart = i;
    let value = "";
    /** @type {GlobChar[]} */
    const globChars = [];
    let hasUnquotedGlob = false;
    let hasCommandSubst = false;
    let hasIndirectVar = false;
    let hasBraceMeta = false;
    /** @type {string[]} */
    const substitutions = [];
    /** @type {string[]} */
    const usedVars = [];

    const appendText = (text, quoted, markBrace = false) => {
      value += text;
      for (let k = 0; k < text.length; k++) {
        const c = text[k];
        /** @type {GlobChar} */
        const gc = { ch: c, quoted };
        if (markBrace && !quoted && (c === "{" || c === "," || c === "}")) {
          gc.braceMeta = c;
          hasBraceMeta = true;
        }
        globChars.push(gc);
        if (!quoted && (c === "*" || c === "?" || c === "[")) {
          hasUnquotedGlob = true;
        }
      }
    };

    const appendGlobChars = (gcs) => {
      for (let k = 0; k < gcs.length; k++) {
        const gc = gcs[k];
        value += gc.ch;
        globChars.push({ ch: gc.ch, quoted: gc.quoted });
        if (!gc.quoted && (gc.ch === "*" || gc.ch === "?" || gc.ch === "[")) {
          hasUnquotedGlob = true;
        }
      }
    };

    while (i < src.length) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === ">" || c === "<") {
        break;
      }

      // Line continuation
      if (c === "\\" && src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (c === "\\" && src[i + 1] === "\r" && src[i + 2] === "\n") {
        i += 3;
        continue;
      }

      // Backslash escape outside quotes
      if (c === "\\" && i + 1 < src.length) {
        appendText(src[i + 1], true);
        i += 2;
        continue;
      }

      // ANSI-C quoting `$'...'`
      if (c === "$" && src[i + 1] === "'") {
        const ansi = readAnsiCQuote(src, i + 2);
        appendText(ansi.decoded, true);
        i = ansi.nextIndex;
        continue;
      }

      // Locale quoting `$"..."` (equivalent to double-quoted string)
      if (c === "$" && src[i + 1] === '"') {
        i += 1;
        continue;
      }

      // Single-quoted literal span
      if (c === "'") {
        i++;
        while (i < src.length && src[i] !== "'") {
          appendText(src[i], true);
          i++;
        }
        if (i < src.length && src[i] === "'") i++;
        continue;
      }

      // Double-quoted span
      if (c === '"') {
        i++;
        while (i < src.length && src[i] !== '"') {
          const dc = src[i];
          if (dc === "\\" && i + 1 < src.length) {
            const dn = src[i + 1];
            if (dn === "\n") {
              i += 2;
              continue;
            }
            if (dn === "\r" && src[i + 2] === "\n") {
              i += 3;
              continue;
            }
            if (dn === '"' || dn === "\\" || dn === "$" || dn === "`") {
              appendText(dn, true);
              i += 2;
              continue;
            }
            appendText(dc, true);
            appendText(dn, true);
            i += 2;
            continue;
          }
          if (dc === "$" && src[i + 1] === "(") {
            const sub = readDollarParen(src, i + 2);
            hasCommandSubst = true;
            substitutions.push(sub.inner);
            appendText("$(" + sub.inner + ")", true);
            i = sub.nextIndex;
            continue;
          }
          if (dc === "`") {
            const sub = readBacktick(src, i + 1);
            hasCommandSubst = true;
            substitutions.push(sub.inner);
            appendText("`" + sub.inner + "`", true);
            i = sub.nextIndex;
            continue;
          }
          if (dc === "$") {
            const v = readDollarVar(src, i, vars, taintedVars, true, 0);
            if (v) {
              if (v.name) usedVars.push(v.name);
              if (v.usedVars) usedVars.push(...v.usedVars);
              if (v.substitutions) substitutions.push(...v.substitutions);
              if (v.indirect) hasIndirectVar = true;
              if (v.tainted) hasCommandSubst = true;
              appendText(v.expanded, true);
              i = v.nextIndex;
              continue;
            }
          }
          appendText(dc, true);
          i++;
        }
        if (i < src.length && src[i] === '"') i++;
        continue;
      }

      // Unquoted command substitution `$(...)`
      if (c === "$" && src[i + 1] === "(") {
        const sub = readDollarParen(src, i + 2);
        hasCommandSubst = true;
        substitutions.push(sub.inner);
        appendText("$(" + sub.inner + ")", true);
        i = sub.nextIndex;
        continue;
      }

      // Unquoted backtick substitution
      if (c === "`") {
        const sub = readBacktick(src, i + 1);
        hasCommandSubst = true;
        substitutions.push(sub.inner);
        appendText("`" + sub.inner + "`", true);
        i = sub.nextIndex;
        continue;
      }

      // Unquoted variable expansion `$VAR` / `${VAR}`
      if (c === "$") {
        const v = readDollarVar(src, i, vars, taintedVars, false, 0);
        if (v) {
          if (v.name) usedVars.push(v.name);
          if (v.usedVars) usedVars.push(...v.usedVars);
          if (v.substitutions) substitutions.push(...v.substitutions);
          if (v.indirect) hasIndirectVar = true;
          if (v.tainted) hasCommandSubst = true;
          if (v.globChars) appendGlobChars(v.globChars);
          else appendText(v.expanded, false);
          i = v.nextIndex;
          continue;
        }
      }

      appendText(c, false, true);
      i++;
    }

    const raw = src.slice(wordStart, i);
    if (hasBraceMeta) {
      const exp = expandBraceWord(globChars);
      if (exp.variants.length > 1 || exp.overflow) {
        const groupId = nextBraceGroupId++;
        for (const variant of exp.variants) {
          const vVal = variant.map((g) => g.ch).join("");
          const vGlobChars = variant.map((g) => ({ ch: g.ch, quoted: g.quoted }));
          const vHasGlob = vGlobChars.some((g) => !g.quoted && (g.ch === "*" || g.ch === "?" || g.ch === "["));
          tokens.push({
            value: vVal,
            raw,
            globChars: vGlobChars,
            hasUnquotedGlob: vHasGlob,
            hasCommandSubst,
            hasIndirectVar,
            hasBraceOverflow: exp.overflow,
            braceGroupId: groupId,
            substitutions: [...substitutions],
            usedVars: [...usedVars],
          });
        }
        continue;
      }
    }

    tokens.push({
      value,
      raw,
      globChars: globChars.map((g) => ({ ch: g.ch, quoted: g.quoted })),
      hasUnquotedGlob,
      hasCommandSubst,
      hasIndirectVar,
      substitutions,
      usedVars,
    });
  }

  return tokens;
}

function splitUnquotedVarTokens(tokens) {
  /** @type {Token[]} */
  const expanded = [];
  for (const tok of tokens) {
    if (
      !tok.isOperator &&
      tok.usedVars.length > 0 &&
      !tok.raw.includes("'") &&
      !tok.raw.includes('"') &&
      !tok.value.includes("=") &&
      (tok.value.includes(" ") || tok.value.includes("\t"))
    ) {
      const parts = tok.value.split(/[ \t]+/).filter(Boolean);
      for (const part of parts) {
        expanded.push({
          ...tok,
          value: part,
          globChars: stringToGlobChars(part),
          hasUnquotedGlob: hasRawGlobChars(part),
        });
      }
      continue;
    }
    expanded.push(tok);
  }
  return expanded;
}
function parseAssignment(tok) {
  if (!tok || tok.isOperator) return null;
  const val = tok.value;
  const eqIdx = val.indexOf("=");
  if (eqIdx <= 0) return null;

  let append = false;
  let nameEnd = eqIdx;
  if (val[eqIdx - 1] === "+") {
    append = true;
    nameEnd = eqIdx - 1;
  }
  const name = val.slice(0, nameEnd);
  if (!name || !isVarNameStart(name[0])) return null;
  for (let i = 1; i < name.length; i++) {
    if (!isVarNameChar(name[i])) return null;
  }
  return {
    name,
    value: val.slice(eqIdx + 1),
    append,
    tainted: tok.hasCommandSubst || tok.hasIndirectVar,
    substitutions: tok.substitutions,
  };
}

function isOutputRedirOp(op) {
  return op === ">" || op === ">>" || op === ">|" || op === "<>" || op === "&>" || op === "&>>";
}

function isInputRedirOp(op) {
  return op === "<" || op === "<<" || op === "<<-" || op === "<<<" || op === "<>";
}

/**
 * Parse a Bash command string into structured segments while tracking variable assignments
 * (including `export`/`declare`/`local`/`+=`, `unset`, and `HOME`/`TMPDIR`/`ROLEOS_STATE_KEY_DIR`)
 * and subshell boundaries.
 *
 * @param {string} command
 * @param {Map<string, string>} [initialVars]
 * @param {Set<string>} [initialTainted]
 * @returns {{ segments: Array<ShellSegment & { varsSnapshot: Map<string, string>, taintedSnapshot: Set<string>, opBefore: string, opAfter: string }>, vars: Map<string, string>, taintedVars: Set<string> }}
 */
export function parseShellCommands(command, initialVars = null, initialTainted = null) {
  const vars = initialVars ? new Map(initialVars) : seedShellVars();
  const taintedVars = initialTainted ? new Set(initialTainted) : new Set();

  // Tokenize sequentially segment-by-segment so earlier assignments (`d=.claude; rm $d/settings.json`)
  // expand in later segments of the same command line!
  const src = String(command || "");
  /** @type {Array<ShellSegment & { varsSnapshot: Map<string, string>, taintedSnapshot: Set<string>, opBefore: string, opAfter: string }>} */
  const segments = [];
  /** @type {Array<{ vars: Map<string, string>, tainted: Set<string> }>} */
  const scopeStack = [];

  // First pass: split raw command on unquoted separators & subshell parens (linear-time state machine).
  /** @type {Array<{ kind: "seg", text: string, opBefore: string, opAfter: string, depth: number } | { kind: "push" } | { kind: "pop" }>} */
  const rawChunks = [];
  let chunkStart = 0;
  let lastOp = "";
  let depth = 0;
  let quote = "";
  let i = 0;

  const pushChunk = (endIdx, opAfter) => {
    const text = src.slice(chunkStart, endIdx).trim();
    if (text) {
      rawChunks.push({ kind: "seg", text, opBefore: lastOp, opAfter, depth });
    }
    lastOp = opAfter;
  };

  while (i < src.length) {
    const ch = src[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      i++;
      continue;
    }
    if (quote === "$'") {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === "'") quote = "";
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "$" && src[i + 1] === "(") {
        i = readDollarParen(src, i + 2).nextIndex;
        continue;
      } else if (ch === "`") {
        i = readBacktick(src, i + 1).nextIndex;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "$" && src[i + 1] === "'") {
      quote = "$'";
      i += 2;
      continue;
    }
    if (ch === "$" && src[i + 1] === '"') {
      quote = '"';
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "$" && src[i + 1] === "{") {
      const closeIdx = findClosingParamBrace(src, i + 2);
      i = closeIdx < src.length ? closeIdx + 1 : src.length;
      continue;
    }
    if ((ch === "$" || ch === "<" || ch === ">") && src[i + 1] === "(") {
      i = readDollarParen(src, i + 2).nextIndex;
      continue;
    }
    if (ch === "`") {
      i = readBacktick(src, i + 1).nextIndex;
      continue;
    }
    if (ch === "#" && (i === chunkStart || src[i - 1] === " " || src[i - 1] === "\t" || src[i - 1] === "\n")) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "(") {
      pushChunk(i, "(");
      rawChunks.push({ kind: "push" });
      depth++;
      i++;
      chunkStart = i;
      continue;
    }
    if (ch === ")") {
      pushChunk(i, ")");
      rawChunks.push({ kind: "pop" });
      if (depth > 0) depth--;
      i++;
      chunkStart = i;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      pushChunk(i, ch);
      i++;
      chunkStart = i;
      continue;
    }
    if (ch === "&" || ch === "|") {
      const two = src.slice(i, i + 2);
      // Skip redirections like `&>`, `&>>`, `>|`, `2>&1`
      if (two === "&>" || two === ">|") {
        i += src.slice(i, i + 3) === "&>>" ? 3 : 2;
        continue;
      }
      if (ch === "&" && i > 0 && src[i - 1] === ">") {
        i++;
        continue;
      }
      if (ch === "|" && i > 0 && src[i - 1] === ">") {
        i++;
        continue;
      }
      const op = (two === "&&" || two === "||" || two === "|&") ? two : ch;
      pushChunk(i, op);
      i += op.length;
      chunkStart = i;
      continue;
    }
    i++;
  }
  pushChunk(src.length, "");

  // Second pass: tokenize each chunk using the live `vars` / `taintedVars` scope!
  let activeVars = new Map(vars);
  let activeTainted = new Set(taintedVars);

  for (const chunk of rawChunks) {
    if (chunk.kind === "push") {
      scopeStack.push({ vars: new Map(activeVars), tainted: new Set(activeTainted) });
      continue;
    }
    if (chunk.kind === "pop") {
      const prev = scopeStack.pop();
      if (prev) {
        activeVars = prev.vars;
        activeTainted = prev.tainted;
      }
      continue;
    }

    const tokens = splitUnquotedVarTokens(tokenizeShell(chunk.text, activeVars, activeTainted));
    /** @type {Token[]} */
    const redirTargets = [];
    /** @type {Array<{ op: string, token: Token | null }>} */
    const redirInTargets = [];
    let hasRedirOut = false;
    let hasRedirIn = false;
    /** @type {Token[]} */
    const wordTokens = [];

    for (let ti = 0; ti < tokens.length; ti++) {
      const tok = tokens[ti];
      if (tok.isOperator) {
        const isOut = isOutputRedirOp(tok.op);
        const isIn = isInputRedirOp(tok.op);
        if (isOut || isIn) {
          if (isOut) hasRedirOut = true;
          if (isIn) hasRedirIn = true;
          const nextTok = tokens[ti + 1];
          if (nextTok && !nextTok.isOperator) {
            const grp = nextTok.braceGroupId;
            let endTi = ti + 1;
            if (isOut) redirTargets.push(nextTok);
            if (isIn) redirInTargets.push({ op: tok.op || "<", token: nextTok });
            while (grp && endTi + 1 < tokens.length && tokens[endTi + 1].braceGroupId === grp) {
              endTi++;
              if (isOut) redirTargets.push(tokens[endTi]);
              if (isIn) redirInTargets.push({ op: tok.op || "<", token: tokens[endTi] });
            }
            ti = endTi;
          } else if (isIn) {
            redirInTargets.push({ op: tok.op || "<", token: null });
          }
        }
        continue;
      }
      if (tok.isProcSubst === "<(") hasRedirIn = true;
      if (tok.isProcSubst === ">(") hasRedirOut = true;
      wordTokens.push(tok);
    }

    // Reserved words only introduce commands in an unquoted command position.
    let first = 0;
    while (first < wordTokens.length && SHELL_COMMAND_INTRODUCERS.has(wordTokens[first].raw)) first++;
    if (first) wordTokens.splice(0, first);
    /** @type {Array<{ name: string, value: string, append: boolean, tainted: boolean, substitutions: string[] }>} */
    const assignments = [];
    let cmdIdx = 0;

    // Handle `export a=1 b=2`, `local a=1`, etc.
    if (wordTokens.length > 0 && ASSIGNMENT_BUILTINS.has(wordTokens[0].value)) {
      let allAssign = wordTokens.length > 1;
      for (let wi = 1; wi < wordTokens.length; wi++) {
        if (wordTokens[wi].value.startsWith("-")) continue;
        const asg = parseAssignment(wordTokens[wi]);
        if (asg) {
          assignments.push(asg);
          const nextVal = asg.append ? (activeVars.get(asg.name) || "") + asg.value : asg.value;
          activeVars.set(asg.name, nextVal);
          if (asg.tainted) activeTainted.add(asg.name);
          else activeTainted.delete(asg.name);
        } else {
          allAssign = false;
          break;
        }
      }
      if (allAssign) cmdIdx = wordTokens.length;
    } else {
      while (cmdIdx < wordTokens.length) {
        const asg = parseAssignment(wordTokens[cmdIdx]);
        if (!asg) break;
        assignments.push(asg);
        const nextVal = asg.append ? (activeVars.get(asg.name) || "") + asg.value : asg.value;
        activeVars.set(asg.name, nextVal);
        if (asg.tainted) activeTainted.add(asg.name);
        else activeTainted.delete(asg.name);
        cmdIdx++;
      }
    }

    const commandTokens = wordTokens.slice(cmdIdx);
    if (commandTokens.length >= 2 && commandTokens[0].value === "unset") {
      for (let ui = 1; ui < commandTokens.length; ui++) {
        const vname = commandTokens[ui].value;
        if (!vname.startsWith("-")) {
          activeVars.delete(vname);
          activeTainted.delete(vname);
        }
      }
    }
    segments.push({
      tokens,
      assignments,
      commandTokens,
      redirTargets,
      redirInTargets,
      hasRedirOut,
      hasRedirIn,
      subshellDepth: chunk.depth,
      varsSnapshot: new Map(activeVars),
      taintedSnapshot: new Set(activeTainted),
      opBefore: chunk.opBefore,
      opAfter: chunk.opAfter,
    });
  }

  return { segments, vars: activeVars, taintedVars: activeTainted };
}

function commandBasename(raw) {
  const s = String(raw || "").replace(/\\/g, "/");
  const idx = s.lastIndexOf("/");
  let base = (idx >= 0 ? s.slice(idx + 1) : s).toLowerCase();
  if (base.endsWith(".exe") || base.endsWith(".cmd") || base.endsWith(".bat")) {
    base = base.slice(0, -4);
  }
  return base;
}

/**
 * Strip leading wrapper commands (`env`, `command`, `builtin`, `exec`, `nohup`, `sudo`,
 * `timeout <dur>`) and inline env assignments to find the effective executable.
 *
 * @param {Token[]} commandTokens
 * @returns {{ bin: string, binToken: Token | null, args: Token[], hadWrapper: boolean, splitTokens?: Token[] }}
 */
function unwrapCommandTokens(commandTokens) {
  let idx = 0;
  let hadWrapper = false;
  let splits = 0;
  while (idx < commandTokens.length) {
    const tok = commandTokens[idx];
    const base = commandBasename(tok.value);
    if (COMMAND_PREFIX_WRAPPERS.has(base)) {
      hadWrapper = true;
      idx++;
      // Skip wrapper flags & inline assignments
      while (idx < commandTokens.length) {
        const w = commandTokens[idx].value;
        if (w === "--") {
          idx++;
          break;
        }
        if (base === "env" && (w.startsWith("-S") || w === "--split-string" || w.startsWith("--split-string="))) {
          const separate = w === "-S" || w === "--split-string";
          const operand = commandTokens[idx + Number(separate)];
          const text = separate ? operand?.value : w.slice(w.startsWith("-S") ? 2 : "--split-string=".length);
          // GNU env has its own expansion language. Only accept a static
          // split string, and never execute it to recover its arguments.
          if (!text || ++splits > MAX_SHELL_DEPTH || operand.hasCommandSubst ||
              operand.hasIndirectVar || /[$\\#\x60]/.test(text)) {
            throw new Error("Cannot verify dynamic env split string");
          }
          const split = tokenizeShell(text);
          if (split.some(t => t.isOperator)) throw new Error("Unsupported env split syntax");
          commandTokens = [...split, ...commandTokens.slice(idx + (separate ? 2 : 1))];
          idx = 0;
          continue;
        }
        if (base === "env" && parseAssignment(commandTokens[idx])) {
          idx++;
          continue;
        }
        if (w.startsWith("-")) {
          // Flags that consume a separate argument (common ones)
          if (PREFIX_OPERANDS.get(base)?.includes(w) ||
              (base === "env" && (w === "-u" || w === "-C" || w === "--unset" || w === "--chdir")) ||
              (base === "sudo" && (w === "-u" || w === "-g" || w === "-C" || w === "-D")) ||
              (base === "timeout" && (w === "-k" || w === "-s"))) {
            idx += 2;
          } else {
            idx++;
          }
          continue;
        }
        if (base === "timeout") {
          // timeout takes duration before command
          idx++;
        }
        break;
      }
      continue;
    }
    break;
  }

  if (idx >= commandTokens.length) {
    return { bin: "", binToken: null, args: [], hadWrapper };
  }
  return {
    bin: commandBasename(commandTokens[idx].value),
    binToken: commandTokens[idx],
    args: commandTokens.slice(idx + 1),
    splitTokens: splits ? commandTokens : undefined,
    hadWrapper,
  };
}

function textHasHint(text, hints) {
  const low = String(text || "").toLowerCase();
  for (let i = 0; i < hints.length; i++) {
    if (low.includes(hints[i])) return hints[i];
  }
  return null;
}

/**
 * Split an inline script/expression token into candidate path/identifier sub-tokens
 * using linear character scanning (zero backtracking regexes).
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitSubTokens(text) {
  const s = String(text || "");
  const out = [];
  let start = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const isDelim =
      ch === " " || ch === "\t" || ch === "\r" || ch === "\n" ||
      ch === "'" || ch === '"' || ch === "`" ||
      ch === "(" || ch === ")" || ch === "," || ch === ";" ||
      ch === "|" || ch === "&" || ch === "<" || ch === ">" ||
      ch === "=" || ch === "{" || ch === "}" || ch === "[" || ch === "]";
    if (isDelim) {
      if (start !== -1) {
        out.push(s.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) out.push(s.slice(start));
  return out;
}

function isSegmentWrite(seg, bin, binToken, args) {
  if (seg.hasRedirOut) return true;
  if (WRITE_COMMANDS.has(bin)) return true;

  // Dynamic/obfuscated command word (e.g. `$(echo rm) .claude/settings.json`, `${!cmd} ...`, or brace overflow)
  if (binToken && (binToken.hasCommandSubst || binToken.hasIndirectVar || binToken.hasBraceOverflow)) {
    return true;
  }

  if (bin === "sed") {
    for (const a of args) {
      if (a.value === "-i" || a.value === "--in-place" || a.value.startsWith("-i") || a.value.startsWith("--in-place=")) {
        return true;
      }
    }
  }
  if (bin === "perl" || bin === "ruby") {
    for (const a of args) {
      if (a.value.startsWith("-") && a.value.includes("i") && !a.value.startsWith("--")) {
        return true;
      }
      if (a.value === "--in-place" || a.value.startsWith("--in-place=")) {
        return true;
      }
    }
  }
  if (bin === "curl" || bin === "wget") {
    for (const a of args) {
      if (
        a.value === "-o" ||
        a.value === "-O" ||
        a.value === "--output" ||
        a.value === "--output-document" ||
        a.value.startsWith("--output=") ||
        a.value.startsWith("--output-document=")
      ) {
        return true;
      }
    }
  }
  if (bin === "git") {
    for (const a of args) {
      if (GIT_WRITE_SUBCOMMANDS.has(a.value.toLowerCase())) return true;
    }
  }
  if (INLINE_INTERPRETERS.has(bin)) {
    for (const a of args) {
      const low = a.value.toLowerCase();
      if (low === "-e" || low === "-c" || low === "-lc" || low === "--eval" || low === "-command") {
        return true;
      }
    }
  }
  if (bin === "eval") return true;

  // Check for inline JS/Python file-write API calls anywhere in command tokens
  for (const tok of seg.commandTokens) {
    const low = tok.value.toLowerCase();
    for (let i = 0; i < INLINE_WRITE_API_TOKENS.length; i++) {
      if (low.includes(INLINE_WRITE_API_TOKENS[i])) return true;
    }
  }

  return false;
}

function getShellWrapperScripts(bin, args) {
  /** @type {Array<{ script: string, positionalVars: Map<string, string> | null }>} */
  const scripts = [];
  if (bin === "eval") {
    if (args.length > 0) scripts.push({ script: args.map((a) => a.value).join(" "), positionalVars: null });
    return scripts;
  }
  if (SHELL_WRAPPERS.has(bin)) {
    for (let i = 0; i < args.length; i++) {
      const val = args[i].value;
      const low = val.toLowerCase();
      if (val === "--") break;
      if (/^[+-][oO]$/.test(val) || low === "--rcfile" || low === "--init-file") {
        i++;
        continue;
      }
      if (low === "-command" || (low.startsWith("-") && !low.startsWith("--") && low.includes("c"))) {
        if (i + 1 < args.length) {
          /** @type {Map<string, string> | null} */
          let posVars = null;
          if (i + 2 < args.length) {
            posVars = new Map();
            posVars.set("0", args[i + 2].value);
            const restArgs = args.slice(i + 3).map((a) => a.value);
            for (let k = 0; k < restArgs.length && k < 9; k++) {
              posVars.set(String(k + 1), restArgs[k]);
            }
            if (restArgs.length > 0) {
              const joined = restArgs.join(" ");
              posVars.set("@", joined);
              posVars.set("*", joined);
            }
          }
          scripts.push({ script: args[i + 1].value, positionalVars: posVars });
        }
        break;
      }
      if (!val.startsWith("-")) break;
    }
  }
  return scripts;
}

/**
 * Detect shells receiving commands from stdin (`... | sh`, `sh -s`, `bash < script`,
 * `bash <<< "..."`, `sh <<EOF`, `sh /dev/stdin`, `sh -`, `bash <(cmd)`, or bare `sh`/`bash`
 * with no script file).
 */
function isStdinFedShell(seg, bin, args) {
  if (!SHELL_WRAPPERS.has(bin)) return false;

  let sawDashC = false;
  let sawDashCArg = false;
  let sawDashS = false;
  let sawVersionOrHelp = false;
  /** @type {string | null} */
  let scriptOperand = null;

  for (let i = 0; i < args.length; i++) {
    const val = args[i].value;
    const low = val.toLowerCase();
    if (val === "--") {
      if (i + 1 < args.length) scriptOperand = args[i + 1].value;
      break;
    }
    if (val === "-") {
      sawDashS = true;
      break;
    }
    if (low === "--version" || low === "--help") {
      sawVersionOrHelp = true;
      continue;
    }
    if (/^[+-][oO]$/.test(val) || low === "--rcfile" || low === "--init-file") {
      i++;
      continue;
    }
    if (low === "-command" || (low.startsWith("-") && !low.startsWith("--") && low.includes("c"))) {
      sawDashC = true;
      sawDashCArg = i + 1 < args.length;
      break;
    }
    if (low.startsWith("-") && !low.startsWith("--") && low.includes("s")) {
      sawDashS = true;
      continue;
    }
    if (val.startsWith("-") || val.startsWith("+")) continue;
    scriptOperand = val;
    break;
  }

  if (sawDashC) {
    // Missing argument after `-c` fails closed; valid `-c <script>` is analyzed recursively.
    return !sawDashCArg;
  }
  if (sawDashS) return true;
  if (seg.opBefore === "|" || seg.opBefore === "|&") return true;
  if (seg.hasRedirIn) return true;
  if (scriptOperand) {
    const normOp = scriptOperand.replace(/\\/g, "/").toLowerCase();
    if (normOp === "/dev/stdin" || normOp === "/dev/fd/0" || normOp === "/proc/self/fd/0") {
      return true;
    }
    return false;
  }
  return !sawVersionOrHelp;
}

function makeSyntheticToken(value) {
  return {
    value,
    raw: value,
    globChars: stringToGlobChars(value),
    hasUnquotedGlob: hasRawGlobChars(value),
    hasCommandSubst: false,
    hasIndirectVar: false,
    substitutions: [],
    usedVars: [],
  };
}

function decodeEchoPrintfEscapes(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length) {
      const nxt = str[i + 1];
      if (nxt === "n") { out += "\n"; i++; continue; }
      if (nxt === "r") { out += "\r"; i++; continue; }
      if (nxt === "t") { out += "\t"; i++; continue; }
      if (nxt === "0") { out += "\0"; i++; continue; }
      if (nxt === "\\") { out += "\\"; i++; continue; }
      if (nxt === "x" && i + 2 < str.length && isHexDigit(str[i + 2])) {
        let j = i + 2;
        while (j < str.length && j < i + 4 && isHexDigit(str[j])) j++;
        out += String.fromCharCode(parseInt(str.slice(i + 2, j), 16));
        i = j - 1;
        continue;
      }
    }
    out += str[i];
  }
  return out;
}

function renderStaticProducerText(seg) {
  const { bin, args } = unwrapCommandTokens(seg.commandTokens);
  if (seg.opBefore === "|" || seg.opBefore === "|&" || seg.hasRedirIn) {
    return { opaque: true, text: "" };
  }
  if (args.some((a) => a.hasCommandSubst || a.hasIndirectVar || a.hasBraceOverflow)) {
    return { opaque: true, text: "" };
  }
  if (bin === "echo") {
    let idx = 0;
    let interpretEscapes = false;
    while (idx < args.length) {
      const v = args[idx].value;
      if (/^-[neE]+$/.test(v)) {
        if (v.includes("e")) interpretEscapes = true;
        if (v.includes("E")) interpretEscapes = false;
        idx++;
        continue;
      }
      break;
    }
    const raw = args.slice(idx).map((a) => a.value).join(" ");
    return { opaque: false, text: interpretEscapes ? decodeEchoPrintfEscapes(raw) : raw };
  }
  if (bin === "printf") {
    if (args.length === 0) return { opaque: false, text: "" };
    const fmt = args[0].value;
    const rest = args.slice(1).map((a) => a.value);
    if (rest.length === 0) {
      return { opaque: false, text: decodeEchoPrintfEscapes(fmt) };
    }
    // Expand simple `%s` / `%b` placeholders repeatedly across args (matching POSIX printf).
    let out = "";
    let argIdx = 0;
    let guard = 0;
    do {
      let consumed = false;
      for (let i = 0; i < fmt.length; i++) {
        if (fmt[i] === "%" && i + 1 < fmt.length) {
          const spec = fmt[i + 1];
          if (spec === "%") { out += "%"; i++; continue; }
          if (spec === "s" || spec === "b") {
            const val = argIdx < rest.length ? rest[argIdx++] : "";
            out += spec === "b" ? decodeEchoPrintfEscapes(val) : val;
            consumed = true;
            i++;
            continue;
          }
          // Unsupported printf format specifier -> fail closed as opaque.
          return { opaque: true, text: "" };
        }
        if (fmt[i] === "\\" && i + 1 < fmt.length) {
          out += decodeEchoPrintfEscapes(fmt.slice(i, i + 4)).slice(0, 1);
          if (fmt[i + 1] === "x") {
            let j = i + 2;
            while (j < fmt.length && j < i + 4 && isHexDigit(fmt[j])) j++;
            i = j - 1;
          } else {
            i++;
          }
          continue;
        }
        out += fmt[i];
      }
      if (!consumed) break;
      guard++;
    } while (argIdx < rest.length && guard < 64);
    return { opaque: false, text: out };
  }
  return { opaque: true, text: "" };
}

/**
 * Parse `xargs [options] [command [initial-args...]]`.
 *
 * @param {Token[]} args
 */
function parseXargsArgs(args) {
  /** @type {string | null} */
  let replaceStr = null;
  /** @type {string | null} */
  let argFile = null;
  /** @type {string | null} */
  let delimiter = null;
  let nulDelimited = false;

  const VALUE_SHORT = new Set(["-I", "-J", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]);
  const VALUE_LONG = new Set([
    "--arg-file",
    "--delimiter",
    "--eof",
    "--max-args",
    "--max-lines",
    "--max-procs",
    "--max-chars",
    "--replace",
    "--process-slot-var",
  ]);

  let i = 0;
  while (i < args.length) {
    const v = args[i].value;
    if (v === "--") {
      i++;
      break;
    }
    if (!v.startsWith("-") || v === "-") break;

    if (v === "-0" || v === "--null") {
      nulDelimited = true;
      i++;
      continue;
    }
    if (v === "-i") {
      replaceStr = "{}";
      i++;
      continue;
    }
    if (v.startsWith("-i") && v.length > 2) {
      replaceStr = v.slice(2);
      i++;
      continue;
    }
    if (v.startsWith("-I")) {
      if (v.length > 2) {
        replaceStr = v.slice(2);
        i++;
      } else {
        replaceStr = i + 1 < args.length ? args[i + 1].value : "{}";
        i += 2;
      }
      continue;
    }
    if (v.startsWith("-a")) {
      if (v.length > 2) {
        argFile = v.slice(2);
        i++;
      } else {
        argFile = i + 1 < args.length ? args[i + 1].value : "";
        i += 2;
      }
      continue;
    }
    if (v.startsWith("-d")) {
      if (v.length > 2) {
        delimiter = decodeEchoPrintfEscapes(v.slice(2));
        i++;
      } else {
        delimiter = i + 1 < args.length ? decodeEchoPrintfEscapes(args[i + 1].value) : "\n";
        i += 2;
      }
      continue;
    }
    if (VALUE_SHORT.has(v)) {
      i += 2;
      continue;
    }
    if (v.length > 2 && VALUE_SHORT.has(v.slice(0, 2))) {
      i++;
      continue;
    }
    if (v.startsWith("--replace=")) {
      replaceStr = v.slice("--replace=".length) || "{}";
      i++;
      continue;
    }
    if (v === "--replace") {
      replaceStr = "{}";
      i++;
      continue;
    }
    if (v.startsWith("--arg-file=")) {
      argFile = v.slice("--arg-file=".length);
      i++;
      continue;
    }
    if (v.startsWith("--delimiter=")) {
      delimiter = decodeEchoPrintfEscapes(v.slice("--delimiter=".length));
      i++;
      continue;
    }
    if (VALUE_LONG.has(v)) {
      i += 2;
      continue;
    }
    i++;
  }

  return {
    replaceStr,
    argFile,
    delimiter,
    nulDelimited,
    subTokens: args.slice(i),
  };
}

function extractUpstreamPipeValues(segments, segIdx, seg, xargsInfo) {
  if (xargsInfo.argFile !== null || seg.hasRedirIn) {
    return { opaque: true, values: [], lines: [] };
  }
  const hasPipe = seg.opBefore === "|" || seg.opBefore === "|&";
  if (!hasPipe) {
    // Bare `xargs <cmd>` with no pipe reads stdin -> treat as opaque when a command is given.
    return { opaque: xargsInfo.subTokens.length > 0, values: [], lines: [] };
  }
  const prevSeg = segIdx > 0 ? segments[segIdx - 1] : null;
  if (!prevSeg) {
    return { opaque: true, values: [], lines: [] };
  }
  const rendered = renderStaticProducerText(prevSeg);
  if (rendered.opaque) {
    return { opaque: true, values: [], lines: [] };
  }
  const sep = xargsInfo.nulDelimited ? "\0" : xargsInfo.delimiter;
  if (sep) {
    const parts = rendered.text.split(sep).filter((p) => p.length > 0);
    return { opaque: false, values: parts, lines: parts };
  }
  const lines = rendered.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const values = rendered.text.split(/[\s\0]+/).filter(Boolean);
  return { opaque: false, values, lines };
}

function buildXargsSyntheticTokenLists(xargsInfo, upstream) {
  if (xargsInfo.subTokens.length === 0) return [];
  if (xargsInfo.replaceStr) {
    const items = upstream.lines.length > 0 ? upstream.lines : upstream.values;
    if (items.length === 0) return [xargsInfo.subTokens];
    return items.map((item) =>
      xargsInfo.subTokens.map((tok) => {
        if (!tok.value.includes(xargsInfo.replaceStr)) return tok;
        const replaced = tok.value.split(xargsInfo.replaceStr).join(item);
        return makeSyntheticToken(replaced);
      }),
    );
  }
  if (upstream.values.length === 0) return [xargsInfo.subTokens];
  return [[...xargsInfo.subTokens, ...upstream.values.map(makeSyntheticToken)]];
}

/**
 * Parse `find [options] [roots...] [expressions...]`, extracting search roots,
 * `-delete`, `-fls`/`-fprint`/`-fprint0`/`-fprintf` target files, and `-exec*`/`-ok*` clauses.
 *
 * @param {Token[]} args
 */
function parseFindArgs(args) {
  let followSymlinks = false;
  let i = 0;
  while (i < args.length) {
    const v = args[i].value;
    if (v === "-L") {
      followSymlinks = true;
      i++;
      continue;
    }
    if (v === "-H" || v === "-P" || v.startsWith("-O")) {
      i++;
      continue;
    }
    if (v === "-D") {
      i += 2;
      continue;
    }
    break;
  }

  /** @type {Token[]} */
  const roots = [];
  while (i < args.length) {
    const v = args[i].value;
    if (v.startsWith("-") || v === "(" || v === ")" || v === "!" || v === ",") break;
    roots.push(args[i]);
    i++;
  }

  let hasDelete = false;
  /** @type {Token[]} */
  const outputFiles = [];
  /** @type {Array<{ kind: string, tokens: Token[] }>} */
  const execClauses = [];

  while (i < args.length) {
    const v = args[i].value;
    if (v === "-delete") {
      hasDelete = true;
      i++;
      continue;
    }
    if (v === "-fls" || v === "-fprint" || v === "-fprint0") {
      if (i + 1 < args.length) outputFiles.push(args[i + 1]);
      i += 2;
      continue;
    }
    if (v === "-fprintf") {
      if (i + 1 < args.length) outputFiles.push(args[i + 1]);
      i += 3;
      continue;
    }
    if (v === "-exec" || v === "-execdir" || v === "-ok" || v === "-okdir") {
      const kind = v;
      i++;
      /** @type {Token[]} */
      const inner = [];
      while (i < args.length) {
        const cur = args[i];
        if (cur.value === ";" || cur.value === "+") {
          i++;
          break;
        }
        inner.push(cur);
        i++;
      }
      if (inner.length > 0) execClauses.push({ kind, tokens: inner });
      continue;
    }
    i++;
  }

  return { followSymlinks, roots, hasDelete, outputFiles, execClauses };
}

function archiveRoots(args, cmdBase) {
  const roots = [];
  let base = cmdBase;
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].value;
    if (flags && arg === "--") {
      flags = false;
      continue;
    }
    if (flags && (arg.startsWith("-C") || arg === "--directory" || arg.startsWith("--directory="))) {
      const dir = arg === "-C" || arg === "--directory" ? args[++i]?.value :
        arg.slice(arg.startsWith("-C") ? 2 : "--directory=".length);
      if (!dir) throw new Error("Missing archive directory");
      const resolved = resolveCanonicalPath(dir, base);
      if (!resolved.path || resolved.loop) throw new Error("Unresolved archive directory");
      base = resolved.path;
    } else if (flags && (arg === "--file" || /^-?[ctxruvz]+f$/.test(arg) || arg === "-f")) {
      i++;
    } else if (!flags || !arg.startsWith("-")) {
      roots.push({ ...args[i], searchBase: base });
    }
  }
  return roots;
}

// Inspect directory metadata only for searches that follow symlinks.
// Limit the work per request and fail closed on an incomplete traversal.
function checkFollowedLinks(path, cwd, budget) {
  const pending = [path];
  while (pending.length) {
    const current = pending.pop();
    if (budget.seen.has(current)) continue;
    budget.seen.add(current);
    let dir;
    try {
      dir = opendirSync(current);
    } catch (err) {
      if (err.code === "ENOTDIR" || err.code === "ENOENT") continue;
      throw err;
    }
    try {
      for (let entry; (entry = dir.readSync());) {
        if (--budget.remaining < 0) return "state-key (recursive search limit)";
        const child = join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(child);
        } else if (entry.isSymbolicLink()) {
          const hit = matchProtectedStateKeyPath(child, cwd, current, null, { matchAncestors: true });
          if (hit) return hit;
          const target = realpathSync(child);
          if (lstatSync(target).isDirectory()) pending.push(target);
        }
      }
    } finally {
      dir.closeSync();
    }
  }
  return null;
}

function extractRecursiveSearchPaths(bin, args, cmdBase) {
  if (!RECURSIVE_SEARCH_COMMANDS.has(bin)) return [];
  if (!ALWAYS_RECURSIVE_SEARCH_COMMANDS.has(bin)) {
    const hasRecFlag = args.some((a, i) => {
      const v = a.value;
      if (v === "--recursive" || v === "--archive" || v === "--dereference-recursive") return true;
      if (v === "--directories=recurse" || /^-[^-]*drecurse$/.test(v) ||
          ((/^-[^-]*d$/.test(v) || v === "--directories") && args[i + 1]?.value === "recurse")) return true;
      return v.startsWith("-") && !v.startsWith("--") && (v.includes("r") || v.includes("R") || (bin === "cp" && v.includes("a")));
    });
    if (!hasRecFlag) return [];
  }

  if (bin === "tar") return archiveRoots(args, cmdBase);
  if (bin === "find") {
    const info = parseFindArgs(args);
    return info.roots.length > 0 ? info.roots : [makeSyntheticToken(cmdBase)];
  }

  if (bin === "grep" || bin === "egrep" || bin === "fgrep" || bin === "rg" || bin === "ag" || bin === "ack") {
    const VALUE_FLAGS = new Set([
      "-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "-M", "-j", "-d", "-D",
      "--directories", "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count",
      "--exclude", "--exclude-dir", "--include", "--context", "--after-context", "--before-context",
    ]);
    let sawExplicitPattern = false;
    /** @type {Token[]} */
    const positionals = [];
    let endOfFlags = false;
    for (let i = 0; i < args.length; i++) {
      const v = args[i].value;
      if (!endOfFlags && v === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && v.startsWith("-") && v !== "-") {
        if (v === "-e" || v === "-f" || v === "--regexp" || v === "--file" || v.startsWith("--regexp=") || v.startsWith("--file=")) {
          sawExplicitPattern = true;
        }
        if (VALUE_FLAGS.has(v) || /^-[^-]*d$/.test(v)) i++;
        continue;
      }
      positionals.push(args[i]);
    }
    const paths = sawExplicitPattern ? positionals : positionals.slice(1);
    return paths.length > 0 ? paths : [makeSyntheticToken(cmdBase)];
  }

  if (bin === "fd") {
    const positionals = args.filter((a) => !a.value.startsWith("-"));
    const paths = positionals.length >= 2 ? positionals.slice(1) : [];
    return paths.length > 0 ? paths : [makeSyntheticToken(cmdBase)];
  }

  return args.filter((a) => !a.value.startsWith("-"));
}

function isInlineScriptCall(bin, args) {
  if (!INLINE_INTERPRETERS.has(bin) && bin !== "eval") return false;
  for (const a of args) {
    const low = a.value.toLowerCase();
    if (
      low === "--eval" ||
      low === "-command" ||
      (low.startsWith("-") && !low.startsWith("--") && (low.includes("e") || low.includes("c")))
    ) {
      return true;
    }
  }
  return bin === "eval";
}

function mergeVarsWithPositional(baseVars, posVars) {
  if (!posVars) return baseVars;
  const merged = new Map(baseVars);
  for (const [k, v] of posVars.entries()) merged.set(k, v);
  return merged;
}

// ── Bash inspection for state-key & control-file protection ──────────────────

function extractBashStateKeyTarget(cwd, command, depth = 0, initVars = null, initTainted = null) {
  if (typeof command !== "string" || !command || depth > MAX_SHELL_DEPTH) return null;

  const rootCwd = cwd ? resolveCanonicalPath(cwd, process.cwd()).path || resolve(cwd) : process.cwd();
  const budget = { remaining: 50000, seen: new Set() };
  let segmentCwd = rootCwd;
  /** @type {string[]} */
  const cwdStack = [];

  const { segments } = parseShellCommands(command, initVars, initTainted);
  let prevDepth = 0;

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    while (seg.subshellDepth > prevDepth) {
      cwdStack.push(segmentCwd);
      prevDepth++;
    }
    while (seg.subshellDepth < prevDepth) {
      segmentCwd = cwdStack.pop() || rootCwd;
      prevDepth--;
    }

    // Track `cd` / `pushd`
    const { bin, args, splitTokens } = unwrapCommandTokens(seg.commandTokens);
    if (bin === "cd" || bin === "pushd") {
      const dirArg = args.find((a) => !a.value.startsWith("-") && a.value !== "--");
      if (dirArg && dirArg.value !== "-") {
        const expanded = expandTilde(dirArg.value);
        const canonCd = resolveCanonicalPath(expanded, segmentCwd);
        if (canonCd.loop) return "state-key (symlink hop limit / loop)";
        segmentCwd = canonCd.path || resolve(segmentCwd, expanded);
      }
      // Still block `cd ~/.role-os` or `cd $ROLEOS_STATE_KEY_DIR` directly
      const hit = matchProtectedStateKeyPath(segmentCwd, rootCwd, segmentCwd);
      if (hit) return hit;
      continue;
    }

    // Check substitutions (`$(...)`, backticks, `<(...)`) recursively
    for (const tok of seg.tokens) {
      for (const sub of tok.substitutions) {
        const subHit = extractBashStateKeyTarget(segmentCwd, sub, depth + 1, seg.varsSnapshot, seg.taintedSnapshot);
        if (subHit) return subHit;
      }
    }
    for (const asg of seg.assignments) {
      for (const sub of asg.substitutions) {
        const subHit = extractBashStateKeyTarget(segmentCwd, sub, depth + 1, seg.varsSnapshot, seg.taintedSnapshot);
        if (subHit) return subHit;
      }
    }

    // Check shell wrappers (`bash -c`, `eval`) and here-strings (`bash <<< ...`)
    for (const { script, positionalVars } of getShellWrapperScripts(bin, args)) {
      const innerHit = extractBashStateKeyTarget(
        segmentCwd,
        script,
        depth + 1,
        mergeVarsWithPositional(seg.varsSnapshot, positionalVars),
        seg.taintedSnapshot,
      );
      if (innerHit) return innerHit;
    }
    if (SHELL_WRAPPERS.has(bin)) {
      for (const ri of seg.redirInTargets) {
        if (ri.op === "<<<" && ri.token) {
          const hsHit = extractBashStateKeyTarget(segmentCwd, ri.token.value, depth + 1, seg.varsSnapshot, seg.taintedSnapshot);
          if (hsHit) return hsHit;
        }
      }
    }

    let cmdBase = segmentCwd;
    if (bin === "git") {
      for (let ai = 0; ai < args.length - 1; ai++) {
        if (args[ai].value === "-C") {
          const gd = expandTilde(args[ai + 1].value);
          const canonGit = resolveCanonicalPath(gd, segmentCwd);
          if (canonGit.loop) return "state-key (symlink hop limit / loop)";
          cmdBase = canonGit.path || resolve(segmentCwd, gd);
          break;
        }
      }
    }

    // Recursive search/archive commands (`grep -r`, `rg`, `find`, `cp -r`, etc.) must not
    // search any ancestor directory of a protected state-key directory.
    if (bin === "dd") {
      for (const arg of args) {
        if (!arg.value.startsWith("if=") && !arg.value.startsWith("of=")) continue;
        const hit = matchProtectedStateKeyPath(arg.value.slice(3), rootCwd, cmdBase);
        if (hit) return hit;
      }
    }

    const followsLinks = ["grep", "egrep", "fgrep"].includes(bin) &&
      args.some(a => a.value === "--dereference-recursive" || /^-[^-]*R/.test(a.value));
    for (const pathTok of extractRecursiveSearchPaths(bin, args, cmdBase)) {
      const base = pathTok.searchBase || cmdBase;
      const ancHit = matchProtectedStateKeyPath(pathTok.value, rootCwd, base, pathTok, { matchAncestors: true });
      if (ancHit) return ancHit;
      if (followsLinks) {
        const root = resolveCanonicalPath(pathTok.value, base);
        if (!root.path || root.loop || pathTok.hasUnquotedGlob) return "state-key (unresolved recursive search)";
        const linked = checkFollowedLinks(root.path, rootCwd, budget);
        if (linked) return linked;
      }
    }

    // Inspect `find` output files and `-exec*` inner commands for state-key access.
    if (bin === "find") {
      const findInfo = parseFindArgs(args);
      for (const outTok of findInfo.outputFiles) {
        const outHit = matchProtectedStateKeyPath(outTok.value, rootCwd, cmdBase, outTok);
        if (outHit) return outHit;
      }
      for (const clause of findInfo.execClauses) {
        const execCmd = clause.tokens.map((t) => JSON.stringify(t.value)).join(" ");
        const execHit = extractBashStateKeyTarget(cmdBase, execCmd, depth + 1, seg.varsSnapshot, seg.taintedSnapshot);
        if (execHit) return execHit;
      }
    }

    // Inspect cross-pipe `xargs` with static upstream values (e.g. `echo ~/.role-os/state-key | xargs cat`)
    if (bin === "xargs") {
      const xargsInfo = parseXargsArgs(args);
      const upstream = extractUpstreamPipeValues(segments, segIdx, seg, xargsInfo);
      if (!upstream.opaque) {
        for (const synthTokens of buildXargsSyntheticTokenLists(xargsInfo, upstream)) {
          for (const st of synthTokens) {
            const stHit = matchProtectedStateKeyPath(st.value, rootCwd, cmdBase, st);
            if (stHit) return stHit;
          }
        }
      }
    }

    const inlineScript = isInlineScriptCall(bin, args);

    for (const tok of splitTokens ? [...seg.tokens, ...splitTokens] : seg.tokens) {
      if (tok.isOperator) continue;
      const directHit = matchProtectedStateKeyPath(tok.value, rootCwd, cmdBase, tok);
      if (directHit) return directHit;

      // Obfuscated substitution or indirect variable inside a token containing state-key hints
      if (tok.hasCommandSubst || tok.hasIndirectVar) {
        const hint = textHasHint(tok.value, STATE_KEY_HINTS) ||
          tok.substitutions.map((s) => textHasHint(s, STATE_KEY_HINTS)).find(Boolean);
        if (hint) return hint;
      }

      if (inlineScript) {
        for (const subTok of splitSubTokens(tok.value)) {
          const subHit = matchProtectedStateKeyPath(subTok, rootCwd, cmdBase);
          if (subHit) return subHit;
        }
        const rawHint = textHasHint(tok.value, STATE_KEY_HINTS);
        if (rawHint) return rawHint;
      }
    }
  }

  return null;
}

function inspectSyntheticTokensControl(tokens, rootCwd, cmdBase, { onlyManifest = false } = {}, depth, varsSnapshot, taintedSnapshot) {
  if (depth > MAX_SHELL_DEPTH) {
    return onlyManifest ? CAPABILITIES_FILE : ".claude/* (max shell nesting depth exceeded)";
  }
  const fakeSeg = {
    tokens,
    assignments: [],
    commandTokens: tokens,
    redirTargets: [],
    redirInTargets: [],
    hasRedirOut: false,
    hasRedirIn: false,
    subshellDepth: 0,
    varsSnapshot,
    taintedSnapshot,
    opBefore: "",
    opAfter: "",
  };
  const { bin, binToken, args } = unwrapCommandTokens(tokens);

  if (isStdinFedShell(fakeSeg, bin, args)) {
    return onlyManifest ? CAPABILITIES_FILE : `.claude/* (stdin-fed shell: ${bin})`;
  }
  for (const { script, positionalVars } of getShellWrapperScripts(bin, args)) {
    const innerHit = extractBashControlTarget(
      cmdBase,
      script,
      { onlyManifest },
      depth + 1,
      mergeVarsWithPositional(varsSnapshot, positionalVars),
      taintedSnapshot,
    );
    if (innerHit) return innerHit;
  }

  if (!isSegmentWrite(fakeSeg, bin, binToken, args)) return null;

  const checkToken = (rawVal, tok = null) => {
    if (!rawVal) return null;
    if (onlyManifest) return targetsCapabilitiesManifest(rawVal, rootCwd, cmdBase, tok) ? CAPABILITIES_FILE : null;
    return matchProtectedControlPath(rawVal, rootCwd, { includeDirs: true, baseDir: cmdBase, token: tok });
  };
  const inlineScript = isInlineScriptCall(bin, args);

  for (const tok of tokens) {
    const hit = checkToken(tok.value, tok);
    if (hit) return hit;
    if (tok.value.includes("=")) {
      const rhsHit = checkToken(tok.value.slice(tok.value.indexOf("=") + 1));
      if (rhsHit) return rhsHit;
    }
    if (inlineScript) {
      for (const subTok of splitSubTokens(tok.value)) {
        const subHit = checkToken(subTok);
        if (subHit) return subHit;
      }
    }
  }
  return null;
}

function checkRootOverlapsControl(rootVal, rootTok, rootCwd, cmdBase, onlyManifest) {
  if (onlyManifest) {
    if (targetsCapabilitiesManifest(rootVal, rootCwd, cmdBase, rootTok)) return CAPABILITIES_FILE;
    const canon = resolveCanonicalPath(rootVal, cmdBase);
    if (canon.loop) return CAPABILITIES_FILE;
    const resolved = canon.path || resolve(cmdBase, rootVal);
    for (const mp of controlPathCandidates(rootCwd, CAPABILITIES_FILE)) {
      if (isInsideDir(mp, resolved)) return CAPABILITIES_FILE;
    }
    return null;
  }
  return matchProtectedControlPath(rootVal, rootCwd, {
    includeDirs: true,
    matchAncestors: true,
    baseDir: cmdBase,
    token: rootTok,
  });
}

function extractBashControlTarget(cwd, command, { onlyManifest = false } = {}, depth = 0, initVars = null, initTainted = null) {
  if (typeof command !== "string" || !command) return null;
  // Fail CLOSED when eval / nested-shell / substitution recursion exceeds MAX_SHELL_DEPTH.
  if (depth > MAX_SHELL_DEPTH) {
    return onlyManifest ? CAPABILITIES_FILE : ".claude/* (max shell nesting depth exceeded)";
  }

  const rootCwd = cwd ? resolveCanonicalPath(cwd, process.cwd()).path || resolve(cwd) : process.cwd();
  let segmentCwd = rootCwd;
  /** @type {string[]} */
  const cwdStack = [];

  const { segments } = parseShellCommands(command, initVars, initTainted);
  let prevDepth = 0;

  const checkToken = (rawVal, base, tok = null) => {
    if (!rawVal) return null;
    if (onlyManifest) {
      return targetsCapabilitiesManifest(rawVal, rootCwd, base, tok) ? CAPABILITIES_FILE : null;
    }
    return matchProtectedControlPath(rawVal, rootCwd, { includeDirs: true, baseDir: base, token: tok });
  };

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    while (seg.subshellDepth > prevDepth) {
      cwdStack.push(segmentCwd);
      prevDepth++;
    }
    while (seg.subshellDepth < prevDepth) {
      segmentCwd = cwdStack.pop() || rootCwd;
      prevDepth--;
    }

    const { bin, binToken, args, splitTokens } = unwrapCommandTokens(seg.commandTokens);

    // Inspect command substitutions (`$(...)`, backticks, `<(...)`, `>(...)`) recursively FIRST
    for (const tok of seg.tokens) {
      for (const sub of tok.substitutions) {
        const subHit = extractBashControlTarget(segmentCwd, sub, { onlyManifest }, depth + 1, seg.varsSnapshot, seg.taintedSnapshot);
        if (subHit) return subHit;
      }
    }
    for (const asg of seg.assignments) {
      for (const sub of asg.substitutions) {
        const subHit = extractBashControlTarget(segmentCwd, sub, { onlyManifest }, depth + 1, seg.varsSnapshot, seg.taintedSnapshot);
        if (subHit) return subHit;
      }
    }

    // Check stdin-fed shells (`... | sh`, `sh -s`, `bash < script`, `bash <<< "..."`, bare `sh`)
    if (isStdinFedShell(seg, bin, args)) {
      for (const ri of seg.redirInTargets) {
        if (ri.op === "<<<" && ri.token) {
          const hsHit = extractBashControlTarget(segmentCwd, ri.token.value, { onlyManifest }, depth + 1, seg.varsSnapshot, seg.taintedSnapshot);
          if (hsHit) return hsHit;
        }
      }
      return onlyManifest ? CAPABILITIES_FILE : `.claude/* (stdin-fed shell: ${bin})`;
    }

    // Check shell wrappers (`bash -c`, `sh -c`, `eval`, `pwsh -Command`)
    for (const { script, positionalVars } of getShellWrapperScripts(bin, args)) {
      const innerHit = extractBashControlTarget(
        segmentCwd,
        script,
        { onlyManifest },
        depth + 1,
        mergeVarsWithPositional(seg.varsSnapshot, positionalVars),
        seg.taintedSnapshot,
      );
      if (innerHit) return innerHit;
    }

    // Track `cd` / `pushd` across chained segments (supports quotes, vars, symlinks + `..`).
    if (bin === "cd" || bin === "pushd") {
      const dirArg = args.find((a) => !a.value.startsWith("-") && a.value !== "--");
      if (dirArg && dirArg.value !== "-") {
        const expanded = expandTilde(dirArg.value);
        const canonCd = resolveCanonicalPath(expanded, segmentCwd);
        if (canonCd.loop) return onlyManifest ? CAPABILITIES_FILE : ".claude/* (symlink loop)";
        segmentCwd = canonCd.path || resolve(segmentCwd, expanded);
      }
      continue;
    }

    // Track per-command `git -C <dir>` directory overrides.
    let cmdBase = segmentCwd;
    if (bin === "git") {
      for (let ai = 0; ai < args.length - 1; ai++) {
        if (args[ai].value === "-C") {
          const gitDir = expandTilde(args[ai + 1].value);
          const canonGit = resolveCanonicalPath(gitDir, segmentCwd);
          if (canonGit.loop) return onlyManifest ? CAPABILITIES_FILE : ".claude/* (symlink loop)";
          cmdBase = canonGit.path || resolve(segmentCwd, gitDir);
          break;
        }
      }
    }

    // Cross-pipe `xargs`: evaluate static piped args AND fail closed on opaque piped inputs
    // feeding a mutating command, shell/interpreter, or prefix wrapper (`xargs env`).
    if (bin === "xargs") {
      const xargsInfo = parseXargsArgs(args);
      const upstream = extractUpstreamPipeValues(segments, segIdx, seg, xargsInfo);
      if (!upstream.opaque) {
        for (const synthTokens of buildXargsSyntheticTokenLists(xargsInfo, upstream)) {
          const synthHit = inspectSyntheticTokensControl(
            synthTokens,
            rootCwd,
            cmdBase,
            { onlyManifest },
            depth + 1,
            seg.varsSnapshot,
            seg.taintedSnapshot,
          );
          if (synthHit) return synthHit;
        }
      } else if (xargsInfo.subTokens.length > 0) {
        const subUnwrapped = unwrapCommandTokens(xargsInfo.subTokens);
        const subFakeSeg = { ...seg, commandTokens: xargsInfo.subTokens, hasRedirOut: seg.hasRedirOut };
        const dynamicSub = Boolean(xargsInfo.replaceStr && subUnwrapped.binToken && subUnwrapped.binToken.value.includes(xargsInfo.replaceStr));
        const wrapperOnly = subUnwrapped.hadWrapper && !subUnwrapped.bin;
        const gitNoSubcmd = subUnwrapped.bin === "git" && !subUnwrapped.args.some((a) => !a.value.startsWith("-"));
        if (
          dynamicSub ||
          wrapperOnly ||
          gitNoSubcmd ||
          SHELL_WRAPPERS.has(subUnwrapped.bin) ||
          INLINE_INTERPRETERS.has(subUnwrapped.bin) ||
          subUnwrapped.bin === "eval" ||
          isSegmentWrite(subFakeSeg, subUnwrapped.bin, subUnwrapped.binToken, subUnwrapped.args)
        ) {
          return onlyManifest ? CAPABILITIES_FILE : `.claude/* (xargs opaque write: ${subUnwrapped.bin || "wrapper"})`;
        }
      }
      // Fall through only if `xargs` itself also had output redirection (e.g. `... | xargs echo > .claude/settings.json`).
      if (!seg.hasRedirOut) continue;
    }

    // `find` write/delete/exec predicates (`-delete`, `-fls`, `-fprint*`, `-exec*`, `-ok*`).
    if (bin === "find") {
      const findInfo = parseFindArgs(args);
      for (const outTok of findInfo.outputFiles) {
        const outHit = checkToken(outTok.value, cmdBase, outTok);
        if (outHit) return outHit;
      }
      const roots = findInfo.roots.length > 0 ? findInfo.roots : [makeSyntheticToken(cmdBase)];
      if (findInfo.hasDelete) {
        for (const rootTok of roots) {
          const overlap = checkRootOverlapsControl(rootTok.value, rootTok, rootCwd, cmdBase, onlyManifest);
          if (overlap) return overlap;
        }
      }
      for (const clause of findInfo.execClauses) {
        const directExecHit = inspectSyntheticTokensControl(
          clause.tokens,
          rootCwd,
          cmdBase,
          { onlyManifest },
          depth + 1,
          seg.varsSnapshot,
          seg.taintedSnapshot,
        );
        if (directExecHit) return directExecHit;

        const execUnwrapped = unwrapCommandTokens(clause.tokens);
        const execFakeSeg = { ...seg, commandTokens: clause.tokens, hasRedirOut: false };
        const execUsesPlaceholder = clause.tokens.some((t) => t.value.includes("{}"));
        const execIsShellOrMutating =
          SHELL_WRAPPERS.has(execUnwrapped.bin) ||
          INLINE_INTERPRETERS.has(execUnwrapped.bin) ||
          execUnwrapped.bin === "eval" ||
          (execUnwrapped.binToken && execUnwrapped.binToken.value.includes("{}")) ||
          isSegmentWrite(execFakeSeg, execUnwrapped.bin, execUnwrapped.binToken, execUnwrapped.args);
        if (execIsShellOrMutating && (execUsesPlaceholder || clause.kind === "-execdir" || clause.kind === "-okdir")) {
          if (findInfo.followSymlinks) {
            return onlyManifest ? CAPABILITIES_FILE : ".claude/* (find -L mutating exec)";
          }
          for (const rootTok of roots) {
            const overlap = checkRootOverlapsControl(rootTok.value, rootTok, rootCwd, cmdBase, onlyManifest);
            if (overlap) return overlap;
          }
        }
      }
      if (!seg.hasRedirOut) continue;
    }

    const segWrites = isSegmentWrite(seg, bin, binToken, args);
    if (!segWrites) continue;

    // Fail closed if a write command (or its command word) overflowed the brace-expansion cap.
    if (seg.tokens.some((t) => t.hasBraceOverflow)) {
      return onlyManifest ? CAPABILITIES_FILE : ".claude/* (brace expansion overflow)";
    }

    // If working directory is ALREADY inside a protected control directory and the segment runs
    // a wildcard/recursive/current-dir mutation (e.g. `cd .claude/hooks && rm -rf .` or `rm *`),
    // block immediately.
    if (!onlyManifest) {
      for (const dirRel of PROTECTED_CONTROL_TREES) {
        if (controlPathCandidates(rootCwd, dirRel).some((dp) => isInsideDir(cmdBase, dp))) {
          const hasCurrentOrWild = args.some((a) => a.value === "." || a.value === "*" || a.value === "./*" || a.hasUnquotedGlob);
          if (hasCurrentOrWild || (bin === "git" && args.some((a) => GIT_WRITE_SUBCOMMANDS.has(a.value.toLowerCase())))) {
            return dirRel;
          }
        }
      }
    }

    const inlineScript = isInlineScriptCall(bin, args);
    const activeHints = onlyManifest ? ["capabilities.json", "role-os"] : PROTECTED_PATH_HINTS;

    const inspectToken = (tok) => {
      if (tok.isOperator) return null;
      const hit = checkToken(tok.value, cmdBase, tok);
      if (hit) return hit;

      // Cross-platform safety: check raw Windows backslash paths (e.g. `.claude\role-os\capabilities.json`)
      // that POSIX unescaping would otherwise collapse into `.clauderole-oscapabilities.json`.
      if (tok.raw && tok.raw.includes("\\") && !tok.raw.includes("'") && !tok.raw.includes('"')) {
        const rawHit = checkToken(tok.raw, cmdBase, null);
        if (rawHit) return rawHit;
      }

      // Handle `of=<path>` (e.g. `dd if=/dev/zero of=.claude/settings.json`)
      if (tok.value.includes("=")) {
        const eqIdx = tok.value.indexOf("=");
        const rhs = tok.value.slice(eqIdx + 1);
        const rhsHit = checkToken(rhs, cmdBase);
        if (rhsHit) return rhsHit;
      }

      // Block obfuscated substitutions or indirect variables targeting protected paths
      if (tok.hasCommandSubst || tok.hasIndirectVar) {
        const hint = textHasHint(tok.value, activeHints) ||
          tok.substitutions.map((s) => textHasHint(s, activeHints)).find(Boolean);
        if (hint) {
          return onlyManifest ? CAPABILITIES_FILE : hint;
        }
        // Check if a tainted variable was assigned a value mentioning a protected path
        for (const varName of tok.usedVars) {
          if (seg.taintedSnapshot.has(varName)) {
            const val = seg.varsSnapshot.get(varName) || "";
            const varHint = textHasHint(val, activeHints);
            if (varHint) {
              return onlyManifest ? CAPABILITIES_FILE : varHint;
            }
          }
        }
      }

      // Sub-tokenize inline scripts (`node -e`, `python -c`, etc.)
      if (inlineScript) {
        for (const subTok of splitSubTokens(tok.value)) {
          const subHit = checkToken(subTok, cmdBase);
          if (subHit) return subHit;
        }
      }
      return null;
    };

    // Always inspect redirection targets first, then all non-operator word tokens in the segment.
    for (const rtok of seg.redirTargets) {
      const hit = inspectToken(rtok);
      if (hit) return hit;
    }
    for (const tok of splitTokens ? [...seg.tokens, ...splitTokens] : seg.tokens) {
      const hit = inspectToken(tok);
      if (hit) return hit;
    }
  }

  return null;
}

// ── Public control-file & state-key guard API ────────────────────────────────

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

function checkStateKeyAccess(cwd, toolName, call) {
  if (!call || typeof call !== "object") return null;
  if (toolName === "Read" || FILE_WRITE_TOOLS.has(toolName)) {
    const candidates = [call.file_path, call.path, call.notebook_path];
    for (const p of candidates) {
      if (typeof p === "string" && p) {
        const hit = matchProtectedStateKeyPath(p, cwd);
        if (hit) return hit;
      }
    }
    return null;
  }
  if (toolName === "Glob") {
    const searchPath = typeof call.path === "string" && call.path.trim() ? call.path : cwd;
    if (searchPath) {
      const pathHit = matchProtectedStateKeyPath(searchPath, cwd, cwd, null, { matchAncestors: true });
      if (pathHit) return pathHit;
    }
    if (typeof call.pattern === "string" && call.pattern) {
      const patHit = matchProtectedStateKeyPath(call.pattern, cwd, searchPath || cwd);
      if (patHit) return patHit;
    }
    return null;
  }
  if (toolName === "Grep") {
    const searchPath = typeof call.path === "string" && call.path.trim() ? call.path : cwd;
    if (searchPath) {
      const pathHit = matchProtectedStateKeyPath(searchPath, cwd, cwd, null, { matchAncestors: true });
      if (pathHit) return pathHit;
    }
    if (typeof call.glob === "string" && call.glob) {
      const globHit = matchProtectedStateKeyPath(call.glob, cwd, searchPath || cwd);
      if (globHit) return globHit;
    }
    return null;
  }
  if (toolName === "Bash" && typeof call.command === "string" && call.command) {
    return extractBashStateKeyTarget(cwd, call.command);
  }
  return null;
}

/**
 * Unconditional Role OS control-file & HMAC state-key protection (runs on every PreToolUse
 * call, independent of `ROLEOS_CAPABILITY_GATE`). Fails closed on unexpected evaluation errors.
 *
 * @param {string} cwd
 * @param {string} toolName
 * @param {object} toolInput
 * @returns {{ denied: boolean, action?: string, target?: string, reason?: string }}
 */
export function checkControlFileProtection(cwd, toolName, toolInput) {
  return withEvalCache(() => {
    try {
      const call = toolInput && typeof toolInput === "object" ? toolInput : {};

      // 1. Block ANY read/write/glob/grep/bash access to the out-of-repo HMAC state-key file/dir.
      const stateKeyHit = checkStateKeyAccess(cwd, toolName, call);
      if (stateKeyHit) {
        return {
          denied: true,
          action: "state-key:access",
          target: stateKeyHit,
          reason:
            `Role OS control-file protection: accessing session-state HMAC key path "${stateKeyHit}" is forbidden. ` +
            `Agents cannot read, copy, or modify the session-state signing key.`,
        };
      }

      // 2. Fast-path allow non-state-key Read/Glob/Grep calls.
      if (toolName === "Read" || toolName === "Glob" || toolName === "Grep") {
        return { denied: false };
      }

      // 3. Block Write/Edit/NotebookEdit/Bash mutations targeting Role OS control files/dirs.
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
  });
}

// ── Opt-in irreversible-action capability gate (token-based) ─────────────────

/** Opt-in flag, mirroring conformanceConsultEnabled(). Default OFF. */
export function capabilityGateEnabled() {
  const v = process.env.ROLEOS_CAPABILITY_GATE;
  return v === "1" || v === "true";
}

function hasSubcommandAfter(args, first, seconds) {
  const firstIdx = args.findIndex((a) => a.value === first);
  if (firstIdx === -1) return false;
  for (let i = firstIdx + 1; i < args.length; i++) {
    if (seconds.includes(args[i].value)) return true;
  }
  return false;
}

function addOpaqueGatedBinaryActions(bin, matched) {
  if (bin === "npm" || bin === "pnpm" || bin === "yarn") matched.add("npm:publish");
  else if (bin === "twine" || bin === "uv") matched.add("pypi:publish");
  else if (bin === "git") matched.add("git:push");
  else if (bin === "gh") {
    matched.add("gh:release");
    matched.add("gh:pr-create");
    matched.add("gh:repo-edit");
  } else if (bin === "gh-pages" || bin === "npx") {
    matched.add("pages:deploy");
  }
}

function checkCommandTokensGatedActions(commandTokens, seg, segments, segIdx, matched, depth, initVars, initTainted) {
  if (depth > MAX_SHELL_DEPTH) {
    matched.add("shell:depth-exceeded");
    return;
  }
  const { bin, binToken, args, hadWrapper } = unwrapCommandTokens(commandTokens);

  // Stdin-fed shells (`... | sh`, `sh -s`, `bash < script`, `bash <<< "..."`, bare `sh`)
  if (isStdinFedShell(seg, bin, args)) {
    if ((seg.opBefore === "|" || seg.opBefore === "|&") && segIdx > 0 && segments[segIdx - 1]) {
      const rendered = renderStaticProducerText(segments[segIdx - 1]);
      if (!rendered.opaque && rendered.text.trim()) {
        collectGatedActions(rendered.text, matched, depth + 1, initVars, initTainted);
      }
    }
    for (const ri of seg.redirInTargets || []) {
      if (ri.op === "<<<" && ri.token) {
        collectGatedActions(ri.token.value, matched, depth + 1, initVars, initTainted);
      }
    }
    matched.add("shell:stdin-exec");
    return;
  }

  // Recurse into shell wrappers (`bash -c`, `sh -c`, `eval`, `pwsh -Command`)
  for (const { script, positionalVars } of getShellWrapperScripts(bin, args)) {
    collectGatedActions(script, matched, depth + 1, mergeVarsWithPositional(initVars, positionalVars), initTainted);
  }

  // Cross-pipe `xargs`
  if (bin === "xargs") {
    const xargsInfo = parseXargsArgs(args);
    const upstream = extractUpstreamPipeValues(segments, segIdx, seg, xargsInfo);
    if (!upstream.opaque) {
      for (const synthTokens of buildXargsSyntheticTokenLists(xargsInfo, upstream)) {
        const synthSeg = { ...seg, commandTokens: synthTokens, opBefore: "", hasRedirIn: false, redirInTargets: [] };
        checkCommandTokensGatedActions(synthTokens, synthSeg, [], -1, matched, depth + 1, initVars, initTainted);
      }
    } else if (xargsInfo.subTokens.length > 0) {
      const sub = unwrapCommandTokens(xargsInfo.subTokens);
      const dynamicSub = Boolean(xargsInfo.replaceStr && sub.binToken && sub.binToken.value.includes(xargsInfo.replaceStr));
      const wrapperOnly = sub.hadWrapper && !sub.bin;
      if (dynamicSub || wrapperOnly || SHELL_WRAPPERS.has(sub.bin) || INLINE_INTERPRETERS.has(sub.bin) || sub.bin === "eval") {
        matched.add("shell:xargs-opaque");
      } else if (GATED_BINARY_NAMES.has(sub.bin) || sub.bin === "npx") {
        const subSeg = { ...seg, commandTokens: xargsInfo.subTokens, opBefore: "", hasRedirIn: false, redirInTargets: [] };
        checkCommandTokensGatedActions(xargsInfo.subTokens, subSeg, [], -1, matched, depth + 1, initVars, initTainted);
        // If no non-flag subcommand is already fixed (e.g. `cat args.txt | xargs git`), fail closed.
        const hasFixedSubcmd = sub.args.some((a) => !a.value.startsWith("-"));
        if (!hasFixedSubcmd || (xargsInfo.replaceStr && sub.args.some((a) => a.value.includes(xargsInfo.replaceStr)))) {
          addOpaqueGatedBinaryActions(sub.bin, matched);
        }
      }
    }
    return;
  }

  // `find` `-exec` / `-execdir` / `-ok` / `-okdir` clauses
  if (bin === "find") {
    const findInfo = parseFindArgs(args);
    for (const clause of findInfo.execClauses) {
      const clauseSeg = { ...seg, commandTokens: clause.tokens, opBefore: "", hasRedirIn: false, redirInTargets: [] };
      checkCommandTokensGatedActions(clause.tokens, clauseSeg, [], -1, matched, depth + 1, initVars, initTainted);
      if (clause.tokens[0] && clause.tokens[0].value.includes("{}")) {
        matched.add("shell:xargs-opaque");
      }
    }
    return;
  }

  // Brace expansion overflow on command word or gated binary args fails closed.
  if (binToken && binToken.hasBraceOverflow) {
    matched.add("shell:brace-overflow");
  }
  if ((GATED_BINARY_NAMES.has(bin) || bin === "npx") && args.some((a) => a.hasBraceOverflow)) {
    matched.add("shell:brace-overflow");
  }
  if (hadWrapper && !bin) return;

  const argVals = args.map((a) => a.value);
  // Distinguish a computed command from data passed to a fixed command.
  // In particular, the contents of a commit message are not a git verb.
  const fixedVerb = args[0] && !args[0].value.startsWith("-") &&
    !args[0].hasCommandSubst && !args[0].hasIndirectVar && !args[0].hasUnquotedGlob;
  const fixedAction = fixedVerb && (bin !== "gh" ||
    (args[1] && !args[1].value.startsWith("-") && !args[1].hasCommandSubst && !args[1].hasIndirectVar));
  // A computed action cannot be authorized by looking for a verb in
  // substitution source. Reuse the opaque-command grant requirements.
  if (!fixedAction && (GATED_BINARY_NAMES.has(bin) || bin === "npx") &&
      args.some(a => a.hasCommandSubst || a.hasIndirectVar)) {
    addOpaqueGatedBinaryActions(bin, matched);
  }
  const dynamicCmd = Boolean(binToken && (binToken.hasCommandSubst || binToken.hasIndirectVar));
  const subHintText = binToken
    ? binToken.substitutions.join(" ") + " " + (binToken.usedVars.map((n) => initVars?.get(n) || "").join(" "))
    : "";

  // Exact dequoted/expanded executable + subcommand matching
  if (bin === "npm" || bin === "pnpm" || bin === "yarn") {
    if (argVals.includes("publish")) matched.add("npm:publish");
  }
  if (bin === "twine" && argVals.includes("upload")) matched.add("pypi:publish");
  if (bin === "uv" && argVals.includes("publish")) matched.add("pypi:publish");
  if (bin === "gh") {
    if (hasSubcommandAfter(args, "release", ["create"])) matched.add("gh:release");
    if (hasSubcommandAfter(args, "pr", ["create"])) matched.add("gh:pr-create");
    if (hasSubcommandAfter(args, "repo", ["edit", "delete"])) matched.add("gh:repo-edit");
  }
  if (bin === "git") {
    if (argVals.includes("push")) matched.add("git:push");
  }
  if (bin === "gh-pages" || (bin === "npx" && argVals.includes("gh-pages"))) {
    matched.add("pages:deploy");
  }
  if (hasSubcommandAfter(commandTokens, "pages", ["deploy"])) {
    matched.add("pages:deploy");
  }

  // Obfuscated command word (e.g. `$(echo git) push`, `g$(echo it) push`, `${!cmd} push`, `c=$(echo npm); $c publish`)
  if (dynamicCmd) {
    if (argVals.includes("publish")) {
      if (subHintText.includes("uv")) matched.add("pypi:publish");
      else matched.add("npm:publish");
    }
    if (argVals.includes("upload")) matched.add("pypi:publish");
    if (argVals.includes("push")) matched.add("git:push");
    if (hasSubcommandAfter(args, "release", ["create"])) matched.add("gh:release");
    if (hasSubcommandAfter(args, "pr", ["create"])) matched.add("gh:pr-create");
    if (hasSubcommandAfter(args, "repo", ["edit", "delete"])) matched.add("gh:repo-edit");
    if (hasSubcommandAfter(args, "pages", ["deploy"])) matched.add("pages:deploy");
    if (GATED_BINARY_NAMES.has(commandBasename(subHintText.trim()))) {
      const lowHint = subHintText.toLowerCase();
      if (lowHint.includes("gh-pages")) matched.add("pages:deploy");
    }
  }
}

function checkSegmentGatedActions(seg, segments, segIdx, matched, depth, initVars, initTainted) {
  // Recurse into command substitutions (`$(...)`, backticks, `<(...)`, `>(...)`)
  for (const tok of seg.tokens) {
    for (const sub of tok.substitutions) {
      collectGatedActions(sub, matched, depth + 1, initVars, initTainted);
    }
  }
  for (const asg of seg.assignments) {
    for (const sub of asg.substitutions) {
      collectGatedActions(sub, matched, depth + 1, initVars, initTainted);
    }
  }
  checkCommandTokensGatedActions(seg.commandTokens, seg, segments, segIdx, matched, depth, initVars, initTainted);
}

function collectGatedActions(command, matched, depth = 0, initVars = null, initTainted = null) {
  if (typeof command !== "string" || !command) return matched;
  if (depth > MAX_SHELL_DEPTH) {
    matched.add("shell:depth-exceeded");
    return matched;
  }
  const { segments } = parseShellCommands(command, initVars, initTainted);
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    checkSegmentGatedActions(seg, segments, segIdx, matched, depth, seg.varsSnapshot, seg.taintedSnapshot);
  }
  return matched;
}

/**
 * Evaluate a Bash command string using the linear-time POSIX tokenizer (with dequoting,
 * escape handling, line continuation joining, variable tracking, shell wrappers, and
 * obfuscated command-substitution detection) and return the Set of matched gated action IDs.
 *
 * @param {string} command
 * @returns {Set<string>}
 */
export function matchGatedActionsInCommand(command) {
  const matched = new Set();
  return collectGatedActions(command, matched);
}

const _bashAction = (actionId) => (toolName, call) =>
  toolName === "Bash" &&
  typeof call?.command === "string" &&
  matchGatedActionsInCommand(call.command).has(actionId);

/**
 * The GATED SET — the irreversible / world-touching actions from the NAMED_COMPENSATORS standard.
 */
export const GATED_ACTIONS = [
  { id: "npm:publish", label: "npm/pnpm/yarn publish", test: _bashAction("npm:publish") },
  { id: "pypi:publish", label: "PyPI publish (twine/uv)", test: _bashAction("pypi:publish") },
  { id: "gh:release", label: "gh release create", test: _bashAction("gh:release") },
  { id: "gh:pr-create", label: "gh pr create", test: _bashAction("gh:pr-create") },
  { id: "gh:repo-edit", label: "gh repo edit/delete", test: _bashAction("gh:repo-edit") },
  { id: "git:push", label: "git push", test: _bashAction("git:push") },
  { id: "pages:deploy", label: "GitHub Pages / gh-pages deploy", test: _bashAction("pages:deploy") },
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
 * irreversible action (or write to a protected Role OS control file / access to the HMAC
 * state-key path) is DENIED (fail-closed). Any unexpected runtime error while enabled also
 * fails CLOSED (`{ denied: true }`).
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

    // Control-file / state-key / self-grant protection (skipped only when caller
    // already ran checkControlFileProtection for the exact same PreToolUse event).
    if (!opts.skipControlCheck) {
      const controlCheck = checkControlFileProtection(cwd, toolName, call);
      if (controlCheck.denied) {
        return controlCheck;
      }
    }

    if (toolName === "Bash" && typeof call.command === "string") {
      const actionIds = matchGatedActionsInCommand(call.command);
      for (const [failAction, failLabel] of Object.entries(FAIL_CLOSED_SHELL_GATES)) {
        if (actionIds.has(failAction)) {
          return {
            denied: true,
            action: failAction,
            reason:
              `Capability gate: ${failLabel} cannot be statically verified — failing closed. ` +
              `Use an explicit non-obfuscated command instead.`,
          };
        }
      }
      matched = GATED_ACTIONS.filter((a) => actionIds.has(a.id));
    } else {
      matched = GATED_ACTIONS.filter((a) => a.test(toolName, call));
    }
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
