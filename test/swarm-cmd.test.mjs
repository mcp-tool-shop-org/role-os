import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createPersistentRun, loadRun, saveRun } from "../src/run.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, "..", "bin", "roleos.mjs");

function runCli(args, cwd) {
  return spawnSync("node", [CLI, ...args], {
    cwd,
    encoding: "utf-8",
    timeout: 20_000,
  });
}

function makeNodeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "roleos-swarm-cmd-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "demo-swarm-repo",
    scripts: {
      lint: "node -e \"console.log('lint-ok')\"",
      test: "node -e \"console.log('test-ok')\"",
    },
  }));
  writeFileSync(join(dir, "src", "index.mjs"), "export const x = 1;\n");
  writeFileSync(join(dir, "test", "index.test.mjs"), "console.log('ok');\n");
  return dir;
}

describe("swarm CLI subcommands (6a3c1bd3)", () => {
  it("help, manifest (missing -> --generate -> show -> already exists)", () => {
    const dir = makeNodeRepo();
    try {
      const help = runCli(["swarm", "help"], dir);
      assert.equal(help.status, 0);
      assert.match(help.stdout, /Dogfood Swarm/);
      assert.match(help.stdout, /roleos swarm verify/);

      const missing = runCli(["swarm", "manifest"], dir);
      assert.equal(missing.status, 0);
      assert.match(missing.stdout, /No swarm-manifest\.json found/);

      const gen = runCli(["swarm", "manifest", "--generate"], dir);
      assert.equal(gen.status, 0);
      assert.match(gen.stdout, /Generated swarm-manifest\.json/);
      assert.ok(existsSync(join(dir, "swarm-manifest.json")));

      const genAgain = runCli(["swarm", "manifest", "--generate"], dir);
      assert.equal(genAgain.status, 0);
      assert.match(genAgain.stdout, /Manifest already exists/);

      const show = runCli(["swarm", "manifest"], dir);
      assert.equal(show.status, 0);
      assert.match(show.stdout, /Swarm Manifest:/);
      assert.match(show.stdout, /Manifest is valid/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("findings, approve, and verify across missing-run, open-finding fail, and clean pass paths", async () => {
    const dir = makeNodeRepo();
    try {
      // No runs yet -> findings/approve report cleanly, verify fails without manifest
      assert.match(runCli(["swarm", "findings"], dir).stdout, /No swarm runs found/);
      assert.match(runCli(["swarm", "approve"], dir).stdout, /No swarm runs found/);
      assert.equal(runCli(["swarm", "verify"], dir).status, 1);

      // Generate manifest -> verify still fails because no swarm run exists yet
      assert.equal(runCli(["swarm", "manifest", "--generate"], dir).status, 0);
      const verifyNoRun = runCli(["swarm", "verify"], dir);
      assert.equal(verifyNoRun.status, 1);
      assert.match(verifyNoRun.stdout, /No swarm run/);

      // Start a swarm run
      const manifest = JSON.parse(readFileSync(join(dir, "swarm-manifest.json"), "utf-8"));
      const run = await createPersistentRun("dogfood swarm demo", dir, {
        forceMission: "dogfood-swarm",
        manifest,
      });

      // No findings yet, no gate waiting yet
      assert.match(runCli(["swarm", "findings"], dir).stdout, /No findings captured yet/);
      assert.match(runCli(["swarm", "approve"], dir).stdout, /No gate currently waiting for approval/);

      // Record a wave-report with an open HIGH finding -> findings shows it, verify FAILS
      const waveStep = run.steps.find((s) => s.produces === "wave-report");
      waveStep.status = "completed";
      waveStep.artifact = "wave-1.md";
      writeFileSync(
        join(dir, "wave-1.md"),
        "# Wave Report\n\n## Findings\n- [HIGH] F-1: open issue in src/index.mjs\n",
      );
      saveRun(dir, run);

      const findingsOut = runCli(["swarm", "findings"], dir);
      assert.equal(findingsOut.status, 0);
      assert.match(findingsOut.stdout, /Swarm Findings/);
      assert.match(findingsOut.stdout, /F-1/);

      const verifyFail = runCli(["swarm", "verify"], dir);
      assert.equal(verifyFail.status, 1);
      assert.match(verifyFail.stdout, /Phase 9 verification failed/);

      // Resolve finding + activate user-approval gate -> approve records approval, verify PASSES
      writeFileSync(
        join(dir, "wave-1.md"),
        "# Wave Report\n\n## Findings\n- [HIGH] F-1: fixed issue in src/index.mjs (fixed)\n",
      );
      const userGate = run.steps.find((s) => s.isGate && s.userApproval);
      userGate.status = "active";
      saveRun(dir, run);

      const approveRes = runCli(["swarm", "approve"], dir);
      assert.equal(approveRes.status, 0);
      assert.match(approveRes.stdout, /Approved:/);
      const reloaded = loadRun(dir, run.id);
      const reloadedGate = reloaded.steps.find((s) => s.index === userGate.index);
      assert.equal(reloadedGate.userApprovalStatus, "approved");

      const verifyPass = runCli(["swarm", "verify"], dir);
      assert.equal(verifyPass.status, 0, `expected verify pass, got:\n${verifyPass.stdout}\n${verifyPass.stderr}`);
      assert.match(verifyPass.stdout, /Phase 9 verification passed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
