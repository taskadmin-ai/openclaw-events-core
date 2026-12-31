// A pretend host for the tests of an event plugin: a clock, a chat, agent runs and a state
// file that survives `boot()`, as a real one survives a restart.

import { createEngine } from "./src/engine.js";
import { threadSessionKey } from "./src/runtime.js";

export const T0 = Date.UTC(2030, 0, 15, 12, 0, 0);

/**
 * `h.tick(ms)` moves the clock and runs one pass. `h.end(status)` ends the run that started
 * last. Tests read `h.sent`, `h.started`, `h.failures` and `h.logs`.
 *
 * @template {object} F
 * @param {{
 *   id?: string, rules: string, parse: (source: string) => import("./src/rules.js").ParsedRules<F>,
 *   settings: any, createAdapter: (now: () => number) => import("./src/engine.js").Adapter<F>, stopping?: () => boolean,
 * }} options
 */
export function testHost({ id = "test-events", rules, parse, settings, createAdapter, stopping }) {
  /** @type {string | undefined} */ let lastRules;
  /** @type {import("./src/engine.js").Logger} */
  const logger = { info: (m) => h.logs.push(m), warn: (m) => h.logs.push(m), error: (m) => h.logs.push(m) };
  const h = {
    clock: T0, rules, settings,
    sent: /** @type {any[]} */ ([]), started: /** @type {any[]} */ ([]),
    runs: /** @type {Record<string, "running" | "yielded" | "ok" | "error" | "unknown">} */ ({}),
    saved: /** @type {string | undefined} */ (undefined), /** The state from before an upgrade. */ kept: /** @type {string | undefined} */ (undefined), sendDown: false, startDown: false, startWithoutId: false,
    failures: /** @type {string[]} */ ([]), logs: /** @type {string[]} */ ([]), unreadable: /** @type {string | undefined} */ (undefined), noRules: false,
    engine: /** @type {ReturnType<typeof createEngine<F>>} */ (/** @type {unknown} */ (undefined)),
    hostStartedAt: 0,
    /** What the session of each run says about its end, once a restart has made the host forget the run. */
    sessions: /** @type {Record<string, "stop" | "aborted">} */ ({}), sessionDown: false, askSession: true,
    boot() {
      const now = () => h.clock;
      lastRules = undefined;
      h.engine = createEngine({
        id, settings: h.settings, now, stopping, logger, hostStartedAt: h.hostStartedAt, adapter: createAdapter(now),
        rulesStore: { async refresh() {
          if (h.noRules) return { rules: [], problems: [], changed: false, unreadable: "it cannot be read" };
          const changed = lastRules !== h.rules;
          lastRules = h.rules;
          return { ...parse(h.rules), changed, ...(h.unreadable ? { unreadable: h.unreadable } : {}) };
        } },
        store: { load: async () => (h.saved ? JSON.parse(h.saved) : {}), save: async (s) => { h.saved = JSON.stringify(s); }, keep: async () => { h.kept = h.saved; } },
        send: async (m) => {
          if (h.sendDown) throw new Error("chat is down");
          h.sent.push(m);
          return { messageId: `m${h.sent.length}` };
        },
        sessionKeyFor: (to, messageId) => threadSessionKey("main", to, messageId),
        startRun: async (r) => {
          if (h.startDown) throw new Error("refused");
          h.started.push(r);
          if (h.startWithoutId) return {};
          const runId = `run${h.started.length}`;
          h.runs[runId] = "running";
          return { runId };
        },
        checkRun: async ({ runId }) => h.runs[runId] ?? "unknown",
        ...(h.askSession ? { endedWell: async (/** @type {{ runId: string }} */ { runId }) => {
          if (h.sessionDown) throw new Error("the host is still starting");
          return h.sessions[runId] === "stop";
        } } : {}),
        health: { failure: (e) => { h.failures.push(e.message); }, ok: () => { h.failures.push("ok"); } },
      });
    },
    /** The Gateway restarts: every run in it is gone, and the host has forgotten how each of them went. */
    restart() {
      h.clock += 1000; // it takes a moment
      h.hostStartedAt = h.clock;
      for (const id of Object.keys(h.runs)) {
        // The session keeps how each run ended. The host answers "running" for a run it no longer has.
        h.sessions[id] ??= h.runs[id] === "ok" ? "stop" : "aborted";
        h.runs[id] = "running";
      }
      h.boot();
    },
    async tick(ms = 61_000) {
      h.clock += ms;
      await h.engine.tick();
    },
    /** @param {"ok" | "error" | "unknown"} [status] */
    end(status = "ok") { h.runs[`run${h.started.length}`] = status; },
    texts: () => h.sent.map((m) => /** @type {string} */ (m.text)),
    paused: () => h.texts().filter((t) => t.startsWith("⏸️")),
  };
  h.boot();
  return h;
}
