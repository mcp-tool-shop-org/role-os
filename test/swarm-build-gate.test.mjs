import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  detectBuildSystem,
  runBuildGate,
  enforceBuildGate,
  runBuildGateAsync,
  enforceBuildGateAsync,
} from "../src/swarm/build-gate.mjs";
import {
  runCompletionGates,
  runCompletionGatesAsync,
  completeStepAsync,
} from "../src/mission-run.mjs";
import {
  createPersistentRun,
  startNext,
  completeCurrentStep,
  completeCurrentStepAsync,
} from "../src/run.mjs";

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), "build-gate-test-"));
}

// ── detectBuildSystem ───────────────────────────────────────────────────────

describe("detectBuildSystem", () => {
  it("detects Node.js with npm scripts", () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      scripts: { lint: "eslint .", typecheck: "tsc --noEmit", test: "vitest" },
    }));
    const bs = detectBuildSystem(dir);
    assert.equal(bs.type, "node");
    assert.equal(bs.lintCmd, "npm run lint");
    assert.equal(bs.typecheckCmd, "npm run typecheck");
    assert.equal(bs.testCmd, "npm test");
    rmSync(dir, { recursive: true });
  });

  it("handles missing scripts gracefully", () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: {} }));
    const bs = detectBuildSystem(dir);
    assert.equal(bs.type, "node");
    assert.equal(bs.lintCmd, null);
    assert.equal(bs.typecheckCmd, null);
    assert.equal(bs.testCmd, null);
    rmSync(dir, { recursive: true });
  });

  it("detects Rust build system from Cargo.toml", () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "Cargo.toml"), "[package]\nname = \"test\"\n");
    const bs = detectBuildSystem(dir);
    assert.equal(bs.type, "rust");
    assert.ok(bs.lintCmd.includes("clippy"));
    assert.ok(bs.typecheckCmd.includes("cargo check"));
    assert.ok(bs.testCmd.includes("cargo test"));
    rmSync(dir, { recursive: true });
  });

  it("detects Python build system from pyproject.toml", () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "pyproject.toml"), "[project]\nname = \"test\"\n");
    const bs = detectBuildSystem(dir);
    assert.equal(bs.type, "python");
    assert.equal(bs.testCmd, "pytest");
    rmSync(dir, { recursive: true });
  });

  it("detects Python with ruff", () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "pyproject.toml"), "[project]\nname = \"test\"\n\n[tool.ruff]\nline-length = 120\n");
    const bs = detectBuildSystem(dir);
    assert.equal(bs.type, "python");
    assert.ok(bs.lintCmd.includes("ruff"));
    rmSync(dir, { recursive: true });
  });

  it("detects Go build system from go.mod", () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "go.mod"), "module test\n\ngo 1.21\n");
    const bs = detectBuildSystem(dir);
    assert.equal(bs.type, "go");
    assert.ok(bs.testCmd.includes("go test"));
    rmSync(dir, { recursive: true });
  });

  it("returns unknown for empty directory", () => {
    const dir = makeTmpDir();
    const bs = detectBuildSystem(dir);
    assert.equal(bs.type, "unknown");
    assert.equal(bs.lintCmd, null);
    assert.equal(bs.typecheckCmd, null);
    assert.equal(bs.testCmd, null);
    rmSync(dir, { recursive: true });
  });

  it("detects type-check script as alternative to typecheck", () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      scripts: { "type-check": "tsc --noEmit" },
    }));
    const bs = detectBuildSystem(dir);
    assert.equal(bs.typecheckCmd, "npm run type-check");
    rmSync(dir, { recursive: true });
  });
});

// ── runBuildGateAsync & enforceBuildGateAsync (2dfb7e4c, 6a3c1bd3) ──────────

describe("runBuildGateAsync & enforceBuildGateAsync", () => {
  it("runs independent lint, typecheck, and test concurrently via Promise.all (deterministic overlap proof)", async () => {
    const dir = makeTmpDir();
    try {
      // Each child writes its [start, end] timestamps while sleeping 180ms so we prove
      // genuine temporal overlap (max(start) < min(end)) regardless of host CPU load.
      const markerCmd = (name) =>
        `node -e "const fs=require('node:fs');const s=Date.now();setTimeout(()=>{fs.writeFileSync('${name}.json',JSON.stringify({s,e:Date.now()}));console.log('ok');},180)"`;
      const result = await runBuildGateAsync(dir, {
        buildSystem: {
          type: "node",
          lintCmd: markerCmd("lint"),
          typecheckCmd: markerCmd("typecheck"),
          testCmd: markerCmd("test"),
        },
      });
      assert.equal(result.pass, true);
      assert.equal(result.vacuous, false);
      assert.equal(result.lint.status, "pass");
      assert.equal(result.typecheck.status, "pass");
      assert.equal(result.test.status, "pass");

      const intervals = ["lint", "typecheck", "test"].map((n) =>
        JSON.parse(readFileSync(join(dir, `${n}.json`), "utf-8")),
      );
      const maxStart = Math.max(...intervals.map((i) => i.s));
      const minEnd = Math.min(...intervals.map((i) => i.e));
      assert.ok(
        maxStart < minEnd,
        `expected overlapping concurrent execution (maxStart=${maxStart} < minEnd=${minEnd}), intervals=${JSON.stringify(intervals)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports sequential fallback for lock-sensitive toolchains like rust", async () => {
    const dir = makeTmpDir();
    try {
      const result = await runBuildGateAsync(dir, {
        buildSystem: {
          type: "rust",
          lintCmd: `node -e "console.log('clippy')"`,
          typecheckCmd: `node -e "console.log('check')"`,
          testCmd: `node -e "console.log('test')"`,
        },
      });
      assert.equal(result.pass, true);
      assert.equal(result.vacuous, false);
      assert.equal(result.lint.status, "pass");
      assert.equal(result.typecheck.status, "pass");
      assert.equal(result.test.status, "pass");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects vacuous gate and rejects in enforceBuildGateAsync", async () => {
    const dir = makeTmpDir();
    try {
      const res = await runBuildGateAsync(dir, {
        buildSystem: { type: "unknown", lintCmd: null, typecheckCmd: null, testCmd: null },
      });
      assert.equal(res.vacuous, true);
      assert.equal(res.pass, false);
      assert.ok(res.reason);

      await assert.rejects(
        () => enforceBuildGateAsync(dir, {
          buildSystem: { type: "unknown", lintCmd: null, typecheckCmd: null, testCmd: null },
        }),
        /vacuous/,
      );
      await assert.rejects(() => enforceBuildGateAsync(""), /no cwd provided/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails gate and rejects in enforceBuildGateAsync when a command exits non-zero", async () => {
    const dir = makeTmpDir();
    try {
      const bs = {
        type: "node",
        lintCmd: `node -e "console.log('lint ok')"`,
        typecheckCmd: null,
        testCmd: `node -e "console.error('boom'); process.exit(1)"`,
      };
      const res = await runBuildGateAsync(dir, { buildSystem: bs });
      assert.equal(res.pass, false);
      assert.equal(res.vacuous, false);
      assert.equal(res.lint.status, "pass");
      assert.equal(res.typecheck.status, "skip");
      assert.equal(res.test.status, "fail");
      assert.match(res.test.output, /boom/);

      await assert.rejects(() => enforceBuildGateAsync(dir, { buildSystem: bs }), /fail/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Synchronous runBuildGate, enforceBuildGate & >1 MiB output (6a3c1bd3) ───

describe("synchronous runBuildGate, enforceBuildGate, and step completion gates (6a3c1bd3, 2dfb7e4c)", () => {
  it("passes, fails, rejects vacuous, rejects missing cwd, and handles >1 MiB stdout in sync runStep", () => {
    const dir = makeTmpDir();
    try {
      const passRes = runBuildGate(dir, {
        buildSystem: {
          type: "node",
          lintCmd: `node -e "console.log('ok')"`,
          typecheckCmd: null,
          // Emit > 1.2 MiB stdout to prove 16 MiB maxBuffer in sync runStep
          testCmd: `node -e "process.stdout.write('x'.repeat(1300000))"`,
        },
      });
      assert.equal(passRes.pass, true);
      assert.equal(passRes.vacuous, false);
      assert.equal(passRes.test.status, "pass");
      assert.equal(passRes.test.output.length, 2000);

      const failBs = {
        type: "node",
        lintCmd: null,
        typecheckCmd: null,
        testCmd: `node -e "console.error('sync-fail'); process.exit(1)"`,
      };
      const failRes = runBuildGate(dir, { buildSystem: failBs });
      assert.equal(failRes.pass, false);
      assert.match(failRes.test.output, /sync-fail/);
      assert.throws(() => enforceBuildGate(dir, { buildSystem: failBs }), /fail/);

      const vacBs = { type: "unknown", lintCmd: null, typecheckCmd: null, testCmd: null };
      assert.throws(() => enforceBuildGate(dir, { buildSystem: vacBs }), /vacuous/);
      assert.throws(() => enforceBuildGate(""), /no cwd provided/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces buildGate in runCompletionGates, runCompletionGatesAsync, completeStepAsync, completeCurrentStep, and completeCurrentStepAsync", async () => {
    const dir = makeTmpDir();
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        scripts: {
          lint: "node -e \"console.log('lint-ok')\"",
          test: "node -e \"console.log('test-ok')\"",
        },
      }));

      const step = { role: "Backend Engineer", buildGate: true, isGate: false };
      const syncGates = runCompletionGates(step, "diff.md", dir);
      assert.equal(syncGates.buildGateResult.pass, true);

      const asyncGates = await runCompletionGatesAsync(step, "diff.md", dir);
      assert.equal(asyncGates.buildGateResult.pass, true);

      // completeStepAsync with buildGate: true
      const memRun = {
        id: "run-bg-1",
        status: "running",
        steps: [
          { index: 0, role: "Backend Engineer", produces: "diff", status: "active", buildGate: true, isGate: false },
        ],
      };
      const completedMem = await completeStepAsync(memRun, "diff.md", "ok", dir);
      assert.equal(completedMem.status, "completed");
      assert.equal(completedMem.buildGateResult.pass, true);

      // completeCurrentStep & completeCurrentStepAsync on persistent run with buildGate: true
      const run1 = await createPersistentRun("fix bug", dir);
      const s1 = startNext(run1, dir);
      s1.buildGate = true;
      const done1 = completeCurrentStep(run1, "fix.md", "sync", dir);
      assert.equal(done1.buildGateResult.pass, true);

      const s2 = startNext(run1, dir);
      if (s2) {
        s2.buildGate = true;
        const done2 = await completeCurrentStepAsync(run1, "test.md", "async", dir);
        assert.equal(done2.buildGateResult.pass, true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
