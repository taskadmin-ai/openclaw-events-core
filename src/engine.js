// The engine: decides what starts, when it counts as finished, and what is announced. It
// knows no system by name. What to look for comes from a source, and all I/O is passed in, so
// every rule here can be tested without a network or a Gateway.

import { RateLimited, SourceError } from "./errors.js";
import { count, errorText, handoff, label as asLabel, marked, pauseMessage, plural } from "./messages.js";

/**
 * @typedef {import("./rules.js").ReportTo} ReportTo
 * @typedef {import("./rules.js").Problem} RuleProblem
 * @typedef {{ info(m: string): void, warn(m: string): void, error(m: string): void }} Logger
 */

/**
 * A piece of work that a source found.
 *
 * `key` names the thing the work is about, for as long as it exists. `revision` names this
 * occasion: the same thing with a new revision is a new round. `label` and `url` are shown and
 * saved, so they hold nothing but IDs. `title` is outside text, for display only: it is
 * neither saved nor given to the agent. `at` is when this revision came about: never earlier
 * than the moment the thing began to wait again, because work from before a run started counts
 * as seen by that run. Older work goes first. `bounced` says that the thing was away only for a moment before it came back.
 * `data` is the source's own, saved with the work and handed back to it.
 *
 * @template {object} F
 * @typedef {{
 *   key: string, event: string, rule: import("./rules.js").Rule<F>, revision: string,
 *   url: string, label: string, at: number, bounced?: boolean, title?: string, data?: Record<string, any>,
 * }} Candidate
 */

/**
 * What a source has to say about a rule that cannot work as written, or that finds more than
 * can be read. Announced once, and forgotten when a later poll does not repeat it. Names in
 * `reason` stand in backticks.
 * @typedef {{ id: string, title?: string, reason: string, next?: string }} WatchProblem
 */

/**
 * What the engine remembers for a source about one rule. `since` is when the rule went live
 * as it is now. `data` belongs to the source and has to survive JSON. The engine does not look
 * into it, so a source checks what it takes from there before it uses it in a question.
 * @typedef {{ since: number, rule: string, data: Record<string, any> }} Watch
 */

/**
 * The part that knows one system. Everything a plugin adds to the engine.
 *
 * - `watchId` names what a rule looks for. When it changes, the rule starts afresh, so it holds
 *   every setting that decides what matches, and not the instructions.
 * - `poll` returns all work that waits for a rule now. Work that is missing from the answer is
 *   no longer waiting, so a list that could not be read in full has to throw. It may change
 *   `watch.data`. `isHandled` says whether a revision has had its run.
 * - `confirm` asks about one piece of work just before it starts, with a call that does not
 *   depend on a search index. It returns the work, or undefined when it is off.
 * - `facts` are the lines of the agent's task that say what happened: links, IDs and numbers
 *   that matched a strict pattern, and never free text from the system.
 * - `isUrl` and `isLabel` recognize the source's own links and labels. Saved ones are checked
 *   with them.
 *
 * @template {object} F
 * @typedef {{
 *   system: string,
 *   watchId(rule: import("./rules.js").Rule<F>): string,
 *   poll(rule: import("./rules.js").Rule<F>, context: { now: number, fresh: boolean, watch: Watch, isHandled(key: string, revision: string): boolean }):
 *     Promise<{ candidates: Candidate<F>[], problems?: WatchProblem[] }>,
 *   confirm(candidate: Candidate<F>): Promise<Candidate<F> | undefined>,
 *   openingMessage(candidate: Candidate<F>): string,
 *   followUpMessage(candidate: Candidate<F>, round: number): string,
 *   facts(candidate: Candidate<F>, run: { round: number, attempt: number }): string[],
 *   isUrl(url: string): boolean,
 *   isLabel(label: string): boolean,
 * }} Source
 */

/**
 * The thread a piece of work reports in: the opening message the plugin posted.
 * @typedef {{ raw: string, channel: string, target: string, messageId: string }} Thread
 */

/**
 * One piece of work as it is saved. `round` counts the runs it has had, `attempt` the tries of
 * the current run. `handled` is the revision that needs no run any more. `again` says that it
 * came back during the run in a way that earns another one. `yielded` says that the run went on
 * under another ID, to wait for its own subagents.
 *
 * @typedef {{
 *   key: string, event: string, rule: string, watchId: string, label: string, url: string, revision: string, at: number,
 *   status: "active" | "retry" | "done", round: number, attempt: number, doneAt: number, data?: Record<string, any>,
 *   seenAt?: number, startedAt?: number, endedAt?: number, outcome?: "ok" | "error", runId?: string, sessionKey?: string,
 *   reportTo?: ReportTo, thread?: Thread, openedFor?: string, toldBounce?: boolean, again?: boolean, yielded?: boolean, handled?: string, startFailures?: number, notBefore?: number,
 * }} Item
 */

/**
 * A limit or failure to announce.
 * @typedef {{ text: string, log?: string, reportTo?: ReportTo }} NewNotice
 * @typedef {NewNotice & { at: number, seenAt: number, tries: number, nextTry: number, sent: boolean }} Notice
 */

/**
 * Everything in the state file.
 * @typedef {{
 *   version: 1, lastPollAt: number, watches: Record<string, Watch>, items: Record<string, Item>,
 *   notices: Record<string, Notice>, days: { date: string, runs: Record<string, number> },
 * }} State
 */

/**
 * @template {object} F
 * @typedef {{ since: number, until: number, reason: string, rule: import("./rules.js").Rule<F> }} Failing a call that fails at the moment
 */

/**
 * @template {object} F
 * @typedef {{ reportTo?: ReportTo, rules: import("./rules.js").Rule<F>[], problems: RuleProblem[], changed: boolean, unreadable?: string }} LoadedRules
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const KEEP_MS = 30 * 24 * HOUR;
/** Trouble with the system that is shorter than this is not announced. */
const OUTAGE_NOTICE_MS = 10 * MINUTE;
/** Two polls and a bit more. A revision from before the start of a run is seen within this time. */
const LATE_POLLS = 3;
/** A run that still works after this many job timeouts is given up on. */
const STILL_RUNNING_FACTOR = 3;
/** How long a session is asked about a run from before a restart, while the host cannot say yet. A host takes seconds to start. */
const ASK_SESSION_MS = 5 * MINUTE;

/** @param {number} ms */
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** @returns {State} */
export function emptyState() {
  return { version: 1, lastPollAt: 0, watches: {}, items: {}, notices: {}, days: { date: "", runs: {} } };
}

/**
 * Stops on a state file whose content could not have been written by this plugin. What is
 * saved is used later for links, chat targets and the agent's task, so a value of the wrong
 * kind there must not be acted on. Throws with the place of the first problem.
 *
 * @param {any} state @param {{ isUrl(url: string): boolean, isLabel(label: string): boolean }} source @returns {asserts state is State}
 */
function assertState(state, { isUrl, isLabel }) {
  /** @param {boolean} ok @param {string} where */
  const need = (ok, where) => {
    if (!ok) throw new Error(`the saved state cannot be used: ${where} is not what this plugin writes. Repair or remove the state file`);
  };
  /** @param {unknown} v */
  const isMap = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  /** @param {unknown} v */
  const isCount = (v) => Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0;
  /** @param {any} to */
  const isReportTo = (to) => isMap(to) && ["slack", "discord"].includes(to.channel) && /^[A-Za-z0-9]{1,40}$/.test(String(to.id));
  for (const part of ["watches", "items", "notices"]) need(isMap(state[part]), part);
  need(isMap(state.days) && isMap(state.days.runs), "days");
  for (const [id, watch] of Object.entries(state.watches)) need(isMap(watch) && isCount(watch.since) && typeof watch.rule === "string" && isMap(watch.data), `the watch ${JSON.stringify(id).slice(0, 80)}`);
  for (const [key, item] of Object.entries(state.items)) {
    const at = `the item ${JSON.stringify(key).slice(0, 80)}`;
    need(isMap(item) && item.key === key, at);
    for (const part of ["event", "rule", "watchId", "label", "revision"]) need(typeof item[part] === "string" && !/[\r\n]/.test(item[part]), `\`${part}\` of ${at}`);
    need(/^[a-z][a-z0-9_]{0,63}$/.test(item.event), `the event of ${at}`);
    need(item.label.length <= 200 && isLabel(item.label), `the label of ${at}`);
    need(["active", "retry", "done"].includes(item.status), `the status of ${at}`);
    need(typeof item.url === "string" && !/[\s<>|]/.test(item.url) && isUrl(item.url), `the link of ${at}`);
    need(isCount(item.round) && isCount(item.attempt), `a number of ${at}`);
    need(item.data === undefined || isMap(item.data), `the data of ${at}`);
    need(item.reportTo === undefined || isReportTo(item.reportTo), `the channel of ${at}`);
    need(item.thread === undefined || (isMap(item.thread) && ["slack", "discord"].includes(item.thread.channel) && /^[\w.:-]{1,80}$/.test(String(item.thread.messageId)) && /^channel:[A-Za-z0-9]{1,40}$/.test(String(item.thread.target))), `the thread of ${at}`);
  }
  for (const [id, notice] of Object.entries(state.notices)) {
    const at = `the notice ${JSON.stringify(id).slice(0, 80)}`;
    need(isMap(notice) && typeof notice.text === "string", at);
    need(notice.reportTo === undefined || isReportTo(notice.reportTo), `the channel of ${at}`);
  }
}

/**
 * @template {object} F
 * @param {{
 *   id: string,
 *   source: Source<F>,
 *   settings: Pick<import("./settings.js").CommonSettings, "maxInFlight" | "maxRunsPerRulePerDay" | "maxAttempts" | "pollSeconds" | "jobTimeoutSeconds"> & { maxRounds: number },
 *   rulesStore: { refresh(): Promise<LoadedRules<F>> },
 *   store: { load(): Promise<Partial<State>>, save(state: State): Promise<void> },
 *   send: (message: { channel: string, target: string, text: string, threadId?: string }) => Promise<{ messageId: string }>,
 *   sessionKeyFor: (reportTo: { channel: string, id: string }, messageId: string) => string,
 *   startRun: (run: { sessionKey: string, message: string, idempotencyKey: string }) => Promise<{ runId?: string }>,
 *   checkRun: (run: { runId: string, sessionKey: string }) => Promise<"running" | "yielded" | "ok" | "error" | "unknown">,
 *   endedWell?: (run: { runId: string, sessionKey: string }) => Promise<boolean>,
 *   health: { failure(err: Error): void, ok(): void },
 *   logger: Logger,
 *   now?: () => number,
 *   stopping?: () => boolean,
 *   hostStartedAt?: number,
 * }} deps `id` is the plugin's ID. It starts every log line and names every run. `hostStartedAt` is
 *   when the process started that carries the runs. A run from before that is over, and the host
 *   has forgotten how it ended. `endedWell` asks the run's session instead, and throws while it
 *   cannot say. `checkRun` answers "yielded" for a run that goes on under another ID
 */
export function createEngine(deps) {
  /** @typedef {import("./rules.js").Rule<F>} R */
  /** @typedef {Candidate<F>} C */
  const { id: pluginId, source, settings, now = Date.now, hostStartedAt = 0 } = deps;
  const { system } = source;
  const logger = {
    /** @param {string} m */ info: (m) => deps.logger.info(`${pluginId}: ${m}`),
    /** @param {string} m */ warn: (m) => deps.logger.warn(`${pluginId}: ${m}`),
  };
  /**
   * True once the plugin is asked to stop. The Gateway allows a few seconds for that, and a
   * pass can take longer. From then on a pass asks the system nothing more, decides nothing on
   * what it has, and begins no new work and no new notice. It saves and returns. Whatever
   * it left undone is still there on the first pass after the restart.
   *
   * Work that has already begun is finished: its opening message is posted and its run is
   * started, with the state saved in between, so that nothing is repeated after the restart.
   */
  const stopping = deps.stopping ?? (() => false);
  /** Loaded on the first pass, before anything reads it. @type {State} */ let state;
  /** Work that waits, by key. Rebuilt from every good poll. @type {Map<string, C>} */
  const queue = new Map();
  let nextPoll = 0;
  /** Calls that fail at the moment, by watch, and since when. @type {Map<string, Failing<F>>} */
  const failing = new Map();
  /** Work that could not start is left alone until then. @type {Map<string, number>} */
  const holdUntil = new Map();
  /** Why it could not start, by the same key. Gone as soon as the work starts or is no longer waiting. @type {Map<string, string>} */
  const startProblems = new Map();
  /** Rules that are refused at the moment. They keep their place until they are repaired or removed. @type {Set<string>} */
  let refused = new Set();
  /** Since when the session of a run from before a restart is asked without an answer, by key. @type {Map<string, number>} */
  const asking = new Map();
  let lastHealth = "";
  let lastLoadError = "";

  const save = () => deps.store.save(state);

  // ---- notices: every limit and failure is announced, each one once ----

  /** @param {string} id @param {NewNotice} notice */
  function announce(id, notice) {
    const known = state.notices[id];
    if (known) {
      known.seenAt = now();
      return;
    }
    logger.warn(notice.log ?? notice.text.replace(/\n/g, " "));
    state.notices[id] = { ...notice, at: now(), seenAt: now(), tries: 0, nextTry: 0, sent: !notice.reportTo };
  }

  /**
   * Forget a condition that is over, so it is announced again when it comes back.
   * @param {string} prefix @param {Set<string>} [except]
   */
  function resolve(prefix, except = new Set()) {
    for (const id of Object.keys(state.notices)) {
      if (id.startsWith(prefix) && !except.has(id)) delete state.notices[id];
    }
  }

  /** Posts what has not arrived yet, and returns what still has not. */
  async function flushNotices() {
    /** @type {string[]} */ const undelivered = [];
    for (const [id, notice] of Object.entries(state.notices)) {
      if (notice.sent) continue;
      const { reportTo } = notice;
      // A stop before or during the delivery is no failed try: nothing is logged, and the
      // notice is not made to wait. It is delivered on the first pass after the restart.
      if (reportTo && now() >= notice.nextTry && !stopping()) {
        try {
          await deps.send({ channel: reportTo.channel, target: `channel:${reportTo.id}`, text: notice.text });
          notice.sent = true;
        } catch (err) {
          if (!stopping()) {
            notice.tries += 1;
            notice.nextTry = now() + Math.min(60, 2 ** notice.tries) * MINUTE;
            logger.warn(`could not post notice ${id}: ${errorText(err)}`);
          }
        }
        await save();
      }
      if (!notice.sent) undelivered.push(`notice not delivered: ${id}`);
    }
    return undelivered;
  }

  /**
   * A limit or failure on one piece of work.
   * @param {string} id @param {Item} item @param {R | undefined} rule @param {string} reason @param {string} [title]
   */
  function pauseItem(id, item, rule, reason, title) {
    announce(id, {
      reportTo: rule?.reportTo ?? item.reportTo,
      text: pauseMessage({ rule: item.rule, where: asLabel(item.label), url: item.url, reason, title, next: "To continue, ask me here to look at it." }),
      log: `${item.rule}: ${item.label}: ${reason}`,
    });
  }

  // ---- polling ----

  /** Whether a revision needs no run: it had one, or its work is at the limit. @param {string} key @param {string} revision */
  function isHandled(key, revision) {
    const item = state.items[key];
    return item !== undefined && item.status === "done" && (item.handled === revision || item.round >= settings.maxRounds);
  }

  /**
   * Whether a new revision belongs to the run that is going on, or that has just ended, and
   * needs none of its own. It does when it happened before that run started, because the run
   * already saw it. And it does when the thing was away for only a moment while the run was
   * working: someone moved it by accident, or to and fro. What was away for longer may have
   * changed, so that is new work, and it waits for the run to end.
   * @param {Item | undefined} item @param {C} c
   */
  function sameWork(item, c) {
    if (!item || item.startedAt === undefined || item.revision === c.revision) return false;
    const ended = item.status === "done" ? item.endedAt ?? 0 : Infinity;
    // Only while it can still be news from before the start. Much later, an old time says
    // nothing about what the run has seen.
    if (c.at <= item.startedAt) return now() - ended <= LATE_POLLS * settings.pollSeconds * 1000;
    return c.at < ended && c.bounced === true && !item.again;
  }

  /** @param {Item} item @param {C} c */
  async function absorb(item, c) {
    const during = c.at > (item.startedAt ?? 0);
    item.revision = c.revision;
    item.openedFor = c.revision;
    if (item.status === "done") item.handled = c.revision;
    logger.info(`${item.rule} ${item.label} came back, which belongs to the run it has`);
    await save();
    // Said once for each run, or a person who wanted another run would wait for nothing.
    if (!during || item.toldBounce || !item.thread) return;
    item.toldBounce = true;
    await say(item.thread, "It left and came back while I was on it. That does not start a second run. If you want one, do the same again when I'm done.", item.label);
  }

  /** @param {R} rule */
  async function pollRule(rule) {
    const watchId = source.watchId(rule);
    const known = state.watches[watchId];
    // On a copy, so a poll that fails halfway leaves no trace.
    /** @type {Watch} */ const watch = known ? structuredClone(known) : { since: now(), rule: rule.name, data: {} };
    let result;
    try {
      result = await source.poll(rule, { now: now(), fresh: !known, watch, isHandled });
    } catch (err) {
      if (stopping()) return; // a read that was cut off is no trouble with the system
      const limited = err instanceof RateLimited;
      failing.set(watchId, {
        since: failing.get(watchId)?.since ?? now(), rule, until: limited ? err.until : 0,
        reason: limited ? "rate limit" : err instanceof SourceError ? err.reason : "an unexpected answer",
      });
      logger.warn(`poll failed (${rule.name}), nothing changed: ${errorText(err)}`);
      return;
    }
    failing.delete(watchId);
    state.watches[watchId] = watch;

    const problems = new Set();
    for (const p of result.problems ?? []) {
      const id = `watch:${watchId}:${p.id}`;
      problems.add(id);
      announce(id, { reportTo: rule.reportTo, text: pauseMessage({ rule: rule.name, title: p.title ?? "Nothing to watch", reason: marked(p.reason, 600), next: p.next ?? "Check the rule. The other rules keep running." }) });
    }
    resolve(`watch:${watchId}:`, problems);

    const found = new Set(result.candidates.map((c) => c.key));
    for (const [key, c] of queue) if (c.rule.name === rule.name && !found.has(key)) queue.delete(key);
    for (const c of result.candidates) {
      const item = state.items[c.key];
      // The system still shows it, so its rounds and limits are kept. Stamped hourly at most.
      if (item && now() - (item.seenAt ?? 0) >= HOUR) item.seenAt = now();
      if (item && sameWork(item, c)) await absorb(item, c);
      else if (item && item.status !== "done" && item.revision !== c.revision) item.again = true;
      if (item?.status === "active" || item?.status === "retry") continue;
      if (item?.handled === c.revision) continue;
      if (item && item.round >= settings.maxRounds) {
        pauseItem(`rounds:${item.key}:${settings.maxRounds}`, item, rule, `I've had ${count(item.round, "run")} on this, which is the limit, so I won't start on it again.`);
        continue;
      }
      queue.set(c.key, c);
    }
  }

  /** One message per channel and cause, however many rules an outage touches. */
  function reportOutages() {
    /** @type {Map<string, Failing<F> & { names: Set<string> }>} */ const groups = new Map();
    for (const f of failing.values()) {
      if (now() - f.since < OUTAGE_NOTICE_MS && f.until - now() < OUTAGE_NOTICE_MS) continue;
      const id = `system:${f.rule.reportTo.raw}:${f.reason}`;
      const group = groups.get(id) ?? { ...f, names: new Set() };
      group.names.add(f.rule.name);
      groups.set(id, group);
    }
    for (const [id, g] of groups) {
      const what = g.reason === "rate limit"
        ? `${system}'s rate limit is used up. I'll continue after ${new Date(g.until).toISOString().slice(11, 16)} UTC.`
        : `I can't get what I need from ${system} (${g.reason}). I'll keep trying.`;
      announce(id, { reportTo: g.rule.reportTo, text: pauseMessage({ title: `${system} problem`, reason: what, next: `Affected ${plural(g.names.size, "rule")}: ${[...g.names].sort().join(", ")}` }) });
    }
    resolve("system:", new Set(groups.keys()));
  }

  /**
   * After a change: forget what no rule watches any more, so a rule that returns starts afresh.
   * A rule that is only refused keeps its place. Repaired, it goes on where it was.
   * @param {R[]} rules
   */
  function pruneWatches(rules) {
    const ids = new Set(rules.map((rule) => source.watchId(rule)));
    for (const id of Object.keys(state.watches)) {
      if (ids.has(id) || refused.has(state.watches[id]?.rule ?? "")) continue;
      delete state.watches[id];
      resolve(`watch:${id}:`);
    }
    failing.clear();
    queue.clear();
    nextPoll = 0;
  }

  // ---- finishing ----

  /** @param {Item} item @param {{ gaveUp?: boolean }} [how] */
  function finish(item, { gaveUp = false } = {}) {
    item.status = "done";
    item.doneAt = now();
    item.attempt = 0;
    item.handled = item.revision;
    delete item.runId;
    queue.delete(item.key);
    logger.info(`${gaveUp ? "gave up on" : "done"} ${item.rule} ${item.label}`);
  }

  /** The rule an item belongs to, when it still looks for the same thing. @param {Item} item @param {Map<string, R>} ruleByName */
  function ruleOf(item, ruleByName) {
    const rule = ruleByName.get(item.rule);
    return rule && source.watchId(rule) === item.watchId ? rule : undefined;
  }

  /**
   * How a run from before a restart of the host ended. A restart ends every run in it, and
   * OpenClaw does not take up one that a plugin started. It answers for such a run as for one
   * that still works, also when the run had ended well: a restart waits for running work and
   * follows within a second of its end, sooner than the next pass. The run's session still
   * knows. Undefined means that it cannot be asked yet.
   *
   * A run that went on under another ID is not asked about: its session shows how the first
   * part ended, not the whole. It counts as cut off.
   * @param {Item & { runId: string, sessionKey: string }} item @returns {Promise<"ok" | "error" | undefined>}
   */
  async function beforeRestart(item) {
    let well = false;
    if (deps.endedWell && !item.yielded) {
      try {
        well = await deps.endedWell({ runId: item.runId, sessionKey: item.sessionKey });
      } catch {
        // The host is still starting. That has an end, or the run would hold its slot for good.
        const since = asking.get(item.key) ?? now();
        asking.set(item.key, since);
        if (now() - since < ASK_SESSION_MS) return undefined;
      }
    }
    asking.delete(item.key);
    logger.info(`${item.rule} ${item.label} ${well ? "had ended well before a restart" : "was cut off by a restart"}`);
    return well ? "ok" : "error";
  }

  /** @param {Map<string, R>} ruleByName */
  async function settle(ruleByName) {
    const timeout = settings.jobTimeoutSeconds * 1000;
    for (const item of Object.values(state.items)) {
      if (stopping()) return;
      if (item.status !== "active") continue;
      const age = now() - (item.startedAt ?? now());
      if (item.outcome === undefined && !(item.runId && item.sessionKey)) {
        // The host started it without naming it, so nobody can ask how it went. It ends by time.
        if (age >= timeout || (item.startedAt ?? 0) < hostStartedAt) item.outcome = "error";
      } else if (item.outcome === undefined && item.runId && item.sessionKey) {
        let status = await deps.checkRun({ runId: item.runId, sessionKey: item.sessionKey }).catch(() => /** @type {const} */ ("unknown"));
        if (status === "yielded") {
          item.yielded = true; // saved, because a restart forgets under which ID it went on
          status = "running";
        }
        if (status === "running" && age >= timeout * STILL_RUNNING_FACTOR) status = "error";
        if (status === "unknown" && age >= timeout) status = "error";
        if (status !== "ok" && (item.startedAt ?? 0) < hostStartedAt) {
          const ended = await beforeRestart({ ...item, runId: item.runId, sessionKey: item.sessionKey });
          if (ended === undefined) continue;
          status = ended;
        }
        if (status === "ok" || status === "error") item.outcome = status;
      }
      if (item.outcome === undefined) continue;
      item.endedAt = now();
      if (item.outcome === "ok") {
        finish(item);
        continue;
      }
      const rule = ruleOf(item, ruleByName);
      if (!rule && refused.has(item.rule)) {
        item.status = "retry"; // it waits for its rule to be repaired
      } else if (!rule) {
        // Its rule is gone or looks for something else now, so there is nothing to retry or announce.
        finish(item, { gaveUp: true });
      } else if (item.attempt >= settings.maxAttempts) {
        pauseItem(`failed:${item.key}:${item.revision}`, item, rule, `My run failed ${count(item.attempt, "time")}.`, "Failed");
        finish(item, { gaveUp: true });
      } else {
        item.status = "retry";
      }
    }
  }

  // ---- starting ----

  /** @param {string} rule the rule's name */
  function runsToday(rule) {
    const today = dayOf(now());
    if (state.days.date !== today) {
      state.days = { date: today, runs: {} };
      resolve("daily:");
    }
    // Only a count that was saved. A rule may be named like something every object has,
    // "constructor" for one, and that must not be taken for its count.
    return Object.hasOwn(state.days.runs, rule) ? Number(state.days.runs[rule]) || 0 : 0;
  }

  /** One line in a thread. The work does not depend on it. @param {Thread} thread @param {string} text @param {string} name */
  async function say(thread, text, name) {
    const target = thread.channel === "discord" ? `channel:${thread.messageId}` : thread.target;
    try {
      await deps.send({
        channel: thread.channel, target, text,
        ...(thread.channel === "discord" ? {} : { threadId: thread.messageId }),
      });
    } catch (err) {
      logger.warn(`could not post in the thread of ${name}: ${errorText(err)}`);
    }
  }

  /** What is saved about a candidate, on top of what is known already. @param {C} c @param {Item | undefined} item @returns {Item} */
  const itemFor = (c, item) => ({
    status: "done", doneAt: now(), round: 0, attempt: 0, ...item,
    key: c.key, event: c.event, rule: c.rule.name, watchId: source.watchId(c.rule), reportTo: c.rule.reportTo,
    label: c.label, url: c.url, revision: c.revision, at: c.at, ...(c.data ? { data: c.data } : {}),
  });

  /** @param {C} found @returns {Promise<void>} */
  async function start(found) {
    const { rule } = found;
    const item = state.items[found.key];
    const retry = item?.status === "retry";
    const cap = settings.maxRunsPerRulePerDay;
    if (runsToday(rule.name) >= cap) {
      announce(`daily:${rule.name}`, {
        reportTo: rule.reportTo,
        text: pauseMessage({
          rule: rule.name, reason: `This rule has started ${count(cap, "run")} today, which is its daily limit.`,
          next: "It continues after 00:00 UTC. Work that is waiting stays in line.",
        }),
      });
      return;
    }
    const candidate = await source.confirm(found);
    if (!candidate) {
      // It stopped matching while it waited. That is the end of this occasion, not of the thing.
      const gone = itemFor(found, item);
      state.items[found.key] = gone;
      if (retry) pauseItem(`failed:${gone.key}:${gone.revision}`, gone, rule, `My run failed ${count(gone.attempt, "time")}, and the rule no longer applies, so I'm not trying again.`, "Failed");
      else logger.info(`skipping ${rule.name} ${found.label}: it no longer matches`);
      finish(gone, { gaveUp: true });
      return;
    }
    const round = retry ? item.round : (item?.round ?? 0) + 1;
    const attempt = retry ? item.attempt + 1 : 1;

    // The thread it already has, or a new opening message.
    let thread = item?.thread?.raw === rule.reportTo.raw ? item.thread : undefined;
    const isNew = !thread;
    if (!thread) {
      const target = `channel:${rule.reportTo.id}`;
      const { messageId } = await deps.send({ channel: rule.reportTo.channel, target, text: source.openingMessage(candidate) });
      thread = { raw: rule.reportTo.raw, channel: rule.reportTo.channel, target, messageId };
    }
    const tellThread = !isNew && item?.openedFor !== candidate.revision;
    // Saved before the run starts: a crash here must not post a second opening message.
    const next = { ...itemFor(candidate, item), thread, openedFor: candidate.revision };
    state.items[candidate.key] = next;
    await save();
    if (tellThread) await say(thread, source.followUpMessage(candidate, round), candidate.label);

    const sessionKey = deps.sessionKeyFor({ channel: thread.channel, id: rule.reportTo.id }, thread.messageId);
    const message = handoff({ system, event: candidate.event, rule, label: candidate.label, facts: source.facts(candidate, { round, attempt }), thread, isNew, again: attempt > 1 });
    let started;
    try {
      started = await deps.startRun({
        sessionKey, message,
        idempotencyKey: `${pluginId}:${candidate.key}:${candidate.revision}:r${round}:a${attempt}:${thread.messageId}`,
      });
    } catch (err) {
      // A start that the stop cut off is no failed one. It is in line again after the restart.
      if (stopping()) return save();
      next.startFailures = (next.startFailures ?? 0) + 1;
      next.notBefore = now() + Math.min(30, 2 ** (next.startFailures - 1)) * MINUTE;
      logger.warn(`could not start ${candidate.label}: ${errorText(err)}`);
      if (next.startFailures >= 3) {
        announce(`start:${candidate.key}:${candidate.revision}`, {
          reportTo: rule.reportTo,
          text: pauseMessage({ rule: rule.name, where: asLabel(candidate.label), url: candidate.url, title: "Could not start", reason: "The agent run is refused by its host. I'll keep trying, but someone may need to check the setup." }),
        });
      }
      await save();
      return;
    }
    for (const part of /** @type {const} */ (["startFailures", "notBefore", "outcome", "endedAt", "toldBounce", "again", "yielded"])) delete next[part];
    resolve(`start:${candidate.key}:`);
    Object.assign(next, { status: "active", round, attempt, startedAt: now(), runId: started.runId, sessionKey });
    state.days.runs[rule.name] = runsToday(rule.name) + 1;
    queue.delete(candidate.key);
    await save();
    logger.info(`started ${rule.name} ${candidate.label} (round ${round}, attempt ${attempt})`);
  }

  /** @param {Map<string, R>} ruleByName */
  async function startWaiting(ruleByName) {
    // Work to retry goes through the same door. A rule that is gone, or that looks for something
    // else, retires its work: a retry must not reach further than the rules do now.
    for (const item of Object.values(state.items)) {
      if (item.status !== "retry") continue;
      const rule = ruleOf(item, ruleByName);
      if (!rule && refused.has(item.rule)) continue;
      if (!rule) {
        finish(item, { gaveUp: true });
        continue;
      }
      queue.set(item.key, { key: item.key, event: item.event, rule, revision: item.revision, url: item.url, label: item.label, at: item.at, data: item.data });
    }
    // A hold on work that no longer waits is over, and so is its problem.
    for (const key of holdUntil.keys()) {
      if (!queue.has(key)) {
        holdUntil.delete(key);
        startProblems.delete(key);
      }
    }
    // The same goes for a start that the host refused. The queue is only trusted while the system answers.
    if (failing.size === 0) {
      const waiting = [...queue.keys()];
      for (const id of Object.keys(state.notices)) {
        if (id.startsWith("start:") && !waiting.some((key) => id.startsWith(`start:${key}:`))) delete state.notices[id];
      }
    }
    const tried = new Set();
    while (!stopping()) {
      const running = Object.values(state.items).filter((i) => i.status === "active");
      if (running.length >= settings.maxInFlight) return;
      // The rule that has had the fewest runs today goes first, so a busy one cannot keep the
      // others waiting. Within a rule the oldest work goes first.
      const candidate = [...queue.values()]
        .filter((c) => !tried.has(c.key) && Math.max(state.items[c.key]?.notBefore ?? 0, holdUntil.get(c.key) ?? 0) <= now())
        .sort((a, b) => runsToday(a.rule.name) - runsToday(b.rule.name) || a.at - b.at)[0];
      if (!candidate) return;
      tried.add(candidate.key);
      try {
        await start(candidate);
        holdUntil.delete(candidate.key);
        startProblems.delete(candidate.key);
      } catch (err) {
        // A read that the stop cut off: the work is still in line after the restart.
        if (stopping()) return;
        // The system or the chat channel failed before anything started. Try again next time.
        holdUntil.set(candidate.key, now() + MINUTE);
        startProblems.set(candidate.key, `${candidate.rule.name}: ${errorText(err)}`);
        logger.warn(`${candidate.label} has to wait: ${errorText(err)}`);
      }
    }
  }

  /** @param {LoadedRules<F>} loaded */
  function reportRules(loaded) {
    if (loaded.unreadable) {
      announce("rules:file", {
        reportTo: loaded.reportTo,
        text: pauseMessage({
          title: "Rules file problem", reason: `I can't use the ${system} events rules file: ${marked(loaded.unreadable)}.`,
          next: loaded.rules.length ? "The last version that worked stays active." : "No rules are active.",
        }),
      });
    } else {
      resolve("rules:file");
    }
    /** @type {Set<string>} */ const current = new Set();
    for (const p of loaded.problems) {
      const id = `${p.id}:${p.text}`;
      current.add(id);
      announce(id, { reportTo: p.reportTo, text: pauseMessage({ rule: p.rule, title: "Rule refused", reason: `${marked(p.text)}.`, next: `${p.rule ? "It keeps its place and goes on when it is repaired. " : ""}The other rules keep running.` }) });
    }
    resolve("rule:", current);
    // A good rule can share its name with a refused one. It is not refused itself.
    const good = new Set(loaded.rules.map((r) => r.name));
    refused = new Set(loaded.problems.flatMap((p) => (p.rule && !good.has(p.rule) ? [p.rule] : [])));
  }

  function prune() {
    for (const [key, item] of Object.entries(state.items)) {
      // Counted from the last run or the last time the system showed it, whichever is later.
      // Something that stays there at its limit keeps that limit.
      if (item.status === "done" && now() - Math.max(item.doneAt, item.seenAt ?? 0) > KEEP_MS) delete state.items[key];
    }
    for (const [id, n] of Object.entries(state.notices)) {
      const lasting = /^(rule|rules|system|watch|daily):/.test(id);
      if (!lasting && n.sent && now() - n.seenAt > KEEP_MS) delete state.notices[id];
    }
  }

  return {
    /** One pass. Never throws for trouble with the system, the chat or the agent. */
    async tick() {
      if (state === undefined) {
        try {
          const loaded = { ...emptyState(), ...(await deps.store.load()) };
          assertState(loaded, source);
          state = loaded;
        } catch (err) {
          // Tried again on every pass, so a repair is picked up. Said once.
          if (errorText(err) === lastLoadError) return;
          lastLoadError = errorText(err);
          throw err;
        }
      }
      const loaded = await deps.rulesStore.refresh();
      reportRules(loaded);
      if (loaded.changed) pruneWatches(loaded.rules);
      const ruleByName = new Map(loaded.rules.map((r) => /** @type {[string, R]} */ ([r.name, r])));
      if (now() >= nextPoll) {
        nextPoll = now() + settings.pollSeconds * 1000;
        for (const rule of loaded.rules) {
          if (stopping()) break;
          await pollRule(rule);
        }
      }
      if (stopping()) {
        // What this pass learned so far is kept. Nothing is decided on half a picture.
        await save();
        return;
      }
      reportOutages();
      // For monitoring: the last pass without a failing call, to the minute.
      if (failing.size === 0 && now() - state.lastPollAt >= MINUTE) state.lastPollAt = now();
      await settle(ruleByName);
      await startWaiting(ruleByName);
      const undelivered = await flushNotices();
      prune();
      await save();
      if (stopping()) return; // health is for a whole pass
      const problems = [
        ...(loaded.unreadable ? [`rules file: ${loaded.unreadable}`] : []),
        ...Object.keys(state.notices).filter((id) => /^(system|start):/.test(id)),
        ...new Set(startProblems.values()), ...undelivered,
      ].join("; ");
      if (problems && problems !== lastHealth) deps.health.failure(new Error(`${pluginId}: ${problems.slice(0, 500)}`));
      else if (!problems) deps.health.ok();
      lastHealth = problems;
    },
    /** For tests. */
    get state() { return state; },
  };
}
