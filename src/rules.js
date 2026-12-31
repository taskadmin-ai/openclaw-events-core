// The rules file: what starts the agent. This part knows the frame that every plugin shares:
// the file, its channel, and the name, event, icon, channel and instructions of a rule. Which
// events exist and what else a rule can say comes from the plugin. Parsing and checking only,
// no I/O except in createRulesStore and checkRulesFile.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isScalar, parseDocument, visit } from "yaml";
import { PAUSE_ICON, count, errorText } from "./messages.js";

const MAX_RULES = 50;
const MAX_INSTRUCTIONS = 8000;
/** The largest rules file that is read. 50 rules with the longest instructions come to about 400 KiB. */
const MAX_FILE_BYTES = 512 * 1024;
/** An emoji can be several code points: a flag, a family, a skin tone. None is longer than this. */
const MAX_ICON_LENGTH = 20;

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const REPORT_TO = /^(slack|discord):channel:([A-Za-z0-9]{1,40})$/;
const SHORTCODE = /^:[a-z0-9_+-]{1,64}:$/;
const COMMON_FIELDS = ["name", "event", "instructions", "icon", "report_to"];

/**
 * @typedef {{ channel: string, id: string, raw: string }} ReportTo
 * @typedef {{ name: string, event: string, icon: string, reportTo: ReportTo, instructions: string }} BaseRule
 * @typedef {{ id: string, rule?: string, text: string, reportTo?: ReportTo }} Problem
 */

/**
 * A rule as the engine sees it: the frame, plus whatever the plugin's own settings became.
 * @template {object} [F={}]
 * @typedef {BaseRule & F} Rule
 */

/**
 * What came of a rules file. `fatal` means that nothing in it can be used.
 * @template {object} [F={}]
 * @typedef {{ fatal?: string, reportTo?: ReportTo, rules: Rule<F>[], problems: Problem[] }} ParsedRules
 */

/**
 * What a plugin adds to the frame.
 *
 * `events` holds each event's default icon and the settings it takes besides the common ones.
 * `parseFields` reads those settings and returns what the rule gets, or why it is refused.
 * `conflict` looks at a rule that is fine by itself next to the ones before it, and returns
 * why the two cannot stand together.
 *
 * @template {object} F
 * @typedef {{
 *   events: Record<string, { icon: string, fields: string[] }>,
 *   parseFields: (raw: any, event: string) => { fields: F, error?: undefined } | { error: string, fields?: undefined },
 *   conflict?: (rule: Rule<F>, earlier: Rule<F>[]) => string | undefined,
 * }} RulesFormat
 */

/** @param {string} value */
function isIcon(value) {
  if (SHORTCODE.test(value)) return true;
  const graphemes = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(value)];
  return graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value);
}

/** @param {unknown} value @returns {ReportTo | undefined} */
export function parseReportTo(value) {
  const m = typeof value === "string" ? REPORT_TO.exec(value.trim()) : null;
  if (!m) return undefined;
  const [raw = "", channel = "", id = ""] = m;
  return { channel, id, raw };
}

/**
 * A list of text values that all match a pattern, without repeats.
 * @param {unknown} value @param {RegExp} pattern @param {string} field @param {string} example
 * @returns {{ list: string[], error?: undefined } | { error: string, list?: undefined }}
 */
export function stringList(value, pattern, field, example) {
  if (!Array.isArray(value) || value.length === 0) return { error: `\`${field}\` must be a list with at least one entry` };
  const bad = value.find((v) => typeof v !== "string" || !pattern.test(v));
  if (bad !== undefined) return { error: `\`${field}\` has an entry that is not valid. Use exact names, for example ${example}` };
  return { list: [...new Set(value)] };
}

/**
 * @template {object} F
 * @param {any} raw one entry of `rules`, as the YAML parser returned it
 * @param {ReportTo} fallback @param {RulesFormat<F>} format
 * @returns {{ rule?: Rule<F>, error?: string }}
 */
function parseRule(raw, fallback, format) {
  const names = Object.keys(format.events);
  const known = typeof raw.event === "string" && Object.hasOwn(format.events, raw.event) ? format.events[raw.event] : undefined;
  if (!known) return { error: `\`event\` must be one of ${names.map((name) => `\`${name}\``).join(", ")}` };
  /** @type {string} */ const event = raw.event;
  const unknown = Object.keys(raw).find((k) => !COMMON_FIELDS.includes(k) && !known.fields.includes(k));
  if (unknown !== undefined) return { error: `\`${unknown.replace(/[^\w-]/g, "?").slice(0, 40)}\` is not a setting for \`${event}\`` };

  const own = format.parseFields(raw, event);
  if (own.error !== undefined) return { error: own.error };

  if (typeof raw.instructions !== "string" || raw.instructions.trim() === "") return { error: "`instructions` is missing" };
  if (raw.instructions.length > MAX_INSTRUCTIONS) return { error: `\`instructions\` is longer than ${MAX_INSTRUCTIONS} characters. Move the detail to a skill` };

  let icon = known.icon;
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string" || [...raw.icon.trim()].length > MAX_ICON_LENGTH || !isIcon(raw.icon.trim())) return { error: "`icon` must be one emoji or one :shortcode:" };
    icon = raw.icon.trim();
    // Whatever is added to it: the pause sign itself is never a rule's icon.
    if (icon.includes(PAUSE_ICON.replace("\ufe0f", ""))) return { error: `\`icon\` cannot be ${PAUSE_ICON}, which marks limits and failures` };
  }

  const reportTo = raw.report_to === undefined ? fallback : parseReportTo(raw.report_to);
  if (!reportTo) return { error: "`report_to` must look like slack:channel:C0123456789 or discord:channel:123456789" };

  // The frame comes last, so a plugin's field can never replace the name or the channel.
  return { rule: { ...own.fields, name: raw.name, event, icon, reportTo, instructions: raw.instructions.trim() } };
}

/**
 * The first key that is written twice in one mapping, made safe to show, or undefined. One
 * pass over the document. @param {import("yaml").Document} doc
 */
function repeatedKey(doc) {
  /** @type {string | undefined} */ let found;
  visit(doc, {
    Map(_, map) {
      const seen = new Set();
      for (const pair of map.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : JSON.stringify(pair.key);
        if (seen.has(key)) {
          found = key.replace(/[^\w-]/g, "?").slice(0, 40);
          return visit.BREAK;
        }
        seen.add(key);
      }
      return undefined;
    },
  });
  return found;
}

/**
 * Parse a rules file. `fatal` means nothing in the file can be used. Otherwise the valid
 * rules are returned, with one problem per refused rule.
 *
 * @template {object} F
 * @param {string} source @param {RulesFormat<F>} format
 * @returns {ParsedRules<F>}
 */
export function parseRulesFile(source, format) {
  /** @param {string} fatal */
  const none = (fatal) => ({ fatal, rules: [], problems: [] });
  /** @type {any} */ let data;
  try {
    // The parser's own check for repeated keys takes time that grows with the square of their
    // number, which a file with many keys turns into seconds. They are checked below instead.
    const doc = parseDocument(source, { uniqueKeys: false });
    const twice = doc.errors.length ? undefined : repeatedKey(doc);
    if (twice !== undefined) return none(`the setting \`${twice}\` is written twice in one place`);
    if (doc.errors.length) {
      const line = doc.errors[0]?.linePos?.[0]?.line;
      return none(`it is not valid YAML${line ? ` (line ${line})` : ""}`);
    }
    data = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return none("it is not valid YAML");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return none("it is empty or not a list of settings");
  if (data.version !== 1) return none("`version` must be 1");
  const unknown = Object.keys(data).find((k) => !["version", "report_to", "rules"].includes(k));
  if (unknown !== undefined) return none("it has a top-level setting other than version, report_to and rules");
  const reportTo = parseReportTo(data.report_to);
  if (!reportTo) return none("the top-level `report_to` is missing or does not look like slack:channel:C0123456789");
  if (!Array.isArray(data.rules)) return none("`rules` must be a list");
  if (data.rules.length > MAX_RULES) return none(`it has more than ${MAX_RULES} rules`);

  /** @type {Rule<F>[]} */ const rules = [];
  /** @type {Problem[]} */ const problems = [];
  const names = new Set();
  data.rules.forEach((/** @type {any} */ raw, /** @type {number} */ index) => {
    const named = raw && typeof raw === "object" && typeof raw.name === "string" && NAME.test(raw.name) ? raw.name : undefined;
    /** @param {string} text */
    const refuse = (text) => problems.push({
      id: `rule:${named ?? index + 1}`, rule: named, text,
      reportTo, // the file's own channel: a rule that is refused does not choose who hears about it
    });
    if (!named) return refuse(`rule number ${index + 1} needs a \`name\` in lower case letters, digits and hyphens`);
    if (names.has(named)) return refuse("another rule already has this name");
    names.add(named);
    let rule, error;
    try {
      ({ rule, error } = parseRule(raw, reportTo, format));
      if (rule) error = format.conflict?.(rule, rules);
    } catch {
      error = "it has a value of a kind that no setting takes"; // nothing in a file may stop the others
    }
    if (!rule || error !== undefined) return refuse(error ?? "it is not valid");
    rules.push(rule);
  });
  return { reportTo, rules, problems };
}

/**
 * Checks a rules file from the command line, for a plugin's own checker script. Prints what is
 * wrong and returns the exit code.
 *
 * @param {string} file @param {(source: string) => ParsedRules<any>} parse
 * @param {{ log(m: string): void, error(m: string): void }} [out]
 */
export async function checkRulesFile(file, parse, out = console) {
  const source = await readFile(file, "utf8").catch(() => undefined);
  if (source === undefined) {
    out.error(`${file}: cannot be read`);
    return 1;
  }
  const { fatal, rules, problems } = parse(source);
  if (fatal) out.error(`${file}: ${fatal}`);
  for (const p of problems) out.error(`${file}: ${p.rule ?? "rule"}: ${p.text}`);
  if (fatal || problems.length) return 1;
  out.log(`${file}: ${count(rules.length, "rule")} OK`);
  return 0;
}

/**
 * Keeps the current rules. Reads the file on every call, so a change applies on the next
 * poll. When the file cannot be used, the last good version stays active, also across a
 * restart.
 *
 * @template {object} F
 * @param {{
 *   id: string, file: string, parse: (source: string) => ParsedRules<F>, lastGoodFile: string,
 *   isCommitted?: (file: string, bytes: Uint8Array) => Promise<boolean>, logger: { info(m: string): void, warn(m: string): void },
 * }} options
 */
export function createRulesStore({ id, file, parse, lastGoodFile, isCommitted, logger }) {
  let hash = "";
  let failures = 0;
  /** @type {ParsedRules<F>} */
  let current = { rules: [], problems: [] };
  /** The last content that was parsed and what came of it, so a refused file is not parsed again on every pass. */
  let tried = { hash: "", result: /** @type {ParsedRules<F> | undefined} */ (undefined) };

  async function useLastGood() {
    if (current.reportTo) return;
    try {
      const saved = parse(await readFile(lastGoodFile, "utf8"));
      if (!saved.fatal) current = saved;
    } catch { /* nothing saved yet */ }
  }

  /**
   * The bytes of the rules file, or why it is not read. The path is opened without waiting and
   * then checked through the open file, so a pipe or a device in its place can neither hang
   * the read nor flood it, also when the path is swapped in between.
   *
   * @returns {Promise<{ bytes: Buffer, fatal?: undefined } | { fatal: string, bytes?: undefined }>}
   */
  async function read() {
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      const info = await handle.stat();
      if (!info.isFile()) return { fatal: "it is not a regular file" };
      if (info.size > MAX_FILE_BYTES) return { fatal: `it is larger than ${MAX_FILE_BYTES / 1024} KiB` };
      const bytes = await handle.readFile();
      if (bytes.length > MAX_FILE_BYTES) return { fatal: `it is larger than ${MAX_FILE_BYTES / 1024} KiB` };
      return { bytes };
    } catch {
      return { fatal: "it cannot be read" };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return {
    /** @returns {Promise<{ reportTo?: ReportTo, rules: Rule<F>[], problems: Problem[], changed: boolean, unreadable?: string }>} */
    async refresh() {
      const got = await read();
      let fatal = got.fatal;
      const bytes = got.bytes ?? Buffer.alloc(0);
      const nextHash = createHash("sha256").update(bytes).digest("hex");
      if (!fatal && nextHash === hash) {
        failures = 0;
        return { ...current, changed: false };
      }
      let parsed;
      if (!fatal && isCommitted && !(await isCommitted(file, bytes))) fatal = "it has changes that are not committed to Git";
      if (!fatal) {
        if (tried.hash !== nextHash) {
          let result;
          try {
            result = parse(bytes.toString("utf8"));
          } catch {
            result = { fatal: "it cannot be understood as a rules file", rules: [], problems: [] };
          }
          tried = { hash: nextHash, result };
        }
        parsed = tried.result;
        fatal = parsed?.fatal;
      }
      if (fatal || !parsed) {
        failures += 1;
        await useLastGood();
        // A checkout being updated can look broken for a moment, so report from the second time on.
        return { ...current, changed: false, ...(failures > 1 ? { unreadable: fatal } : {}) };
      }
      failures = 0;
      hash = nextHash;
      current = parsed;
      try {
        await mkdir(dirname(lastGoodFile), { recursive: true });
        await writeFile(`${lastGoodFile}.tmp`, bytes, { mode: 0o600 });
        await rename(`${lastGoodFile}.tmp`, lastGoodFile);
      } catch (err) {
        // The new rules are in use either way. Only the copy for the next restart is missing.
        logger.warn(`${id}: could not save the rules as the last good version: ${errorText(err)}`);
      }
      logger.info(`${id}: loaded ${count(parsed.rules.length, "rule")}, refused ${parsed.problems.length}`);
      return { ...current, changed: true };
    },
  };
}
