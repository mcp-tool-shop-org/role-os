import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  checkControlFileProtection, matchGatedActionsInCommand, parseShellCommands,
} from "../src/specialist/capability-gate.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "roleos-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reserved = join(dir, "sample", "reserved");
  mkdirSync(reserved, { recursive: true });
  mkdirSync(join(dir, "public", "docs"), { recursive: true });
  const previous = process.env.ROLEOS_STATE_KEY_DIR;
  process.env.ROLEOS_STATE_KEY_DIR = reserved;
  t.after(() => {
    if (previous === undefined) delete process.env.ROLEOS_STATE_KEY_DIR;
    else process.env.ROLEOS_STATE_KEY_DIR = previous;
  });
  return dir;
}

test("shell grammar identifies command heads without rewriting quoted arguments", () => {
  for (const prefix of ["if", "then", "elif", "else", "while", "until", "do", "!", "{"]) {
    const [seg] = parseShellCommands(prefix + " LANG=C echo 'then'").segments;
    assert.deepEqual(seg.commandTokens.map(a => a.value), ["echo", "then"]);
  }
  assert.equal(parseShellCommands("'if' echo").segments[0].commandTokens[0].value, "if");
});

test("unresolved action names require capabilities, literal status commands stay available", () => {
  for (const [bin, permission] of [
    ["git", "git:push"], ["npm", "npm:publish"], ["gh", "gh:release"],
    ["uv", "pypi:publish"], ["twine", "pypi:publish"],
  ]) {
    assert.ok(matchGatedActionsInCommand(bin + " $(printf status)").has(permission), bin);
    assert.equal(matchGatedActionsInCommand(bin + " --version").size, 0);
  }
  assert.ok(matchGatedActionsInCommand("gh pr $(printf list)").has("gh:pr-create"));
  assert.equal(matchGatedActionsInCommand("gh pr view $(printf 1)").size, 0);
  assert.equal(matchGatedActionsInCommand("env -S 'git status'").size, 0);
  for (const prefix of ["nice -n 2", "time -p", "setsid", "stdbuf -o L", "env -S git", "env --split-string=git"]) {
    const head = prefix.startsWith("env") ? prefix : prefix + " git";
    assert.ok(matchGatedActionsInCommand(head + " $(printf status)").has("git:push"), prefix);
    assert.equal(matchGatedActionsInCommand(head + " status").size, 0);
  }
});

test("recursive search and archive roots respect the configured fixture boundary", t => {
  const dir = fixture(t);
  const denied = command => checkControlFileProtection(dir, "Bash", { command }).denied;
  for (const flags of ["-d recurse", "-nd recurse", "-drecurse", "--directories=recurse", "--directories recurse", "--dereference-recursive"]) {
    assert.equal(denied("grep " + flags + " text sample"), true, flags);
    assert.equal(denied("grep " + flags + " text public"), false, flags);
  }
  for (const opt of ["-C sample", "-Csample", "--directory sample", "--directory=sample"]) {
    assert.equal(denied("tar -cf - " + opt + " ."), true, opt);
    assert.equal(denied("tar -cf - " + opt + " docs"), false, opt);
  }
  assert.equal(denied("dd if=sample/reserved/fixture.txt"), true);
  assert.equal(denied("dd if=public/fixture.txt"), false);
  assert.equal(denied("tar --directory"), true);
  assert.equal(denied("tar --file - -C public -- docs"), false);
  assert.equal(denied("env -S 'touch public/fixture.txt'"), false);
  assert.equal(denied("env -S 'cat public/docs/fixture.txt'"), false);
  assert.equal(denied("env -S 'cat sample/reserved/fixture.txt'"), true);
  assert.equal(denied("env -S 'echo $UNRESOLVED'"), true);
  assert.equal(denied("grep -R text missing"), false);
  assert.equal(denied("grep -R text public/docs"), false);
  assert.equal(denied("grep -R text public/*"), true);
  symlinkSync(join(dir, "public"), join(dir, "public", "back"), "junction");
  assert.equal(denied("grep -R text public"), false);
  symlinkSync(join(dir, "sample"), join(dir, "public", "docs", "alias"), "junction");
  assert.equal(denied("grep -R text public"), true);
  assert.equal(denied("grep -r text public"), false);
});

test("repository and scaffolded PreToolUse hooks enforce the same fixture policy", t => {
  const dir = fixture(t);
  const cli = fileURLToPath(new URL("../bin/roleos.mjs", import.meta.url));
  const init = spawnSync(process.execPath, [cli, "init", "claude"], {
    cwd: dir, encoding: "utf8", timeout: 15000,
    env: { ...process.env, HOME: dir, USERPROFILE: dir },
  });
  assert.equal(init.status, 0, init.stderr);
  const repo = fileURLToPath(new URL("../.claude/hooks/pre-tool-use.mjs", import.meta.url));
  for (const entry of [repo, join(dir, ".claude", "hooks", "pre-tool-use.mjs")]) {
    const run = command => spawnSync(process.execPath, [entry], {
      cwd: dir, encoding: "utf8", timeout: 15000,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir }),
      env: { ...process.env, ROLEOS_CAPABILITY_GATE: "1", HOME: dir, USERPROFILE: dir },
    });
    const read = run("bash -O extglob -c 'git status'");
    assert.equal(read.status, 0, read.stderr);
    const plain = run("env -S 'git status'");
    assert.equal(plain.status, 0, plain.stderr);
    const action = run("bash -O extglob -c 'git $(printf status)'");
    assert.equal(action.status, 2, action.stderr);
    assert.match(action.stderr, /capability gate/i);
    const search = run("grep --directories=recurse text sample");
    assert.equal(search.status, 2, search.stderr);
    assert.match(search.stderr, /control-file protection/i);
    const input = run("dd if=sample/reserved/fixture.txt");
    assert.equal(input.status, 2, input.stderr);
    assert.match(input.stderr, /control-file protection/i);
    console.log("PROOF", entry === repo ? "repository" : "scaffold", "read=0 dynamic=2 recursive=2 reserved-input=2");
  }
});
