import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { detectBuildSystem, runBuildGateAsync, enforceBuildGateAsync } from "../src/swarm/build-gate.mjs";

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

// ── runBuildGateAsync & enforceBuildGateAsync (2dfb7e4c) ────────────────────

describe("runBuildGateAsync & enforceBuildGateAsync", () => {
  it("runs independent lint, typecheck, and test concurrently via Promise.all", async () => {
    const dir = makeTmpDir();
    try {
      const sleepCmd = `node -e "setTimeout(() => console.log('ok'), 120)"`;
      const result = await runBuildGateAsync(dir, {
        buildSystem: {
          type: "node",
          lintCmd: sleepCmd,
          typecheckCmd: sleepCmd,
          testCmd: sleepCmd,
        },
      });
      assert.equal(result.pass, true);
      assert.equal(result.vacuous, false);
      assert.equal(result.lint.status, "pass");
      assert.equal(result.typecheck.status, "pass");
      assert.equal(result.test.status, "pass");
      assert.ok(result.duration < 340, `expected concurrent execution (<340ms for 3x120ms), got ${result.duration}ms`);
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
