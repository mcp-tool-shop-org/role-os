#!/usr/bin/env node
/**
 * Role OS PreToolUse hook (repository dogfood seam).
 * Runs `onPreToolUse()` from `../../src/hooks.mjs` which enforces:
 *   1. Unconditional Role OS control-file write protection (fail-closed -> exit 2)
 *   2. Tamper-evident signed session state + role tool envelope (fail-closed -> exit 2)
 *   3. Opt-in capability gate (`ROLEOS_CAPABILITY_GATE`, fail-closed -> exit 2)
 *   4. Advisory route-card + Tool-Call Conformance floor (fail-open -> additionalContext + exit 0)
 *
 * Malformed stdin payloads and unexpected runtime errors ALWAYS fail closed (exit 2).
 */
import { readHookStdin } from "../../src/hook-utils.mjs";

try {
  const parsed = readHookStdin();
  if (!parsed.ok) {
    process.stderr.write(
      `[role-os hook] PreToolUse stdin was malformed (${parsed.error}) — failing closed.\n`,
    );
    process.exit(2);
  }
  const input = parsed.input;
  if (process.env.ROLEOS_TEST_FORCE_HOOK_ERROR === "1") {
    throw new Error("simulated hook failure");
  }

  const { onPreToolUse } = await import("../../src/hooks.mjs");
  const res = onPreToolUse({
    cwd: input.cwd || process.cwd(),
    tool_name: input.tool_name || "",
    tool_input: input.tool_input,
    session_id: input.session_id,
  });
  if (res && res.deny) {
    process.stderr.write((res.deny.reason || "Tool call denied by Role OS PreToolUse hook.") + "\n");
    process.exit(2);
  }
  if (res && res.addContext) {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: res.addContext },
    }));
  }
} catch (err) {
  process.stderr.write(
    `[role-os hook] PreToolUse hook failed (${err && err.message ? err.message : String(err)}) — failing closed.\n`,
  );
  process.exit(2);
}

process.exit(0);
