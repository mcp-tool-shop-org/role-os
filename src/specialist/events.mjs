/**
 * Specialist event log — append-only JSONL of operator actions (promote, rollback, halt,
 * clear-halt) and shadow-probe outcomes. Default path:
 * `<repo>/.role-os/specialist-events.jsonl`. Override with `ROLEOS_SPECIALIST_EVENTS_PATH`.
 *
 * Hides one secret family: the history representation. Operators read the log; the rest of
 * the tier sees `appendEvent` / `readEvents` and does not parse JSONL.
 */

import { appendFileSync, readFileSync, existsSync, mkdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @typedef {object} SpecialistEvent
 * @property {string} kind         one of: promote | rollback | halt | clear-halt | shadow-probe
 * @property {string} role
 * @property {string} ts           ISO-8601
 * @property {object} [data]       kind-specific payload
 */

/** Append a single event to the log. Creates the parent directory if needed. */
export function appendEvent(path, event) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(event) + "\n", "utf8");
}

/**
 * Read events from the log, optionally filtered. Returns events in file order (oldest
 * first). Lines that don't parse as JSON are skipped silently — the log is operator-edited
 * in a pinch.
 *
 * @param {string} path
 * @param {object} [filter]
 * @param {string} [filter.role]
 * @param {string|string[]} [filter.kind]
 * @returns {SpecialistEvent[]}
 */
export function readEvents(path, filter = {}) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const kindSet = filter.kind
    ? new Set(Array.isArray(filter.kind) ? filter.kind : [filter.kind])
    : null;
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let ev;
    try { ev = JSON.parse(s); } catch { continue; }
    if (!ev || typeof ev !== "object") continue;
    if (filter.role && ev.role !== filter.role) continue;
    if (kindSet && !kindSet.has(ev.kind)) continue;
    out.push(ev);
  }
  return out;
}

/**
 * Read events backwards from the end of the JSONL log in fixed byte chunks, stopping as soon as
 * `limit` matching events are collected OR an event matching `stopOnKind` (for `role`, when
 * specified) is encountered. Returns events in chronological order (oldest first).
 *
 * Splits strictly on newline byte `0x0A` before UTF-8 decoding so multi-byte characters spanning
 * chunk boundaries are never corrupted, and avoids reading the beginning of large event logs.
 *
 * @param {string} path
 * @param {object} [options]
 * @param {string} [options.role]
 * @param {string|string[]} [options.kind]
 * @param {string|string[]} [options.stopOnKind]
 * @param {number} [options.limit]
 * @param {number} [options.chunkSize]
 * @returns {SpecialistEvent[]}
 */
export function readEventsTail(path, options = {}) {
  const { role, kind, stopOnKind, limit = Infinity, chunkSize = 8192 } = options;
  if (limit <= 0 || !existsSync(path)) return [];

  const kindSet = kind
    ? new Set(Array.isArray(kind) ? kind : [kind])
    : null;
  const stopKindSet = stopOnKind
    ? new Set(Array.isArray(stopOnKind) ? stopOnKind : [stopOnKind])
    : null;
  const chunk = Math.max(64, Number.isInteger(chunkSize) && chunkSize > 0 ? chunkSize : 8192);

  const collected = [];
  let done = false;

  function processLineBuf(lineBuf) {
    const s = lineBuf.toString("utf8").trim();
    if (!s) return;
    let ev;
    try { ev = JSON.parse(s); } catch { return; }
    if (!ev || typeof ev !== "object") return;
    if (role && ev.role !== role) return;
    if (stopKindSet && stopKindSet.has(ev.kind)) {
      done = true;
      return;
    }
    if (kindSet && !kindSet.has(ev.kind)) return;
    collected.push(ev);
    if (collected.length >= limit) {
      done = true;
    }
  }

  const fd = openSync(path, "r");
  try {
    let pos = fstatSync(fd).size;
    if (pos === 0) return [];
    let remainderBuf = Buffer.alloc(0);

    while (pos > 0 && !done) {
      const readSize = Math.min(chunk, pos);
      pos -= readSize;
      const buf = Buffer.allocUnsafe(readSize);
      let totalRead = 0;
      while (totalRead < readSize) {
        const n = readSync(fd, buf, totalRead, readSize - totalRead, pos + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      const chunkBuf = totalRead === readSize ? buf : buf.subarray(0, totalRead);
      const combined = remainderBuf.length > 0 ? Buffer.concat([chunkBuf, remainderBuf]) : chunkBuf;

      let end = combined.length;
      while (!done) {
        const nl = end > 0 ? combined.lastIndexOf(0x0a, end - 1) : -1;
        if (nl === -1) {
          if (pos > 0) {
            remainderBuf = Buffer.from(combined.subarray(0, end));
          } else {
            processLineBuf(combined.subarray(0, end));
            remainderBuf = Buffer.alloc(0);
          }
          break;
        }
        processLineBuf(combined.subarray(nl + 1, end));
        end = nl;
        if (end === 0) {
          remainderBuf = Buffer.alloc(0);
          break;
        }
      }
    }
  } finally {
    closeSync(fd);
  }

  collected.reverse();
  return collected;
}
