// Everything a plugin takes from this package. What is not listed here is internal.

export { createEngine, emptyState } from "./src/engine.js";
export { RateLimited, SourceError } from "./src/errors.js";
export {
  PAUSE_ICON, code, count, errorText, label, link, marked, pauseMessage, plain, plural, tag,
} from "./src/messages.js";
export { checkRulesFile, createRulesStore, parseReportTo, parseRulesFile, stringList } from "./src/rules.js";
export {
  createCommittedCheck, createEndCheck, createPoller, createRunCheck, createSender, createStateStore, threadSessionKey,
} from "./src/runtime.js";
export { createEventsService } from "./src/service.js";
export { commonSettings, resolveModel, settingsReader } from "./src/settings.js";

/** @typedef {import("./src/engine.js").Watch} Watch */
/** @typedef {import("./src/engine.js").WatchProblem} WatchProblem */
/** @typedef {import("./src/rules.js").Problem} Problem */
/** @typedef {import("./src/rules.js").ReportTo} ReportTo */
/**
 * @template {object} [F={}]
 * @typedef {import("./src/rules.js").Rule<F>} Rule
 */
/**
 * @template {object} F
 * @typedef {import("./src/engine.js").Candidate<F>} Candidate
 */
/**
 * @template {object} F
 * @typedef {import("./src/engine.js").Adapter<F>} Adapter
 */
/**
 * @template {object} F
 * @typedef {import("./src/engine.js").Feed<F>} Feed
 */
/** @typedef {import("./src/engine.js").Item} Item */
/** @typedef {import("./src/engine.js").PollContext} PollContext */
/** @typedef {import("./src/engine.js").Standing} Standing */
/**
 * @template {object} F
 * @typedef {import("./src/rules.js").RulesFormat<F>} RulesFormat
 */
