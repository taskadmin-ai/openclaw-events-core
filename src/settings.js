// Host settings: the limits an operator sets in the Gateway config.

/** @param {unknown} value @returns {string | undefined} */
function text(value) {
  // An unresolved SecretRef arrives as an object, an unresolved ${VAR} keeps its braces.
  return typeof value === "string" && value.trim() !== "" && !value.includes("${") ? value.trim() : undefined;
}

/**
 * Reads the host settings of one plugin. A setting that is given but cannot be used is never
 * replaced by its default without a word: it goes into `problems`, and the plugin does not
 * start with any. OpenClaw checks the config against the manifest first, so this is the
 * second line.
 *
 * @param {any} [raw] @param {Record<string, string | undefined>} [env]
 */
export function settingsReader(raw = {}, env = {}) {
  /** @type {string[]} */ const problems = [];
  const reader = {
    problems,
    /** @param {string} key @param {number} fallback @param {number} min */
    int(key, fallback, min) {
      const value = raw[key];
      if (value === undefined) return fallback;
      if (typeof value === "number" && Number.isInteger(value) && value >= min) return value;
      problems.push(`${key} must be a whole number of at least ${min}`);
      return fallback;
    },
    /** @param {string} key @param {boolean} fallback */
    flag(key, fallback) {
      const value = raw[key];
      if (value === undefined) return fallback;
      if (typeof value === "boolean") return value;
      problems.push(`${key} must be true or false`);
      return fallback;
    },
    /** Text that has to be usable when it is given: a variable or secret that did not resolve is not "left out". @param {string} key */
    given(key) {
      if (raw[key] === undefined) return undefined;
      const value = text(raw[key]);
      if (value === undefined) problems.push(`${key} is set but has no usable value. A variable or secret that did not resolve?`);
      return value;
    },
    /**
     * A setting that falls back to the environment, but only when it is left out: never in
     * place of one that did not resolve.
     * @param {string} key @param {...string} names
     */
    givenOrEnv(key, ...names) {
      if (raw[key] !== undefined) return reader.given(key);
      // The first variable that is there counts. One that did not resolve is not passed over.
      const name = names.find((n) => env[n] !== undefined && env[n]?.trim() !== "");
      const value = name === undefined ? undefined : text(env[name]);
      if (name !== undefined && value === undefined) problems.push(`${name} in the environment has no usable value. A variable that did not resolve?`);
      return value;
    },
    /** @param {string} key @param {RegExp} pattern @param {string} what what each entry should be, for the message */
    list(key, pattern, what) {
      if (raw[key] === undefined) return [];
      const entries = Array.isArray(raw[key]) ? raw[key].map((/** @type {unknown} */ v) => (typeof v === "string" ? v.trim() : "")) : [];
      const good = entries.filter((/** @type {string} */ v) => pattern.test(v));
      if (good.length === 0 || good.length < entries.length) problems.push(`${key} must be a list of ${what}`);
      return /** @type {string[]} */ (good);
    },
  };
  return reader;
}

/** @typedef {ReturnType<typeof settingsReader>} SettingsReader */

/**
 * The settings that every event plugin has. How often to look depends on what the system
 * allows, so the plugin says what is usual and what is the least.
 * @param {SettingsReader} reader @param {any} [raw] @param {{ pollSeconds?: number, minPollSeconds?: number }} [usual]
 */
export function commonSettings(reader, raw = {}, { pollSeconds = 60, minPollSeconds = 15 } = {}) {
  return {
    problems: reader.problems,
    rulesFile: reader.given("rulesFile"),
    requireCommittedRules: reader.flag("requireCommittedRules", true),
    agentId: reader.given("agentId") ?? "main",
    model: raw.model === undefined ? "" : reader.given("model") ?? "",
    maxInFlight: reader.int("maxInFlight", 1, 1),
    maxRunsPerRulePerDay: reader.int("maxRunsPerRulePerDay", 100, 1),
    maxAttempts: reader.int("maxAttempts", 3, 1),
    pollSeconds: reader.int("pollSeconds", pollSeconds, minPollSeconds),
    jobTimeoutSeconds: reader.int("jobTimeoutSeconds", 3600, 60),
  };
}

/** @typedef {ReturnType<typeof commonSettings>} CommonSettings */

/** @param {string} value */
function parseModelRef(value) {
  const slash = value.indexOf("/");
  if (slash < 1 || slash === value.length - 1 || /\s/.test(value)) return undefined;
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/**
 * Resolve the `model` setting: a provider/model reference, or an alias from the Gateway
 * config (the agent's own model map wins over the defaults). A value that does not
 * resolve is an error, so a typo never moves work to another model unnoticed.
 *
 * @param {string} wanted @param {any} config @param {string} agentId
 * @returns {{ ref?: { provider: string, model: string }, error?: string }}
 */
export function resolveModel(wanted, config, agentId) {
  if (!wanted) return {};
  if (wanted.includes("/")) {
    const ref = parseModelRef(wanted);
    return ref ? { ref } : { error: `"${wanted}" is not a provider/model reference` };
  }
  for (const map of [config?.agents?.entries?.[agentId]?.models, config?.agents?.defaults?.models]) {
    for (const [key, entry] of Object.entries(map ?? {})) {
      const alias = typeof entry?.alias === "string" ? entry.alias.trim() : "";
      if (alias && alias.toLowerCase() === wanted.toLowerCase()) {
        const ref = parseModelRef(key);
        return ref ? { ref } : { error: `alias "${wanted}" points at "${key}", which is not a provider/model reference` };
      }
    }
  }
  return { error: `"${wanted}" is neither a provider/model reference nor a model alias in the Gateway config` };
}
