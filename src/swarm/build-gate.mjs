// @ts-check
/**
 * Build Gate — Detects build system and runs lint/typecheck/test verification.
 *
 * After every swarm wave, the build gate runs to ensure changes didn't break anything.
 * Auto-detects the build system from project files and runs appropriate commands.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec, execSync } from "node:child_process";

// ── Build system detection ──────────────────────────────────────────────────

/**
 * Detect the build system and available verification commands.
 * @param {string} cwd - Repository root directory
 * @returns {{ type: string, lintCmd: string|null, typecheckCmd: string|null, testCmd: string|null }}
 */
export function detectBuildSystem(cwd) {
  // Node.js (package.json)
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const scripts = pkg.scripts || {};
      return {
        type: "node",
        lintCmd: scripts.lint ? "npm run lint" : null,
        typecheckCmd: scripts.typecheck ? "npm run typecheck" : (scripts["type-check"] ? "npm run type-check" : null),
        testCmd: scripts.test ? "npm test" : null,
      };
    } catch {
      // Fall through
    }
  }

  // Rust (Cargo.toml)
  if (existsSync(join(cwd, "Cargo.toml"))) {
    return {
      type: "rust",
      lintCmd: "cargo clippy --all-targets -- -D warnings",
      typecheckCmd: "cargo check",
      testCmd: "cargo test",
    };
  }

  // Python (pyproject.toml or setup.py)
  if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "setup.py"))) {
    const hasRuff = existsSync(join(cwd, "pyproject.toml")) &&
      readFileSync(join(cwd, "pyproject.toml"), "utf8").includes("[tool.ruff]");
    return {
      type: "python",
      lintCmd: hasRuff ? "ruff check ." : null,
      typecheckCmd: null,
      testCmd: "pytest",
    };
  }

  // Go (go.mod)
  if (existsSync(join(cwd, "go.mod"))) {
    return {
      type: "go",
      lintCmd: "golangci-lint run",
      typecheckCmd: "go vet ./...",
      testCmd: "go test ./...",
    };
  }

  return { type: "unknown", lintCmd: null, typecheckCmd: null, testCmd: null };
}

// ── Build gate execution ────────────────────────────────────────────────────

/**
 * Run the build gate: lint → typecheck → test.
 * @param {string} cwd - Repository root directory
 * @param {object} [options]
 * @param {object} [options.buildSystem] - Override auto-detected build system
 * @param {number} [options.timeout] - Per-command timeout in ms (default: 120000)
 * @returns {{ pass: boolean, vacuous: boolean, reason: string|null, lint: StepResult, typecheck: StepResult, test: StepResult, duration: number }}
 *
 * @typedef {{ status: "pass"|"fail"|"skip", output: string, duration: number }} StepResult
 */
export function runBuildGate(cwd, options = {}) {
  const bs = options.buildSystem || detectBuildSystem(cwd);
  const timeout = options.timeout || 120_000;
  const start = Date.now();

  const lint = runStep(bs.lintCmd, cwd, timeout);
  const typecheck = runStep(bs.typecheckCmd, cwd, timeout);
  const test = runStep(bs.testCmd, cwd, timeout);

  // A gate that ran nothing verified nothing — fail loudly instead of
  // passing vacuously, so an undetected build system can't silently
  // disable the after-every-wave safety check (ANDON_AUTHORITY).
  const vacuous = lint.status === "skip" && typecheck.status === "skip" && test.status === "skip";
  const pass = !vacuous &&
    lint.status !== "fail" && typecheck.status !== "fail" && test.status !== "fail";

  return {
    pass,
    vacuous,
    reason: vacuous
      ? `No verification commands found (build system: ${bs.type}) — the gate could not verify anything. Add lint/typecheck/test commands or pass options.buildSystem.`
      : null,
    lint,
    typecheck,
    test,
    duration: Date.now() - start,
  };
}

/**
 * Format lint/typecheck/test status for the operator.
 * @param {ReturnType<typeof runBuildGate>} result
 * @returns {string}
 */
export function formatBuildGateStatus(result) {
  const line = (name, step) => `  ${name}: ${step.status}`;
  const headline = result.vacuous ? "vacuous" : result.pass ? "pass" : "fail";
  const lines = [
    `Build gate: ${headline}`,
    line("lint", result.lint),
    line("typecheck", result.typecheck),
    line("test", result.test),
  ];
  if (result.reason) lines.push(`  ${result.reason}`);
  return lines.join("\n");
}

/**
 * Run the build gate and refuse to proceed on fail or vacuous skip.
 * A gate that cannot fail is worse than no gate.
 * @param {string} cwd
 * @param {object} [options] - forwarded to runBuildGate
 * @returns {ReturnType<typeof runBuildGate>}
 */
export function enforceBuildGate(cwd, options = {}) {
  if (!cwd) {
    const err = new Error("Build gate blocked step completion: no cwd provided.");
    err.exitCode = 1;
    throw err;
  }
  const result = runBuildGate(cwd, options);
  const status = formatBuildGateStatus(result);
  if (!result.pass || result.vacuous) {
    console.log(status);
    const err = new Error(
      `Build gate blocked step completion (${result.vacuous ? "vacuous — ran nothing" : "fail"}).\n${status}`
    );
    err.exitCode = 1;
    throw err;
  }
  return result;
}

/**
 * Async build gate: runs independent lint, typecheck, and test commands concurrently via
 * `Promise.all` (using non-blocking child processes), falling back to sequential execution
 * for lock-sensitive toolchains such as Rust/Cargo (or when `options.sequential === true`).
 *
 * @param {string} cwd - Repository root directory
 * @param {object} [options]
 * @param {object} [options.buildSystem] - Override auto-detected build system
 * @param {number} [options.timeout] - Per-command timeout in ms (default: 120000)
 * @param {boolean} [options.sequential] - Force sequential execution (defaults true for rust)
 * @returns {Promise<{ pass: boolean, vacuous: boolean, reason: string|null, lint: StepResult, typecheck: StepResult, test: StepResult, duration: number }>}
 */
export async function runBuildGateAsync(cwd, options = {}) {
  const bs = options.buildSystem || detectBuildSystem(cwd);
  const timeout = options.timeout || 120_000;
  const sequential = options.sequential ?? (bs.type === "rust");
  const start = Date.now();

  let lint;
  let typecheck;
  let test;
  if (sequential) {
    lint = await runStepAsync(bs.lintCmd, cwd, timeout);
    typecheck = await runStepAsync(bs.typecheckCmd, cwd, timeout);
    test = await runStepAsync(bs.testCmd, cwd, timeout);
  } else {
    [lint, typecheck, test] = await Promise.all([
      runStepAsync(bs.lintCmd, cwd, timeout),
      runStepAsync(bs.typecheckCmd, cwd, timeout),
      runStepAsync(bs.testCmd, cwd, timeout),
    ]);
  }

  const vacuous = lint.status === "skip" && typecheck.status === "skip" && test.status === "skip";
  const pass = !vacuous &&
    lint.status !== "fail" && typecheck.status !== "fail" && test.status !== "fail";

  return {
    pass,
    vacuous,
    reason: vacuous
      ? `No verification commands found (build system: ${bs.type}) — the gate could not verify anything. Add lint/typecheck/test commands or pass options.buildSystem.`
      : null,
    lint,
    typecheck,
    test,
    duration: Date.now() - start,
  };
}

/**
 * Async version of `enforceBuildGate`: runs `runBuildGateAsync` and refuses to proceed on
 * fail or vacuous skip.
 *
 * @param {string} cwd
 * @param {object} [options] - forwarded to runBuildGateAsync
 * @returns {Promise<ReturnType<typeof runBuildGate>>}
 */
export async function enforceBuildGateAsync(cwd, options = {}) {
  if (!cwd) {
    const err = new Error("Build gate blocked step completion: no cwd provided.");
    err.exitCode = 1;
    throw err;
  }
  const result = await runBuildGateAsync(cwd, options);
  const status = formatBuildGateStatus(result);
  if (!result.pass || result.vacuous) {
    console.log(status);
    const err = new Error(
      `Build gate blocked step completion (${result.vacuous ? "vacuous — ran nothing" : "fail"}).\n${status}`
    );
    err.exitCode = 1;
    throw err;
  }
  return result;
}

/**
 * Run a single build step asynchronously via non-blocking `exec`.
 * @param {string|null} cmd
 * @param {string} cwd
 * @param {number} timeout
 * @returns {Promise<StepResult>}
 */
function runStepAsync(cmd, cwd, timeout) {
  if (!cmd) return Promise.resolve({ status: "skip", output: "", duration: 0 });

  const start = Date.now();
  return new Promise((resolve) => {
    exec(cmd, {
      cwd,
      timeout,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        const output = (stdout || "") + "\n" + (stderr || "");
        resolve({ status: "fail", output: output.slice(0, 2000), duration: Date.now() - start });
      } else {
        resolve({ status: "pass", output: (stdout || "").slice(0, 2000), duration: Date.now() - start });
      }
    });
  });
}

/**
 * Run a single build step.
 * @param {string|null} cmd
 * @param {string} cwd
 * @param {number} timeout
 * @returns {StepResult}
 */
function runStep(cmd, cwd, timeout) {
  if (!cmd) return { status: "skip", output: "", duration: 0 };

  const start = Date.now();
  try {
    const output = execSync(cmd, {
      cwd,
      timeout,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: "pass", output: output.slice(0, 2000), duration: Date.now() - start };
  } catch (err) {
    const output = (err.stdout || "") + "\n" + (err.stderr || "");
    return { status: "fail", output: output.slice(0, 2000), duration: Date.now() - start };
  }
}
