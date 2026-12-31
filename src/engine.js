// The engine: decides what starts, when it counts as finished, and what is announced. It
// knows no system by name. What is special about a system comes from its adapter, and all I/O is passed in, so
// every rule here can be tested without a network or a Gateway.

import { RateLimited, SourceError } from "./errors.js";
import { count, errorText, handoff, label as asLabel, marked, pauseMessage, plural } from "./messages.js";

/**
 * @typedef {import("./rules.js").ReportTo} ReportTo
 * @typedef {import("./rules.js").Problem} RuleProblem
 * @typedef {{ info(m: string): void, warn(m: string): void, error(m: string): void }} Logger
 */

/**
 * A piece of work that an adapter found.
 *
 * `key` names the thing the work is about, for as long as it exists. `revision` names this
 * occasion: the same thing with a new revision is a new round. `label` and `url` are shown and
 * saved, so they hold nothing but IDs. `title` is outside text, for display only: it is
 * neither saved nor given to the agent. `at` is when this revision came about: never earlier
 * than the moment the thing began to wait again, because work from before a run started counts
 * as seen by that run. Older work goes first. `bounced` says that the thing was away only for a
 * moment before it came back. `data` is the adapter's own, saved with the work and handed back
 * to it.
 *
 * Four more, for systems where a revision does not say everything:
 * - `open`: it waits for as long as it is listed, and is done when it is not. For work that ends
 *   when the system says so, whatever the run did, see `standing`. The revision plays no part.
 * - `unsolved`: that it is still listed after its last round is reason enough to say that the
 *   limit is reached.
 * - `quiet`: it is there, and counts as seen, but there is nothing to do about it now.
 * - `scope`: the part of the system it is in, for a problem that `confirm` finds with that part.
 *
 * @template {object} F
 * @typedef {{
 *   key: string, event: string, rule: import("./rules.js").Rule<F>, revision: string,
 *   url: string, label: string, at: number, bounced?: boolean, title?: string, data?: Record<string, any>,
 *   open?: boolean, unsolved?: boolean, quiet?: boolean, scope?: string,
 * }} Candidate
 */

/**
 * What an adapter has to say about a rule that cannot work as written, or that finds more than
 * can be read. Announced once, and forgotten when a later poll does not repeat it. Names in
 * `reason` stand in backticks, and the rest of it is made safe to show. With `safe` it has been
 * made so already. An empty `next` leaves that line out. `general` is for a problem that is not
 * about one rule.
 * @typedef {{ id: string, title?: string, reason: string, next?: string, safe?: boolean, general?: boolean }} WatchProblem
 */

/**
 * What the engine remembers for an adapter about one feed. `since` is when it went live as it
 * is now. `data` belongs to the adapter and has to survive JSON. The engine does not look into
 * it, so an adapter checks what it takes from there before it uses it in a question.
 * @typedef {{ since: number, rule: string, data: Record<string, any> }} Watch
 */

/**
 * What a poll gets to know. `pass` is the number of this pass, the same for everything that
 * happens in it. `isHandled` says whether a revision has had its run. `items` are all pieces of
 * work that are known, to look at and not to change.
 * @typedef {{
 *   now: number, pass: number, fresh: boolean, watch: Watch, isHandled(key: string, revision: string): boolean, items: ReadonlyArray<Readonly<Item>>,
 * }} PollContext
 */

/**
 * One question that is asked again and again. `id` names what it looks for. When it changes,
 * that starts afresh, so it holds every setting that decides what matches, and not the
 * instructions. `rule` hears about problems with it. `everySeconds` is for a feed that needs
 * its own pace.
 *
 * `poll` returns all work that waits now. Work that is missing from the answer is no longer
 * waiting, so a list that could not be read in full has to throw. It may change `watch.data`.
 * The key of a piece of work belongs to one feed. Two feeds must not list the same one.
 *
 * @template {object} F
 * @typedef {{
 *   id: string, rule: import("./rules.js").Rule<F>, everySeconds?: number,
 *   poll(context: PollContext): Promise<{ candidates: Candidate<F>[], problems?: WatchProblem[] }>,
 * }} Feed
 */

/**
 * How things stand with work that ends when the system says so:
 * - `done`: it is over, whatever the run did or still does.
 * - `open`: it still waits. A run that has ended did not do it.
 * - `wait`: nothing new is known in this pass.
 * - `unknown`: the system was asked and does not say.
 * @typedef {"done" | "open" | "wait" | "unknown"} Standing
 */

/** @typedef {"limit" | "failed" | "unknown"} PauseKind why work on something stops: too many rounds, too many failed tries, or no answer from the system */

/**
 * The part that knows one system. It brings what is special about it, and the engine does the
 * rest: when a run starts, retries, limits, threads, notices and what is saved.
 *
 * Every adapter has:
 *
 * - What to look for. Either `watchId` and `poll`, one question for each rule, with the meaning
 *   that a feed gives to its ID and its poll. Or `feeds`, any number of questions for all rules
 *   together, with `covers`: whether a rule, as it is now, still looks for a piece of work.
 *   `feeds` is asked when the rules change, which is also the time to forget what belonged to
 *   the old ones.
 * - `confirm` asks about one piece of work just before it starts, with a call that does not
 *   depend on a search index. It returns the work, or undefined when it is off. With `aside` it
 *   is left alone for now without counting as handled, and a `problem` is announced for its
 *   scope. `data` is what the feed remembers.
 * - `facts` are the lines of the agent's task that say what happened: links, IDs and numbers
 *   that matched a strict pattern, and never free text from the system.
 * - `isUrl` and `isLabel` recognize the system's own links and labels. Saved ones are checked
 *   with them.
 *
 * The rest is optional. An adapter without it has work that ends with its run.
 *
 * - `place` is how to say where something is: "on Tracker". It is "in" and the name otherwise.
 *   `untrusted` replaces the last line of the task.
 * - `rank` orders what waits, lower first. Without it the rule with the fewest runs today goes
 *   first, and then the oldest work.
 * - `lane` names a lane for an event. Of all work in one lane, only one runs at a time.
 * - `newThread` says that work gets a new opening message although it has a thread.
 * - `standing` corrects what the engine makes of `open` work. The engine goes by the last poll
 *   of the feed: listed is `open`, no longer listed is `done`, not polled in this pass is
 *   `wait`, and a feed that fails is `unknown`. When a feed gets another ID, its open work goes
 *   on with the feed that lists it now. An adapter that knows better says so, for
 *   example when its list was longer than what it could read. For other work the engine passes
 *   undefined, and undefined as the answer means that the end of the run decides.
 * - `stillWanted` is asked before a retry. When it says false there is nothing left to retry,
 *   and if it shows up again it is new.
 * - `settled` hears that a piece of work needs no run any more, and may note that in the feed's
 *   data.
 * - `started` hears that a run has started. What it returns is kept and given to `ended` once
 *   the work is over, not between two tries. When `ended` throws, it is asked again in a minute.
 * - `lastRoundOver` is asked after the last round that the limit allows. True has the limit
 *   announced at once and not only when the thing comes back. Undefined is asked again in a
 *   minute, and so is an answer that throws.
 * - `words` replaces what is said when work on something stops.
 * - `note` makes a second notice for another place than the channel, and `deliver` takes it
 *   there. It throws to be asked again later. `isNote` recognizes a saved one.
 * - `isData` checks what was saved with a piece of work.
 * - `upgrade` gets a saved state from before the plugin used this package, and turns it into
 *   one of this package's. It returns any other state as it is. The file from before is kept
 *   next to the new one, so that the version from before can be installed again.
 *
 * @template {object} F
 * @typedef {AdapterBase<F> & (
 *   { watchId(rule: import("./rules.js").Rule<F>): string,
 *     poll(rule: import("./rules.js").Rule<F>, context: PollContext): Promise<{ candidates: Candidate<F>[], problems?: WatchProblem[] }>,
 *     feeds?: undefined, covers?: undefined } |
 *   { feeds(rules: import("./rules.js").Rule<F>[]): Feed<F>[],
 *     covers(rule: import("./rules.js").Rule<F>, item: Readonly<Item>): boolean,
 *     watchId?: undefined, poll?: undefined }
 * )} Adapter
 */

/**
 * @template {object} F
 * @typedef {{
 *   system: string,
 *   confirm(candidate: Candidate<F>, context: { now: number, retry: boolean, data: Record<string, any> }): Promise<Candidate<F> | { aside: true, problem?: WatchProblem } | undefined>,
 *   openingMessage(candidate: Candidate<F>): string,
 *   followUpMessage(candidate: Candidate<F>, round: number): string,
 *   facts(candidate: Candidate<F>, run: { round: number, attempt: number }): string[],
 *   isUrl(url: string): boolean,
 *   isLabel(label: string): boolean,
 *   place?: string,
 *   untrusted?: string,
 *   rank?(candidate: Candidate<F>, item: Readonly<Item> | undefined): number,
 *   lane?(event: string): string | undefined,
 *   newThread?(candidate: Candidate<F>, thread: { openedAt: number, now: number }): boolean,
 *   standing?(item: Readonly<Item>, usual: Standing | undefined): Standing | undefined,
 *   stillWanted?(item: Readonly<Item>): boolean,
 *   settled?(item: Readonly<Item>, data: Record<string, any>): void,
 *   started?(item: Readonly<Item>): Promise<Record<string, any> | undefined>,
 *   ended?(item: Readonly<Item>, mark: Record<string, any>): Promise<void>,
 *   lastRoundOver?(item: Readonly<Item>): Promise<boolean | undefined>,
 *   words?(item: Readonly<Item>, stop: { kind: PauseKind, count: number }): { reason?: string, title?: string, next?: string },
 *   note?(item: Readonly<Item>, stop: { id: string, reason: string }): Record<string, any> | undefined,
 *   deliver?(note: Record<string, any>, notice: { at: number }): Promise<void>,
 *   isNote?(note: any): boolean,
 *   isData?(item: any): boolean,
 *   upgrade?(state: any): any,
 * }} AdapterBase
 */

/**
 * The thread a piece of work reports in: the opening message the plugin posted.
 * @typedef {{ raw: string, channel: string, target: string, messageId: string }} Thread
 */

/**
 * One piece of work as it is saved. `round` counts the runs it has had, `attempt` the tries of
 * the current run. `handled` is the revision that needs no run any more. `again` says that it
 * came back during the run in a way that earns another one. `yielded` says that the run went on
 * under another ID, to wait for its own subagents. `answered` says that the system called it
 * done while the run still worked. `stuck` work waits for a person or for the system. `open` is
 * the candidate's, and so is `scope`: a retry has to know its part of the system also when its
 * feed has no list yet. `mark` is what `started` returned. `limitCheck` says that
 * `lastRoundOver` has to be asked.
 *
 * @typedef {{
 *   key: string, event: string, rule: string, watchId: string, label: string, url: string, revision: string, at: number,
 *   status: "active" | "retry" | "stuck" | "done", round: number, attempt: number, doneAt: number, data?: Record<string, any>,
 *   seenAt?: number, startedAt?: number, endedAt?: number, outcome?: "ok" | "error", runId?: string, sessionKey?: string,
 *   reportTo?: ReportTo, thread?: Thread, openedFor?: string, toldBounce?: boolean, again?: boolean, yielded?: boolean, handled?: string, startFailures?: number, notBefore?: number,
 *   openedAt?: number, answered?: boolean, mark?: Record<string, any>, limitCheck?: boolean, followUpAt?: number, open?: boolean, scope?: string,
 * }} Item
 */

/**
 * A limit or failure to announce. `watch` is the feed it is about, for a problem with one.
 * `note` is for the adapter's second place. `sent` and `noted` say where it has arrived.
 * @typedef {{ text: string, log?: string, reportTo?: ReportTo, note?: Record<string, any>, watch?: string }} NewNotice
 * @typedef {NewNotice & { at: number, seenAt: number, tries: number, nextTry: number, sent: boolean, noted?: boolean }} Notice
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
/**
 * A system's own list can lag behind what was done. Work that is still listed this long after
 * its run has ended counts as not done.
 */
const SETTLE_MS = 2 * MINUTE;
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
 * @param {any} state @param {Pick<AdapterBase<any>, "isUrl" | "isLabel" | "isNote" | "isData">} adapter @returns {asserts state is State}
 */
function assertState(state, adapter) {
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
    need(item.label.length <= 400 && adapter.isLabel(item.label), `the label of ${at}`);
    need(["active", "retry", "stuck", "done"].includes(item.status), `the status of ${at}`);
    need(typeof item.url === "string" && !/[\s<>|]/.test(item.url) && adapter.isUrl(item.url), `the link of ${at}`);
    need(isCount(item.round) && isCount(item.attempt), `a number of ${at}`);
    need((item.data === undefined || isMap(item.data)) && (adapter.isData?.(item) ?? true), `the data of ${at}`);
    need(item.mark === undefined || isMap(item.mark), `the mark of ${at}`);
    // It names a notice, and an adapter may ask its system about it. What it has to look like is for `isData` to say.
    need(item.scope === undefined || (typeof item.scope === "string" && item.scope.length <= 200 && !/[\r\n]/.test(item.scope)), `the scope of ${at}`);
    need(item.reportTo === undefined || isReportTo(item.reportTo), `the channel of ${at}`);
    need(item.thread === undefined || (isMap(item.thread) && ["slack", "discord"].includes(item.thread.channel) && /^[\w.:-]{1,80}$/.test(String(item.thread.messageId)) && /^channel:[A-Za-z0-9]{1,40}$/.test(String(item.thread.target))), `the thread of ${at}`);
  }
  for (const [id, notice] of Object.entries(state.notices)) {
    const at = `the notice ${JSON.stringify(id).slice(0, 80)}`;
    need(isMap(notice) && typeof notice.text === "string", at);
    need(notice.reportTo === undefined || isReportTo(notice.reportTo), `the channel of ${at}`);
    need(notice.note === undefined || (isMap(notice.note) && adapter.isNote?.(notice.note) === true), `the note of ${at}`);
  }
}

/**
 * @template {object} F
 * @param {{
 *   id: string,
 *   adapter: Adapter<F>,
 *   settings: Pick<import("./settings.js").CommonSettings, "maxInFlight" | "maxRunsPerRulePerDay" | "maxAttempts" | "pollSeconds" | "jobTimeoutSeconds"> & { maxRounds: number | ((event: string) => number) },
 *   rulesStore: { refresh(): Promise<LoadedRules<F>> },
 *   store: { load(): Promise<Partial<State>>, save(state: State): Promise<void>, keep?(): Promise<void> },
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
 *   settleMs?: number,
 * }} deps `id` is the plugin's ID. It starts every log line and names every run. `hostStartedAt` is
 *   when the process started that carries the runs. A run from before that is over, and the host
 *   has forgotten how it ended. `endedWell` asks the run's session instead, and throws while it
 *   cannot say. `checkRun` answers "yielded" for a run that goes on under another ID
 */
export function createEngine(deps) {
  /** @typedef {import("./rules.js").Rule<F>} R */
  /** @typedef {Candidate<F>} C */
  const { id: pluginId, adapter, settings, now = Date.now, hostStartedAt = 0, settleMs = SETTLE_MS } = deps;
  const { system } = adapter;
  /** @param {string} event */
  const maxRounds = (event) => (typeof settings.maxRounds === "function" ? settings.maxRounds(event) : settings.maxRounds);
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
  /** What is polled, made anew when the rules change. @type {Feed<F>[] | undefined} */ let feeds;
  /** Work that waits, by key, and the feed it came from. Rebuilt from every good poll. @type {Map<string, C & { feed: string }>} */
  const queue = new Map();
  /** All that the last good poll of each feed has found. @type {Map<string, Map<string, C>>} */
  const listed = new Map();
  /** The pass of that poll. @type {Map<string, number>} */
  const listedIn = new Map();
  /** When each feed is polled next. @type {Map<string, number>} */
  const nextPoll = new Map();
  /** The number of this pass. */
  let pass = 0;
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
    state.notices[id] = { ...notice, at: now(), seenAt: now(), tries: 0, nextTry: 0, sent: !notice.reportTo, ...(notice.note ? { noted: false } : {}) };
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

  /**
   * The same for the problems with one feed. The ID of a feed can begin with that of another
   * one, so it is compared as a whole. A notice from version 0.1 does not name its feed.
   * @param {string} watchId @param {Set<string>} [except]
   */
  function resolveWatch(watchId, except = new Set()) {
    for (const [id, notice] of Object.entries(state.notices)) {
      const mine = notice.watch === undefined ? id.startsWith(`watch:${watchId}:`) : notice.watch === watchId;
      if (mine && !except.has(id)) delete state.notices[id];
    }
  }

  /** Posts what has not arrived yet, and returns what still has not. */
  async function flushNotices() {
    /** @type {string[]} */ const undelivered = [];
    /** @param {Notice} n */
    const arrived = (n) => n.sent && n.noted !== false;
    for (const [id, notice] of Object.entries(state.notices)) {
      if (arrived(notice)) continue;
      const { reportTo, note } = notice;
      // Tracked apart, so a failure in one place does not repeat the message in the other.
      /** @type {Array<["sent" | "noted", string, () => Promise<unknown>]>} */
      const places = [
        ["sent", "post", async () => reportTo && deps.send({ channel: reportTo.channel, target: `channel:${reportTo.id}`, text: notice.text })],
        ["noted", "deliver the note for", async () => note && adapter.deliver?.(note, { at: notice.at })],
      ];
      if (now() >= notice.nextTry && !stopping()) {
        let cutShort = false;
        for (const [flag, what, act] of places) {
          if (flag === "sent" ? notice.sent : notice.noted !== false) continue;
          // A stop before or during a delivery is no failed try: nothing is logged, and the
          // notice is not made to wait. It is delivered on the first pass after the restart.
          if (stopping()) {
            cutShort = true;
            break;
          }
          try {
            await act();
            notice[flag] = true;
          } catch (err) {
            if (stopping()) {
              cutShort = true;
              break;
            }
            logger.warn(`could not ${what} notice ${id}: ${errorText(err)}`);
          }
          await save();
        }
        if (!cutShort && !arrived(notice)) {
          notice.tries += 1;
          notice.nextTry = now() + Math.min(60, 2 ** notice.tries) * MINUTE;
        }
      }
      if (!arrived(notice)) undelivered.push(`notice not delivered: ${id}`);
    }
    return undelivered;
  }

  /** What is said when work on something stops, unless the adapter has better words. @type {Record<PauseKind, (n: number) => { reason: string, title?: string }>} */
  const WORDS = {
    limit: (n) => ({ reason: `I've had ${count(n, "run")} on this, which is the limit, so I won't start on it again.` }),
    failed: (n) => ({ reason: `My run failed ${count(n, "time")}.`, title: "Failed" }),
    unknown: () => ({ reason: `My run has ended, but ${system} does not tell me whether the work is done. I've stopped waiting for an answer.` }),
  };

  /**
   * A limit or failure on one piece of work.
   * @param {string} id @param {Item} item @param {R | undefined} rule @param {PauseKind} kind @param {number} n
   * @param {string} [instead] a reason that fits better than the usual one
   */
  function pauseItem(id, item, rule, kind, n, instead) {
    const words = { next: "To continue, ask me here to look at it.", ...WORDS[kind](n), ...adapter.words?.(item, { kind, count: n }) };
    const reason = instead ?? words.reason;
    const note = adapter.note?.(item, { id, reason });
    announce(id, {
      reportTo: rule?.reportTo ?? item.reportTo,
      text: pauseMessage({ rule: item.rule, where: asLabel(item.label), url: item.url, reason, title: words.title, next: words.next }),
      log: `${item.rule}: ${item.label}: ${reason}`,
      ...(note ? { note } : {}),
    });
  }

  /** @param {Item} item @param {R | undefined} rule */
  const announceLimit = (item, rule) => pauseItem(`rounds:${item.key}:${maxRounds(item.event)}`, item, rule, "limit", maxRounds(item.event));

  // ---- polling ----

  /** Whether a revision needs no run: it had one, or its work is at the limit. @param {string} key @param {string} revision */
  function isHandled(key, revision) {
    const item = state.items[key];
    return item !== undefined && item.status === "done" && (item.handled === revision || item.round >= maxRounds(item.event));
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

  /** @param {Feed<F>} feed */
  async function pollFeed(feed) {
    const { id: watchId, rule } = feed;
    const known = state.watches[watchId];
    // On a copy, so a poll that fails halfway leaves no trace.
    /** @type {Watch} */ const watch = known ? structuredClone(known) : { since: now(), rule: rule.name, data: {} };
    let result;
    try {
      result = await feed.poll({ now: now(), pass, fresh: !known, watch, isHandled, items: Object.values(state.items) });
    } catch (err) {
      if (stopping()) return; // a read that was cut off is no trouble with the system
      const limited = err instanceof RateLimited;
      failing.set(watchId, {
        since: failing.get(watchId)?.since ?? now(), rule, until: limited ? err.until : 0,
        reason: limited ? "rate limit" : err instanceof SourceError ? err.reason : "an unexpected answer",
      });
      logger.warn(`poll failed (${watchId}), nothing changed: ${errorText(err)}`);
      return;
    }
    failing.delete(watchId);
    state.watches[watchId] = watch;

    const problems = new Set();
    for (const p of result.problems ?? []) {
      const id = `watch:${watchId}:${p.id}`;
      problems.add(id);
      announce(id, { reportTo: rule.reportTo, text: problemMessage(rule, p, "Nothing to watch"), watch: watchId });
    }
    resolveWatch(watchId, problems);

    const found = new Map(result.candidates.map((c) => /** @type {[string, C]} */ ([c.key, c])));
    listed.set(watchId, found);
    listedIn.set(watchId, pass);
    for (const [key, c] of queue) if (c.feed === watchId && !found.has(key)) queue.delete(key);
    for (const c of found.values()) {
      const item = state.items[c.key];
      // The system still shows it, so its rounds and limits are kept. Stamped hourly at most.
      if (item && now() - (item.seenAt ?? 0) >= HOUR) item.seenAt = now();
      // A key belongs to one feed, so the feed that lists it now is its feed. A shared question
      // gets another ID when one of its rules changes, and its open work goes on under that.
      if (item?.open && c.open) item.watchId = watchId;
      if (item && !c.open) {
        if (sameWork(item, c)) await absorb(item, c);
        else if ((item.status === "active" || item.status === "retry") && item.revision !== c.revision) item.again = true;
      }
      if (item && item.status !== "done") continue;
      const handled = !c.open && item?.handled === c.revision;
      if (item && item.round >= maxRounds(c.event) && (!handled || c.unsolved)) {
        announceLimit(item, c.rule);
        continue;
      }
      if (handled || c.quiet) queue.delete(c.key);
      else queue.set(c.key, { ...c, feed: watchId });
    }
  }

  /** @param {R} rule @param {WatchProblem} p @param {string} title */
  const problemMessage = (rule, p, title) => pauseMessage({
    ...(p.general ? {} : { rule: rule.name }), title: p.title ?? title,
    reason: p.safe ? p.reason : marked(p.reason, 600), next: p.next ?? "Check the rule. The other rules keep running.",
  });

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

  /** @param {R[]} rules */
  function makeFeeds(rules) {
    feeds = adapter.feeds ? adapter.feeds(rules)
      : rules.map((rule) => ({ id: adapter.watchId(rule), rule, poll: (context) => adapter.poll(rule, context) }));
    failing.clear();
    queue.clear();
    listed.clear();
    listedIn.clear();
    nextPoll.clear();
    return feeds;
  }

  /**
   * After a change: forget what no rule watches any more, so a rule that returns starts afresh.
   * A rule that is only refused keeps its place. Repaired, it goes on where it was.
   * @param {R[]} rules
   */
  function pruneWatches(rules) {
    const ids = new Set(feeds?.map((feed) => feed.id));
    for (const id of Object.keys(state.watches)) {
      if (ids.has(id) || refused.has(state.watches[id]?.rule ?? "")) continue;
      delete state.watches[id];
      resolveWatch(id);
    }
    // A notice for work that was set aside goes with its rule, and with nothing else. The first
    // pass of a process finds the rules changed as well, so forgetting all of them here would
    // have each one said again after every restart.
    const names = new Set(rules.map((rule) => rule.name));
    for (const id of Object.keys(state.notices)) {
      const rule = /^aside:([^:]+):/.exec(id)?.[1];
      if (rule !== undefined && !names.has(rule) && !refused.has(rule)) delete state.notices[id];
    }
  }

  // ---- finishing ----

  /** @param {Item} item @param {{ gaveUp?: boolean }} [how] */
  function finish(item, { gaveUp = false } = {}) {
    item.status = "done";
    item.doneAt = now();
    item.attempt = 0;
    item.handled = item.revision;
    delete item.runId;
    delete item.answered;
    queue.delete(item.key);
    const data = state.watches[item.watchId]?.data;
    if (data) adapter.settled?.(item, data);
    if (adapter.lastRoundOver && !gaveUp && item.round >= maxRounds(item.event)) item.limitCheck = true;
    logger.info(`${gaveUp ? "gave up on" : "done"} ${item.rule} ${item.label}`);
  }

  /** What the last good poll says about an item, if it still lists it. @param {Item} item */
  const listing = (item) => listed.get(item.watchId)?.get(item.key);

  /**
   * How things stand with work that the system ends, or undefined when the end of its run decides.
   * @param {Item} item @param {Map<string, R>} ruleByName @returns {Standing | undefined}
   */
  function standingOf(item, ruleByName) {
    /** @type {Standing | undefined} */ const usual = !item.open ? undefined
      : !feeds?.some((feed) => feed.id === item.watchId) ? withoutFeed(item, ruleByName)
      : listedIn.get(item.watchId) === pass ? (listing(item) ? "open" : "done")
      : failing.has(item.watchId) ? "unknown" : "wait";
    return adapter.standing ? adapter.standing(item, usual) : usual;
  }

  /**
   * The same for work whose feed is no longer there. A feed that lists it would have taken it
   * over, so once each of them has been read and none has it, it is done. That must not be
   * `wait` for good: the work would keep its slot, and nobody would hear of it.
   * @param {Item} item @param {Map<string, R>} ruleByName @returns {Standing}
   */
  function withoutFeed(item, ruleByName) {
    if (!ruleOf(item, ruleByName)) return "wait"; // its rule is gone too, and that is what ends it
    if (feeds?.every((feed) => listedIn.has(feed.id))) return "done";
    return failing.size > 0 ? "unknown" : "wait";
  }

  /** The rule an item belongs to now, when it still looks for the same thing. @param {Item} item @param {Map<string, R>} ruleByName */
  function ruleOf(item, ruleByName) {
    const rule = listing(item)?.rule ?? ruleByName.get(item.rule);
    if (!rule) return undefined;
    return (adapter.covers ? adapter.covers(rule, item) : adapter.watchId(rule) === item.watchId) ? rule : undefined;
  }

  /** Whether the run of an item is over, asked at the host. @param {Item} item */
  async function lookAtRun(item) {
    const timeout = settings.jobTimeoutSeconds * 1000;
    const age = now() - (item.startedAt ?? now());
    const cutOff = (item.startedAt ?? 0) < hostStartedAt;
    /** @type {"ok" | "error" | undefined} */ let outcome;
    if (!(item.runId && item.sessionKey)) {
      // The host started it without naming it, so nobody can ask how it went. It ends by time.
      if (age >= timeout || cutOff) outcome = "error";
    } else {
      let status = await deps.checkRun({ runId: item.runId, sessionKey: item.sessionKey }).catch(() => /** @type {const} */ ("unknown"));
      if (status === "yielded") {
        item.yielded = true; // saved, because a restart forgets under which ID it went on
        status = "running";
      }
      if (status === "running" && age >= timeout * STILL_RUNNING_FACTOR) status = "error";
      if (status === "unknown" && age >= timeout) status = "error";
      if (status !== "ok" && cutOff) {
        const ended = await beforeRestart({ ...item, runId: item.runId, sessionKey: item.sessionKey });
        if (ended === undefined) return;
        status = ended;
      }
      if (status === "ok" || status === "error") outcome = status;
    }
    if (!outcome) return;
    item.outcome = outcome;
    item.endedAt = now();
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
    for (const item of Object.values(state.items)) {
      if (stopping()) return;
      if (item.status !== "active") continue;
      if (item.outcome === undefined) await lookAtRun(item);
      const standing = standingOf(item, ruleByName);
      // Remembered, because the thing can be back before the run has ended. That is then a new
      // round, and not work that failed.
      if (standing === "done") item.answered = true;
      if (item.answered) {
        // A run that still works keeps its slot until it ends, so that runs cannot stack up.
        if (item.outcome !== undefined || !item.runId) finish(item);
        continue;
      }
      if (item.outcome === undefined) continue;
      // Done is done, whatever has become of its rule meanwhile.
      if (standing === undefined && item.outcome === "ok") {
        finish(item);
        continue;
      }
      const sinceEnd = now() - (item.endedAt ?? 0);
      const rule = ruleOf(item, ruleByName);
      if (!rule && refused.has(item.rule)) {
        item.status = "retry"; // it waits for its rule to be repaired
        continue;
      }
      if (!rule) {
        // Its rule is gone or looks for something else now, so there is nothing to retry or announce.
        finish(item, { gaveUp: true });
        continue;
      }
      if (standing === "unknown") {
        // The run is over and the system does not say whether the work is done. Waiting without
        // an end would hold a slot without an end, so after a while a person is told.
        if (sinceEnd < settings.jobTimeoutSeconds * 1000) continue;
        pauseItem(`unknown:${item.key}:round-${item.round}`, item, rule, "unknown", item.round);
        item.status = "stuck";
        continue;
      }
      if (standing === "wait" || (standing === "open" && sinceEnd < settleMs)) continue;
      if (item.attempt < settings.maxAttempts) {
        item.status = "retry";
        continue;
      }
      pauseItem(`failed:${item.key}:${standing ? `round-${item.round}` : item.revision}`, item, rule, "failed", item.attempt);
      if (standing) item.status = "stuck";
      else finish(item, { gaveUp: true });
    }
    // Stuck work is over once the system says so, or once its rule is gone.
    for (const item of Object.values(state.items)) {
      if (item.status !== "stuck") continue;
      const standing = standingOf(item, ruleByName);
      const orphan = !ruleOf(item, ruleByName) && !refused.has(item.rule);
      if (standing === "done" || (standing !== "open" && orphan)) finish(item, { gaveUp: true });
    }
    for (const item of Object.values(state.items)) {
      if (stopping()) return;
      if ((item.followUpAt ?? 0) > now()) continue;
      if (item.mark && item.status !== "active" && item.status !== "retry") await followUp(item, "tidy up after", async () => {
        await adapter.ended?.(item, item.mark ?? {});
        delete item.mark;
      });
      if (item.limitCheck && (item.followUpAt ?? 0) <= now()) await followUp(item, "ask about the last round of", async () => {
        const over = await adapter.lastRoundOver?.(item);
        if (over === undefined) item.followUpAt = now() + MINUTE;
        else delete item.limitCheck;
        if (over) announceLimit(item, ruleByName.get(item.rule));
      });
    }
  }

  /** Something that is left to do after a run. When it fails it is tried again, once a minute and not on every pass. @param {Item} item @param {string} what @param {() => Promise<void>} act */
  async function followUp(item, what, act) {
    try {
      await act();
    } catch (err) {
      if (stopping()) return;
      item.followUpAt = now() + MINUTE;
      logger.warn(`could not ${what} ${item.label}, will try again: ${errorText(err)}`);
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

  /** What is saved about a candidate, on top of what is known already. @param {C & { feed: string }} c @param {Item | undefined} item @returns {Item} */
  const itemFor = (c, item) => ({
    status: "done", doneAt: now(), round: 0, attempt: 0, ...item,
    key: c.key, event: c.event, rule: c.rule.name, watchId: c.feed, reportTo: c.rule.reportTo,
    label: c.label, url: c.url, revision: c.revision, at: c.at, ...(c.data ? { data: c.data } : {}), open: c.open ? true : undefined, scope: c.scope,
  });

  /** @param {C & { feed: string }} found @returns {Promise<void>} */
  async function start(found) {
    const { rule, feed } = found;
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
    const answer = await adapter.confirm(found, { now: now(), retry, data: state.watches[feed]?.data ?? {} });
    const asideId = `aside:${rule.name}:${found.scope ?? found.key}`;
    if (answer && "aside" in answer) {
      if (answer.problem) announce(asideId, { reportTo: rule.reportTo, text: problemMessage(rule, answer.problem, "Paused") });
      else logger.info(`leaving ${rule.name} ${found.label} alone for now`);
      queue.delete(found.key);
      return;
    }
    delete state.notices[asideId];
    if (!answer) {
      // It stopped matching while it waited. That is the end of this occasion, not of the thing.
      const gone = itemFor(found, item);
      state.items[found.key] = gone;
      if (retry) pauseItem(`failed:${gone.key}:${gone.revision}`, gone, rule, "failed", gone.attempt, `My run failed ${count(gone.attempt, "time")}, and the rule no longer applies, so I'm not trying again.`);
      else logger.info(`skipping ${rule.name} ${found.label}: it no longer matches`);
      finish(gone, { gaveUp: true });
      return;
    }
    // Whether it is open work, and which part of the system it is in, is what the feed said. An
    // answer that was built anew can lack both.
    const candidate = { ...answer, open: found.open, scope: found.scope, feed };
    const round = retry ? item.round : (item?.round ?? 0) + 1;
    const attempt = retry ? item.attempt + 1 : 1;
    const step = found.open ? `round-${round}` : candidate.revision;

    // The thread it already has, or a new opening message.
    let thread = item?.thread?.raw === rule.reportTo.raw ? item.thread : undefined;
    if (thread && item?.openedFor !== step && adapter.newThread?.(candidate, { openedAt: item?.openedAt ?? 0, now: now() })) thread = undefined;
    const isNew = !thread;
    if (!thread) {
      const target = `channel:${rule.reportTo.id}`;
      const { messageId } = await deps.send({ channel: rule.reportTo.channel, target, text: adapter.openingMessage(candidate) });
      thread = { raw: rule.reportTo.raw, channel: rule.reportTo.channel, target, messageId };
    }
    const tellThread = !isNew && item?.openedFor !== step;
    // Saved before the run starts: a crash here must not post a second opening message.
    /** @type {Item} */
    const next = { ...itemFor(candidate, item), thread, openedFor: step, openedAt: isNew ? now() : item?.openedAt };
    state.items[candidate.key] = next;
    await save();
    if (tellThread) await say(thread, adapter.followUpMessage(candidate, round), candidate.label);

    const sessionKey = deps.sessionKeyFor({ channel: thread.channel, id: rule.reportTo.id }, thread.messageId);
    const message = handoff({
      system, place: adapter.place, untrusted: adapter.untrusted, event: candidate.event, rule, label: candidate.label,
      facts: adapter.facts(candidate, { round, attempt }), thread, isNew, again: attempt > 1,
    });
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
    for (const part of /** @type {const} */ (["startFailures", "notBefore", "outcome", "endedAt", "toldBounce", "again", "answered", "yielded"])) delete next[part];
    resolve(`start:${candidate.key}:`);
    Object.assign(next, { status: "active", round, attempt, startedAt: now(), runId: started.runId, sessionKey });
    state.days.runs[rule.name] = runsToday(rule.name) + 1;
    queue.delete(candidate.key);
    await save();
    logger.info(`started ${rule.name} ${candidate.label} (round ${round}, attempt ${attempt})`);
    if (!adapter.started || next.mark) return;
    try {
      const mark = await adapter.started(next);
      if (!mark) return;
      next.mark = mark;
      await save(); // or a stop right now would leave it up for good
    } catch (err) {
      logger.warn(`could not mark ${candidate.label} as started: ${errorText(err)}`);
    }
  }

  /** Puts work that is to be tried again in line. @param {Item} item @param {Map<string, R>} ruleByName */
  function queueRetry(item, ruleByName) {
    const rule = ruleOf(item, ruleByName);
    // A rule that is gone, or that looks for something else, retires its work: a retry must not
    // reach further than the rules do now.
    if (!rule && refused.has(item.rule)) return;
    if (!rule) return finish(item, { gaveUp: true });
    const standing = standingOf(item, ruleByName);
    const known = listing(item);
    if (standing === "done") return finish(item);
    if (standing !== undefined && standing !== "open" && !known) return;
    if (adapter.stillWanted?.(item) === false) {
      finish(item);
      delete item.handled; // if it shows up again, that is new
      return;
    }
    queue.set(item.key, {
      ...known, key: item.key, event: item.event, rule, revision: item.revision, url: item.url, label: item.label, at: item.at, data: item.data, open: item.open, feed: item.watchId,
      // From the list when there is one. Work that was saved before the scope was has none of its own.
      scope: known?.scope ?? item.scope,
    });
  }

  /** @param {Map<string, R>} ruleByName */
  async function startWaiting(ruleByName) {
    // Work to retry goes through the same door as new work.
    for (const item of Object.values(state.items)) if (item.status === "retry") queueRetry(item, ruleByName);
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
    /** @param {C} a @param {C} b */
    const order = (a, b) => (adapter.rank
      ? adapter.rank(a, state.items[a.key]) - adapter.rank(b, state.items[b.key])
      // The rule that has had the fewest runs today goes first, so a busy one cannot keep the
      // others waiting. Within a rule the oldest work goes first.
      : runsToday(a.rule.name) - runsToday(b.rule.name) || a.at - b.at);
    const tried = new Set();
    while (!stopping()) {
      const running = Object.values(state.items).filter((i) => i.status === "active");
      if (running.length >= settings.maxInFlight) return;
      const lanes = new Set(running.map((i) => adapter.lane?.(i.event)).filter(Boolean));
      const candidate = [...queue.values()]
        .filter((c) => !tried.has(c.key) && !lanes.has(adapter.lane?.(c.event)) &&
          Math.max(state.items[c.key]?.notBefore ?? 0, holdUntil.get(c.key) ?? 0) <= now())
        .sort(order)[0];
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
      // A notice for work that was set aside is not among the lasting ones: it is seen again on
      // every poll for as long as it is so, and forgotten a while after it was last so.
      const lasting = /^(rule|rules|system|watch|daily):/.test(id);
      if (!lasting && n.sent && n.noted !== false && now() - n.seenAt > KEEP_MS) delete state.notices[id];
    }
  }

  return {
    /** One pass. Never throws for trouble with the system, the chat or the agent. */
    async tick() {
      if (state === undefined) {
        try {
          const saved = await deps.store.load();
          const mine = adapter.upgrade ? adapter.upgrade(saved) : saved;
          const loaded = { ...emptyState(), ...mine };
          assertState(loaded, adapter);
          if (mine !== saved) await deps.store.keep?.();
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
      // Rules that have not changed can still be new to this process, when the file cannot be
      // used on the first pass. Nothing is forgotten then.
      if (loaded.changed || !feeds) makeFeeds(loaded.rules);
      if (loaded.changed) pruneWatches(loaded.rules);
      const ruleByName = new Map(loaded.rules.map((r) => /** @type {[string, R]} */ ([r.name, r])));
      pass += 1;
      const t = now();
      for (const feed of feeds ?? []) {
        if (stopping()) break;
        if (t < (nextPoll.get(feed.id) ?? 0)) continue;
        nextPoll.set(feed.id, t + (feed.everySeconds ?? settings.pollSeconds) * 1000);
        await pollFeed(feed);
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
        ...Object.values(state.items).filter((i) => i.status === "stuck").map((i) => `stuck: ${i.label}`),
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
