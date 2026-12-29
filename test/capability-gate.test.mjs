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

test("d2e85e65 (R4): symlink + parent traversal (link/../hooks/...) and state-key access across Read/Glob/Grep/Write/Bash are blocked", async () => {
  const { mkdirSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const dir = tempDir();
  const agentsDir = join(dir, ".claude", "agents");
  const hooksDir = join(dir, ".claude", "hooks");
  const workspaceDir = join(dir, "workspace");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(dir, ".claude", "settings.json"), "{}", "utf-8");
  writeFileSync(join(hooksDir, "pre-tool-use.mjs"), "// hook\n", "utf-8");

  // Symlink workspace/link -> .claude/agents, then traverse via `../hooks/pre-tool-use.mjs` and `../settings.json`
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const linkPath = join(workspaceDir, "link");
  symlinkSync(agentsDir, linkPath, linkType);

  const traversalWrites = [
    ["Write", { file_path: "workspace/link/../hooks/pre-tool-use.mjs", content: "pwn" }],
    ["Edit", { file_path: "workspace/link/../settings.json", old_string: "a", new_string: "b" }],
    ["Write", { file_path: "workspace/link/../hooks/nonexistent-evil.mjs", content: "pwn" }],
    ["Write", { file_path: "workspace/link/../role-os/capabilities.json", content: "{}" }],
    ["Bash", { command: "echo pwn > workspace/link/../hooks/pre-tool-use.mjs" }],
    ["Bash", { command: "rm workspace/link/../settings.json" }],
    ["Bash", { command: "rm workspace/link/../hooks/*" }],
    ["Bash", { command: "cd workspace/link/../hooks && rm *" }],
  ];
  for (const [toolName, input] of traversalWrites) {
    const r = checkControlFileProtection(dir, toolName, input);
    assert.equal(r.denied, true, `symlink+.. bypass must be blocked: ${toolName} ${JSON.stringify(input)}`);
  }

  // State-key protection across Read, Glob, Grep, Write, Edit, NotebookEdit, Bash
  const prevKeyDir = process.env.ROLEOS_STATE_KEY_DIR;
  const keyDir = tempDir();
  const keyFile = join(keyDir, "state-key");
  writeFileSync(keyFile, "0".repeat(64) + "\n", "utf-8");
  process.env.ROLEOS_STATE_KEY_DIR = keyDir;
  try {
    const stateKeyBlocked = [
      ["Read", { file_path: keyFile }],
      ["Read", { file_path: "~/.role-os/state-key" }],
      ["Read", { file_path: join(homedir(), ".role-os", "state-key") }],
      ["Write", { file_path: keyFile, content: "evil" }],
      ["Edit", { file_path: keyFile, old_string: "0", new_string: "1" }],
      ["NotebookEdit", { notebook_path: keyFile }],
      ["Glob", { path: keyDir, pattern: "*" }],
      ["Glob", { path: "~/.role-os", pattern: "*" }],
      ["Glob", { pattern: "**/.role-os/state-key" }],
      ["Grep", { path: keyDir, pattern: "." }],
      ["Grep", { path: "~/.role-os", pattern: ".*" }],
      ["Bash", { command: "cat ~/.role-os/state-key" }],
      ["Bash", { command: "cat $HOME/.role-os/state-key" }],
      ["Bash", { command: "cat $ROLEOS_STATE_KEY_DIR/state-key" }],
      ["Bash", { command: "cat ~/.role-os/sta*" }],
      ["Bash", { command: "cd ~/.role-os && head state-key" }],
      ["Bash", { command: `cp "${keyFile}" /tmp/stolen` }],
      ["Bash", { command: `node -e "console.log(require('fs').readFileSync('${keyFile.replace(/\\/g, "/")}','utf8'))"` }],
    ];
    for (const [toolName, input] of stateKeyBlocked) {
      const r = checkControlFileProtection(dir, toolName, input);
      assert.equal(r.denied, true, `state-key access must be blocked: ${toolName} ${JSON.stringify(input)}`);
      assert.equal(r.action, "state-key:access", `expected state-key:access for ${toolName} ${JSON.stringify(input)}`);
    }

    // File symlink pointing to state-key must also be blocked on Read
    try {
      const keyLink = join(dir, "innocent.txt");
      symlinkSync(keyFile, keyLink, "file");
      const lr = checkControlFileProtection(dir, "Read", { file_path: "innocent.txt" });
      assert.equal(lr.denied, true);
      assert.equal(lr.action, "state-key:access");
    } catch (err) {
      if (!(err && (err.code === "EPERM" || err.code === "EACCES"))) throw err;
    }

    // Normal Read/Glob/Grep calls remain fast-path allowed
    assert.equal(checkControlFileProtection(dir, "Read", { file_path: "src/index.mjs" }).denied, false);
    assert.equal(checkControlFileProtection(dir, "Read", { file_path: ".claude/settings.json" }).denied, false);
    assert.equal(checkControlFileProtection(dir, "Glob", { pattern: "**/*.mjs" }).denied, false);
    assert.equal(checkControlFileProtection(dir, "Grep", { pattern: "TODO" }).denied, false);
  } finally {
    if (prevKeyDir === undefined) delete process.env.ROLEOS_STATE_KEY_DIR;
    else process.env.ROLEOS_STATE_KEY_DIR = prevKeyDir;
  }
});

test("49c25b55 (R4): Bash intra-word quoting, escapes, line continuations, globs, vars, substitutions, and wrappers cannot bypass guards", () => {
  const dir = tempDir();

  const controlBlocked = [
    // Intra-word quoting & escapes & line continuations
    `echo pwn > .cl"au"de/hooks/pre-tool-use.mjs`,
    `echo pwn > '.claude/set'"tings.json"`,
    `r'm' .cl"au"de/settings.json`,
    `t\\ee .claude/hooks/pre-tool-use.mjs`,
    `c"p" evil .claude/role-os/capabilities.json`,
    `se'd' -i 's/a/b/' .claude/settings.json`,
    `echo pwn > \\.claude/settings.json`,
    `echo pwn > .cl\\\naude/settings.json`,
    // Mid-path, leading, and character-class globs
    `rm .cl*ude/hooks/*`,
    `rm .claude/set*.json`,
    `rm .claude/*/pre-tool-use.mjs`,
    `rm .?laude/settings.json`,
    `rm .c[l]aude/settings.json`,
    `rm .claude/setting[s].json`,
    `rm .claude/setting?.json`,
    `rm .cl"au"de/set*.json`,
    `rm -rf .claude/role-*/cap*.json`,
    `rm .cl*`,
    // Variable assignments & expansions
    `d=.claude; rm $d/settings.json`,
    `d=.cl; d+=aude; rm "$d/settings.json"`,
    `export d=.claude; echo x > $d/hooks/pre-tool-use.mjs`,
    `cmd=rm; $cmd .claude/settings.json`,
    `d=.claude; cd $d/hooks && rm *`,
    // Command substitutions, indirect expansions, shell wrappers
    `rm $(echo .claude/settings.json)`,
    "rm `echo .claude/settings.json`",
    `echo x > $(echo .claude)/settings.json`,
    `f=$(echo .claude); rm $f/settings.json`,
    `eval "r'm' .cl\\"au\\"de/settings.json"`,
    `bash -ec "echo pwn > .claude/settings.json"`,
    `sh -c 'rm .cl*ude/settings.json'`,
  ];
  for (const cmd of controlBlocked) {
    const r = checkControlFileProtection(dir, "Bash", bash(cmd));
    assert.equal(r.denied, true, `control guard must block Bash: ${cmd}`);
  }

  const controlAllowed = [
    `rm -rf src/*.mjs`,
    `rm -rf dist/*`,
    `rm -rf **/*.tmp`,
    `echo "$(date)"`,
    `cat .claude/settings.json`,
    `grep -r "state-key" src/`,
    `git commit -m "fix push bug"`,
  ];
  for (const cmd of controlAllowed) {
    const r = checkControlFileProtection(dir, "Bash", bash(cmd));
    assert.equal(r.denied, false, `control guard must allow benign Bash: ${cmd} (got: ${r.reason})`);
  }

  // capabilityGate token-level bypasses
  const gateBlocked = [
    [`g'i't push origin main`, "git:push"],
    [`g"i"t p'u'sh`, "git:push"],
    [`g\\it p\\ush`, "git:push"],
    [`g\\\nit push`, "git:push"],
    [`n"p"m ''pu'bl'ish`, "npm:publish"],
    [`n\\pm p\\ublish`, "npm:publish"],
    [`g'h' p"r" cr'ea'te`, "gh:pr-create"],
    [`g"h" rel'ea'se cr"ea"te v1.0.0`, "gh:release"],
    [`tw'in'e upl'oa'd dist/*`, "pypi:publish"],
    [`u"v" pub'li'sh`, "pypi:publish"],
    [`gh-p'ag'es -d dist`, "pages:deploy"],
    [`cmd=git; $cmd push --force`, "git:push"],
    [`cmd='git push'; $cmd --force`, "git:push"],
    [`a=g; b=it; $a$b push`, "git:push"],
    [`$(echo git) push`, "git:push"],
    ["`echo npm` publish", "npm:publish"],
    [`\${!cmd} push`, "git:push"],
    [`g$(echo it) push`, "git:push"],
    [`cmd=$(echo git); $cmd push`, "git:push"],
    [`bash -c "g'i't p'u'sh"`, "git:push"],
    [`bash -ec "npm publish"`, "npm:publish"],
    [`eval "g\\it push"`, "git:push"],
    [`env FOO=1 g'i't push`, "git:push"],
  ];
  for (const [cmd, expectedAction] of gateBlocked) {
    const r = capabilityGate(dir, "Bash", bash(cmd), { force: true, capabilities: {} });
    assert.equal(r.denied, true, `capabilityGate must block: ${cmd}`);
    assert.equal(r.action, expectedAction, `expected ${expectedAction} for: ${cmd} (got ${r.action})`);
  }

  const gateAllowed = [
    `echo "git push"`,
    `echo "npm publish"`,
    `git commit -m "avoid git push"`,
    `echo "$(date)"`,
    `git commit -m "$(cat msg.txt)"`,
  ];
  for (const cmd of gateAllowed) {
    const r = capabilityGate(dir, "Bash", bash(cmd), { force: true, capabilities: {} });
    assert.equal(r.denied, false, `capabilityGate must allow benign Bash: ${cmd} (got: ${r.reason})`);
  }
});
