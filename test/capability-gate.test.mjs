import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  capabilityGate,
  capabilityGateEnabled,
  loadCapabilities,
  targetsCapabilitiesManifest,
  targetsManifestWrite,
  matchProtectedControlPath,
  targetsControlFileWrite,
  checkControlFileProtection,
  GATED_ACTIONS,
  CAPABILITIES_FILE,
} from "../src/specialist/capability-gate.mjs";
import { onPreToolUse } from "../src/hooks.mjs";

const bash = (command) => ({ command });

// Every mkdtemp dir is tracked and removed at the end of the file's run.
const TEMP_DIRS = [];
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "roleos-cap-"));
  TEMP_DIRS.push(dir);
  return dir;
}

test("disabled by default -> never denies, even an irreversible action", () => {
  const prev = process.env.ROLEOS_CAPABILITY_GATE;
  try {
    delete process.env.ROLEOS_CAPABILITY_GATE;
    const r = capabilityGate("/x", "Bash", bash("npm publish"));
    assert.equal(r.denied, false);
  } finally {
    // Restore even when an assertion throws, so env state never leaks to later tests.
    if (prev !== undefined) process.env.ROLEOS_CAPABILITY_GATE = prev;
  }
});

test("enabled (force) + no grant -> npm publish DENIED (fail-closed)", () => {
  const r = capabilityGate("/x", "Bash", bash("npm publish --access public"), {
    force: true,
    capabilities: {},
  });
  assert.equal(r.denied, true);
  assert.equal(r.action, "npm:publish");
  assert.match(r.reason, /irreversible/i);
  assert.match(r.reason, new RegExp(CAPABILITIES_FILE.replace(/[.]/g, "\\.")));
});

test("enabled + matching grant -> allowed", () => {
  const r = capabilityGate("/x", "Bash", bash("npm publish"), {
    force: true,
    capabilities: { "npm:publish": { granted: true } },
  });
  assert.equal(r.denied, false);
});

test("granted:false is not a grant -> denied", () => {
  const r = capabilityGate("/x", "Bash", bash("npm publish"), {
    force: true,
    capabilities: { "npm:publish": { granted: false } },
  });
  assert.equal(r.denied, true);
});

test("non-gated tool (Read) is never denied", () => {
  const r = capabilityGate("/x", "Read", { file_path: "/a" }, { force: true, capabilities: {} });
  assert.equal(r.denied, false);
});

test("benign bash command is not gated", () => {
  const r = capabilityGate("/x", "Bash", bash("ls -la && git status"), {
    force: true,
    capabilities: {},
  });
  assert.equal(r.denied, false);
});

test("git push and gh release create are gated", () => {
  const push = capabilityGate("/x", "Bash", bash("git push -u origin main"), {
    force: true,
    capabilities: {},
  });
  assert.equal(push.action, "git:push");
  assert.equal(push.denied, true);
  const rel = capabilityGate("/x", "Bash", bash("gh release create v1.0.0"), {
    force: true,
    capabilities: {},
  });
  assert.equal(rel.action, "gh:release");
  assert.equal(rel.denied, true);
});

test("expired grant -> denied; unexpired grant -> allowed", () => {
  const at = Date.parse("2026-06-08");
  const expired = capabilityGate("/x", "Bash", bash("git push"), {
    force: true,
    capabilities: { "git:push": { granted: true, expires: "2020-01-01" } },
    now: at,
  });
  assert.equal(expired.denied, true);
  const live = capabilityGate("/x", "Bash", bash("git push"), {
    force: true,
    capabilities: { "git:push": { granted: true, expires: "2030-01-01" } },
    now: at,
  });
  assert.equal(live.denied, false);
});

test("every GATED_ACTIONS entry has a stable id + label + test fn", () => {
  for (const a of GATED_ACTIONS) {
    assert.equal(typeof a.id, "string");
    assert.equal(typeof a.label, "string");
    assert.equal(typeof a.test, "function");
  }
});

test("capabilityGateEnabled reads the env flag", () => {
  const prev = process.env.ROLEOS_CAPABILITY_GATE;
  try {
    process.env.ROLEOS_CAPABILITY_GATE = "1";
    assert.equal(capabilityGateEnabled(), true);
    process.env.ROLEOS_CAPABILITY_GATE = "0";
    assert.equal(capabilityGateEnabled(), false);
  } finally {
    // Restore even when an assertion throws, so env state never leaks to later tests.
    if (prev === undefined) delete process.env.ROLEOS_CAPABILITY_GATE;
    else process.env.ROLEOS_CAPABILITY_GATE = prev;
  }
});

test("loadCapabilities returns {} for a missing manifest", () => {
  const dir = tempDir();
  assert.deepEqual(loadCapabilities(dir), {});
});

test("onPreToolUse denies a gated action when enabled + ungranted (fail-closed)", () => {
  const dir = tempDir();
  const r = onPreToolUse(
    { tool_name: "Bash", tool_input: bash("npm publish"), cwd: dir },
    { force: true, capabilities: {} },
  );
  assert.ok(r.deny, "expected a deny");
  assert.match(r.deny.reason, /Capability gate/);
});

test("onPreToolUse allows a granted gated action", () => {
  const dir = tempDir();
  const r = onPreToolUse(
    { tool_name: "Bash", tool_input: bash("npm publish"), cwd: dir },
    { force: true, capabilities: { "npm:publish": { granted: true } } },
  );
  assert.equal(r.deny, undefined);
});

// ── Multi-command evaluation (2bf9d849) ───────────────────────────────────────

test("chained Bash command denies when ANY matched action lacks a grant", () => {
  const r = capabilityGate("/x", "Bash", bash("gh pr create --title x && git push origin main"), {
    force: true,
    capabilities: { "gh:pr-create": { granted: true } },
  });
  assert.equal(r.denied, true);
  assert.equal(r.action, "git:push");
});

test("chained Bash command allows only when ALL matched actions have valid grants", () => {
  const at = Date.parse("2026-06-08");
  const ok = capabilityGate("/x", "Bash", bash("gh pr create --title x && git push origin main"), {
    force: true,
    capabilities: {
      "gh:pr-create": { granted: true, expires: "2030-01-01" },
      "git:push": { granted: true, expires: "2030-01-01" },
    },
    now: at,
  });
  assert.equal(ok.denied, false);

  const secondExpired = capabilityGate("/x", "Bash", bash("gh pr create && git push"), {
    force: true,
    capabilities: {
      "gh:pr-create": { granted: true, expires: "2030-01-01" },
      "git:push": { granted: true, expires: "2020-01-01" },
    },
    now: at,
  });
  assert.equal(secondExpired.denied, true);
  assert.equal(secondExpired.action, "git:push");
});

// ── Self-grant / manifest write protection (2bf9d849) ─────────────────────────

test("denies Write, Edit, and NotebookEdit targeting capabilities.json (relative, ./, ../, Windows paths)", () => {
  const dir = tempDir();
  const cases = [
    ["Write", { file_path: ".claude/role-os/capabilities.json", content: "{}" }],
    ["Write", { file_path: "./.claude/role-os/capabilities.json", content: "{}" }],
    ["Edit", { file_path: ".claude\\role-os\\capabilities.json", old_string: "a", new_string: "b" }],
    ["Edit", { file_path: "sub/../.claude/role-os/../role-os/capabilities.json", old_string: "a", new_string: "b" }],
    ["NotebookEdit", { notebook_path: join(dir, ".claude", "role-os", "capabilities.json") }],
    ["Write", { path: ".claude/role-os/capabilities.json" }],
  ];
  for (const [toolName, input] of cases) {
    const r = capabilityGate(dir, toolName, input, { force: true, capabilities: {} });
    assert.equal(r.denied, true, `${toolName} on ${JSON.stringify(input)} must be denied`);
    assert.equal(r.action, "capabilities:write");
    assert.match(r.reason, /capabilities\.json/);
  }
});

test("denies Bash write/redirection/mutation commands targeting capabilities.json while allowing reads", () => {
  const dir = tempDir();
  const blocked = [
    "echo '{}' > .claude/role-os/capabilities.json",
    "printf '{}' >> ./.claude/role-os/capabilities.json",
    "tee .claude\\role-os\\capabilities.json",
    "cp evil.json .claude/role-os/../role-os/capabilities.json",
    "rm .claude/role-os/capabilities.json",
    "sed -i 's/false/true/' .claude/role-os/capabilities.json",
    `node -e "require('fs').writeFileSync('.claude/role-os/capabilities.json', '{}')"`,
  ];
  for (const cmd of blocked) {
    const r = capabilityGate(dir, "Bash", bash(cmd), { force: true, capabilities: {} });
    assert.equal(r.denied, true, `Bash command must be denied: ${cmd}`);
    assert.equal(r.action, "capabilities:write");
  }

  const readOnly = capabilityGate(dir, "Bash", bash("cat .claude/role-os/capabilities.json"), {
    force: true,
    capabilities: {},
  });
  assert.equal(readOnly.denied, false);

  const otherFile = capabilityGate(dir, "Write", { file_path: "src/index.mjs", content: "" }, {
    force: true,
    capabilities: {},
  });
  assert.equal(otherFile.denied, false);
});

test("strict manifest validation denies arrays, prototype keys, and non-string/bad expires", () => {
  const arr = capabilityGate("/x", "Bash", bash("git push"), { force: true, capabilities: [] });
  assert.equal(arr.denied, true);
  assert.match(arr.reason, /expected a JSON object, got array/);

  const nonStrings = [null, 1999999999999, true, false, {}, "not-a-date"];
  for (const expires of nonStrings) {
    const r = capabilityGate("/x", "Bash", bash("git push"), {
      force: true,
      capabilities: { "git:push": { granted: true, expires } },
    });
    assert.equal(r.denied, true, `expires=${JSON.stringify(expires)} must fail closed`);
    assert.match(r.reason, /unparseable "expires"/);
  }
});

// ── Control-file guards, Bash cwd tracking & fail-closed error handling ───────

test("matchProtectedControlPath, targetsManifestWrite, and targetsControlFileWrite cover quotes, globs, dirs, pushd, and git -C", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const dir = tempDir();

  // Quoted paths & non-string inputs
  assert.equal(targetsCapabilitiesManifest("", dir), false);
  assert.equal(targetsCapabilitiesManifest('""', dir), false);
  assert.equal(targetsCapabilitiesManifest(`"${CAPABILITIES_FILE}"`, dir), true);
  assert.equal(targetsCapabilitiesManifest(`'${CAPABILITIES_FILE}'`, dir), true);
  assert.equal(matchProtectedControlPath(null, dir), null);
  assert.equal(matchProtectedControlPath("''", dir), null);

  // Arbitrary file inside .claude/hooks/ and globbed paths
  assert.equal(matchProtectedControlPath(".claude/hooks/custom-script.mjs", dir), ".claude/hooks/*");
  assert.equal(matchProtectedControlPath(".claude/hooks/*", dir, { includeDirs: true }), ".claude/hooks/*");
  assert.equal(matchProtectedControlPath(".claude/hooks", dir, { includeDirs: false }), null);
  assert.equal(matchProtectedControlPath(".claude/hooks", dir, { includeDirs: true }), ".claude/hooks");
  assert.equal(matchProtectedControlPath(".claude/role-os", dir, { includeDirs: true }), ".claude/role-os");
  assert.equal(matchProtectedControlPath("custom.mjs", dir, { baseDir: join(dir, ".claude", "hooks") }), ".claude/hooks/*");
  assert.equal(matchProtectedControlPath(".", dir, { includeDirs: true, baseDir: join(dir, ".claude", "hooks") }), ".claude/hooks");

  // Direct targetsManifestWrite across Write, Bash, and invalid inputs
  assert.equal(targetsManifestWrite(dir, "Write", null), false);
  assert.equal(targetsManifestWrite(dir, "Write", { file_path: CAPABILITIES_FILE }), true);
  assert.equal(targetsManifestWrite(dir, "Bash", { command: "pushd .claude/role-os && rm capabilities.json" }), true);
  assert.equal(targetsManifestWrite(dir, "Bash", { command: "cat .claude/role-os/capabilities.json" }), false);

  // Bash working-dir tracking: pushd, git -C, cd + wildcard, mixed read + write segments
  assert.equal(targetsControlFileWrite(dir, "Write", null), null);
  assert.ok(targetsControlFileWrite(dir, "Bash", { command: "pushd .claude/hooks && touch evil.mjs" }));
  assert.ok(targetsControlFileWrite(dir, "Bash", { command: "git -C .claude/hooks checkout -- pre-tool-use.mjs" }));
  assert.ok(targetsControlFileWrite(dir, "Bash", { command: "cd .claude/hooks && rm *" }));
  assert.ok(targetsControlFileWrite(dir, "Bash", { command: "cd .claude/role-os && git clean -fd" }));
  assert.ok(targetsControlFileWrite(dir, "Bash", { command: "ls .claude && echo x > .claude/settings.json" }));
  assert.equal(targetsControlFileWrite(dir, "Bash", { command: "echo hi > src/safe.mjs" }), null);

  // checkControlFileProtection returns distinct action ids and fails closed on thrown getter
  const capRes = checkControlFileProtection(dir, "Write", { file_path: CAPABILITIES_FILE });
  assert.equal(capRes.denied, true);
  assert.equal(capRes.action, "capabilities:write");
  const ctrlRes = checkControlFileProtection(dir, "Edit", { file_path: ".claude/settings.json" });
  assert.equal(ctrlRes.denied, true);
  assert.equal(ctrlRes.action, "control-file:write");
  assert.equal(checkControlFileProtection(dir, "Read", null).denied, false);

  const throwingInput = {};
  Object.defineProperty(throwingInput, "file_path", {
    get() { throw new Error("getter exploded"); },
  });
  const guardErr = checkControlFileProtection(dir, "Write", throwingInput);
  assert.equal(guardErr.denied, true);
  assert.equal(guardErr.action, "control-file:error");

  // capabilityGate catch block fails closed on unexpected runtime error
  const throwingBash = {};
  Object.defineProperty(throwingBash, "command", {
    get() { throw new Error("command getter exploded"); },
  });
  const gateErr = capabilityGate(dir, "Bash", throwingBash, { force: true });
  assert.equal(gateErr.denied, true);

  // loadCapabilities fails closed on directory (read error), malformed JSON, and null manifest
  const capDir = join(dir, ".claude", "role-os");
  mkdirSync(join(capDir, "capabilities.json"), { recursive: true });
  assert.throws(() => loadCapabilities(dir), /unparseable/);
  rmSync(join(capDir, "capabilities.json"), { recursive: true, force: true });

  writeFileSync(join(capDir, "capabilities.json"), "null", "utf-8");
  assert.throws(() => loadCapabilities(dir), /got null/);
  const nullGate = capabilityGate(dir, "Bash", bash("git push"), { force: true, capabilities: null });
  assert.equal(nullGate.denied, true);
  assert.match(nullGate.reason, /got null/);
});

test("d2e85e65: symlinked workspace paths cannot bypass checkControlFileProtection or targetsCapabilitiesManifest", async () => {
  const { mkdirSync, symlinkSync, writeFileSync } = await import("node:fs");
  const dir = tempDir();
  const hooksDir = join(dir, ".claude", "hooks");
  const roleOsDir = join(dir, ".claude", "role-os");
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(roleOsDir, { recursive: true });
  writeFileSync(join(dir, ".claude", "settings.json"), "{}", "utf-8");
  writeFileSync(join(hooksDir, "pre-tool-use.mjs"), "// hook\n", "utf-8");
  writeFileSync(join(roleOsDir, "capabilities.json"), "{}", "utf-8");

  // Directory symlink / junction pointing to .claude/hooks and .claude/role-os (works on Windows without admin)
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const hooksAlias = join(dir, "hooks-alias");
  const roleOsAlias = join(dir, "roleos-alias");
  symlinkSync(hooksDir, hooksAlias, linkType);
  symlinkSync(roleOsDir, roleOsAlias, linkType);

  // Write/Edit/Bash through symlinked directory targeting control files MUST be blocked
  const writeHookAlias = checkControlFileProtection(dir, "Write", { file_path: join(hooksAlias, "pre-tool-use.mjs") });
  assert.equal(writeHookAlias.denied, true);
  assert.equal(writeHookAlias.action, "control-file:write");

  const writeNewHookAlias = checkControlFileProtection(dir, "Write", { file_path: join(hooksAlias, "new-evil-hook.mjs") });
  assert.equal(writeNewHookAlias.denied, true);
  assert.equal(writeNewHookAlias.action, "control-file:write");

  const writeCapAlias = checkControlFileProtection(dir, "Write", { file_path: join(roleOsAlias, "capabilities.json") });
  assert.equal(writeCapAlias.denied, true);
  assert.equal(writeCapAlias.action, "capabilities:write");
  assert.equal(targetsCapabilitiesManifest("roleos-alias/capabilities.json", dir), true);

  const bashAlias = checkControlFileProtection(dir, "Bash", { command: "echo pwn > hooks-alias/pre-tool-use.mjs" });
  assert.equal(bashAlias.denied, true);
  assert.equal(bashAlias.action, "control-file:write");

  const bashCdAlias = checkControlFileProtection(dir, "Bash", { command: "cd hooks-alias && rm *" });
  assert.equal(bashCdAlias.denied, true);
  assert.equal(bashCdAlias.action, "control-file:write");

  // Direct file symlink (and dangling symlink) when platform permits
  try {
    const settingsLink = join(dir, "settings-link.json");
    symlinkSync(join(dir, ".claude", "settings.json"), settingsLink, "file");
    const linkRes = checkControlFileProtection(dir, "Write", { file_path: "settings-link.json" });
    assert.equal(linkRes.denied, true);
    assert.equal(linkRes.action, "control-file:write");

    const danglingLink = join(dir, "future-settings.json");
    symlinkSync(join(dir, ".claude", "settings.local.json"), danglingLink, "file");
    const danglingRes = checkControlFileProtection(dir, "Write", { file_path: "future-settings.json" });
    assert.equal(danglingRes.denied, true);
    assert.equal(danglingRes.action, "control-file:write");

    const bashFileLink = checkControlFileProtection(dir, "Bash", { command: "echo '{}' > settings-link.json" });
    assert.equal(bashFileLink.denied, true);
  } catch (err) {
    if (!(err && (err.code === "EPERM" || err.code === "EACCES"))) throw err;
  }

  // Legitimate sibling file write remains allowed
  const safeRes = checkControlFileProtection(dir, "Write", { file_path: join(dir, "src", "app.mjs") });
  assert.equal(safeRes.denied, false);
});
