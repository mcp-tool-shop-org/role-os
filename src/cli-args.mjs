// @ts-check
/**
 * Shared CLI argument parser — replaces duplicated `parseArgs` loops across
 * command modules and fixes the boolean-flag-before-positional swallowing bug.
 *
 * Works on Node >= 18.0.0 with zero external dependencies.
 */

/**
 * Parse `args` into `{ flags, positional }`.
 *
 * - Declared `booleanFlags` never consume the following positional argument
 *   (e.g. `roleos jury check --json validation.json` -> `{ flags: { json: true }, positional: ["validation.json"] }`).
 * - `--flag=value` explicitly assigns a value to `flag`.
 * - `--` ends flag parsing; all subsequent tokens go to `positional`.
 *
 * @param {string[]} args
 * @param {object} [options]
 * @param {Iterable<string>} [options.booleanFlags] - Flag names (without `--`) that take no value
 * @returns {{ flags: Record<string, string|boolean>, positional: string[] }}
 */
export function parseCliArgs(args, { booleanFlags = [] } = {}) {
  const booleans = new Set(booleanFlags);
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  /** @type {string[]} */
  const positional = [];
  const list = Array.isArray(args) ? args : [];

  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === "--") {
      for (let j = i + 1; j < list.length; j++) positional.push(list[j]);
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        const name = a.slice(2, eq);
        const val = a.slice(eq + 1);
        flags[name] = val;
      } else {
        const name = a.slice(2);
        if (booleans.has(name)) {
          flags[name] = true;
        } else {
          const next = list[i + 1];
          if (next !== undefined && !next.startsWith("--")) {
            flags[name] = next;
            i += 1;
          } else {
            flags[name] = true;
          }
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}
