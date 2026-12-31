// A made-up system, "Tracker", that is as small as a source can be. `tracker.things` is what
// waits for each kind, and tests change it.

import { RateLimited, SourceError, link, parseRulesFile, plain, label, stringList, tag } from "../index.js";
import { testHost } from "../testing.js";

export const format = {
  events: { thing_ready: { icon: "📌", fields: ["kinds"] }, thing_gone: { icon: "🗑️", fields: ["kinds"] } },
  parseFields(raw) {
    const kinds = stringList(raw.kinds, /^[a-z]+$/, "kinds", "door");
    return kinds.error !== undefined ? { error: kinds.error } : { fields: { kinds: kinds.list } };
  },
  conflict: (rule, earlier) => (earlier.some((r) => r.event === "thing_gone" && rule.event === "thing_gone") ? "only one rule may watch for `thing_gone`" : undefined),
};
export const parse = (source) => parseRulesFile(source, format);

export const DOORS = `
  - name: doors
    event: thing_ready
    kinds: [door]
    instructions: Open it.`;
export const WINDOWS = `
  - name: windows
    event: thing_ready
    kinds: [window]
    instructions: Clean it.`;
export const file = (...rules) => `version: 1\nreport_to: slack:channel:C1\nrules:${rules.join("")}\n`;

export function host(rules, settings = {}, options = {}) {
  const firstSeen = {}; // a thing without a time of its own happened when it was first looked at
  const tracker = { things: [], down: undefined, limitedUntil: 0, confirmDown: false, gone: new Set(), problems: [], polls: 0 };
  const h = testHost({
    rules, parse, ...options,
    settings: { maxInFlight: 1, maxRunsPerRulePerDay: 25, maxAttempts: 3, maxRounds: 5, pollSeconds: 60, jobTimeoutSeconds: 3600, ...settings },
    createAdapter: (now) => ({
      system: "Tracker",
      watchId: (rule) => `${rule.event}:${rule.name}:${rule.kinds.join(",")}`,
      async poll(rule, { watch }) {
        tracker.polls += 1;
        watch.data.polls = (watch.data.polls ?? 0) + 1;
        if (tracker.down) throw new SourceError("Tracker is down", tracker.down);
        if (tracker.limitedUntil) throw new RateLimited("Tracker", tracker.limitedUntil);
        return {
          candidates: tracker.things.filter((t) => rule.kinds.includes(t.kind)).map((t) => ({
            key: `${rule.name}:${t.id}`, event: rule.event, rule, revision: t.rev ?? "r1", at: t.at ?? (firstSeen[`${t.id} ${t.rev}`] ??= now()), bounced: t.bounced,
            url: `https://tracker.example/${t.id}`, label: `T-${t.id}`, title: t.title ?? "A title", data: { id: t.id },
          })),
          problems: tracker.problems,
        };
      },
      async confirm(c) {
        if (tracker.confirmDown) throw new SourceError("Tracker is down", { status: 502 });
        return tracker.gone.has(c.data.id) ? undefined : c;
      },
      openingMessage: (c) => `${tag(c.rule.icon, c.rule.name)} ${link(label(c.label), c.url)}: ${plain(c.title)}`,
      followUpMessage: (c, round) => `Ready again (round ${round}).`,
      facts: (c, { round, attempt }) => [`${c.url} is ready (round ${round}, attempt ${attempt}).`],
      isLabel: (name) => /^T-\d+$/.test(name),
      isUrl: (url) => url.startsWith("https://tracker.example/"),
    }),
  });
  return Object.assign(h, { tracker });
}
