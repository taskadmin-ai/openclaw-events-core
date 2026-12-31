// The optional parts of an adapter. The made-up system here is a desk with requests: a request
// ends when the desk says so, and all rules share one question.

import assert from "node:assert/strict";
import { test } from "node:test";
import { SourceError } from "../index.js";
import { testHost } from "../testing.js";
import { DOORS, WINDOWS, file, parse } from "./helpers.js";

/** `more` holds the optional parts, or replaces what is here. */
function desk({ rules = file(DOORS), settings = {}, open = false, ...more } = {}) {
  const d = { listed: [], problems: [], down: false, marks: [], delivered: [], polls: 0 };
  const h = testHost({
    rules, parse,
    settings: { maxInFlight: 1, maxRunsPerRulePerDay: 100, maxAttempts: 2, maxRounds: 3, pollSeconds: 60, jobTimeoutSeconds: 3600, ...settings },
    createAdapter: (now) => ({
      system: "Desk",
      feeds: (all) => [{
        id: "requests", rule: all[0],
        async poll() {
          d.polls += 1;
          if (d.down) throw new SourceError("down", { status: 502 });
          return { candidates: d.listed.map((n) => ({
            key: `request:${n.id ?? n}`, event: n.event ?? all[0].event, rule: all.find((r) => r.name === n.rule) ?? all[0], revision: n.rev ?? "r", at: now(),
            url: `https://desk.example/${n.id ?? n}`, label: `D-${n.id ?? n}`, title: "A title", scope: n.scope, open, ...n.more,
          })), problems: d.problems };
        },
      }],
      covers: (rule, item) => rule.event === item.event,
      confirm: async (c) => c,
      openingMessage: (c) => `new ${c.label}`, followUpMessage: (c, round) => `again ${c.label} ${round}`,
      facts: (c) => [`${c.url} waits.`], isUrl: (u) => u.startsWith("https://desk.example/"), isLabel: (l) => /^D-\w+$/.test(l),
      ...(typeof more.parts === "function" ? more.parts(d) : more.parts),
    }),
    ...(more.stopping ? { stopping: more.stopping } : {}),
  });
  return Object.assign(h, { desk: d });
}
const status = (h, id) => h.engine.state.items[`request:${id}`]?.status;

test("work that the system ends: a run that did not do it is tried again, then a person is told, and the system can still end it", async () => {
  const h = desk({ open: true });
  h.desk.listed = [1];
  await h.tick();
  h.end();
  await h.tick();
  await h.tick();
  assert.deepEqual([status(h, 1), h.started.length], ["active", 1], "the list can lag, so it gets two minutes");
  await h.tick();
  assert.equal(h.started.length, 2, "the run ended well, and still it is not done");
  h.end();
  for (let i = 0; i < 4; i += 1) await h.tick();
  assert.equal(status(h, 1), "stuck");
  assert.match(h.paused()[0], /Failed on .*\nMy run failed 2 times\./);
  assert.match(h.failures.at(-1), /stuck: D-1/);
  h.desk.listed = [];
  await h.tick();
  assert.deepEqual([status(h, 1), h.failures.at(-1)], ["done", "ok"]);
  h.desk.listed = [1];
  await h.tick();
  assert.match(h.sent.at(-1).text, /again D-1 2/, "listed again is a new round, although its revision is the same");
});

test("work that the system ends during the run keeps its slot until the run is over, and can come back meanwhile", async () => {
  const h = desk({ open: true });
  h.desk.listed = [1];
  await h.tick();
  h.desk.listed = [2];
  await h.tick();
  assert.deepEqual([status(h, 1), h.started.length], ["active", 1]);
  h.desk.listed = [1, 2];
  await h.tick();
  h.end();
  await h.tick();
  assert.equal(h.engine.state.items["request:1"].round, 1);
  assert.equal(h.started.length, 2);
  h.end("ok");
  h.desk.listed = [1];
  await h.tick();
  await h.tick();
  assert.equal(h.engine.state.items["request:1"].round, 2, "a new round, and no failed one");
});

test("when the system never says whether it is done, a person is told and the slot is free", async () => {
  const h = desk({ open: true });
  h.desk.listed = [1];
  await h.tick();
  h.desk.down = true;
  h.end();
  await h.tick();
  assert.equal(status(h, 1), "active");
  await h.tick(3_600_000);
  assert.equal(status(h, 1), "stuck");
  assert.ok(h.paused().some((t) => /Desk does not tell me whether the work is done/.test(t)));
});

test("an adapter corrects the engine where it knows better, and only there", async () => {
  const cut = new Set();
  const usual = [];
  const h = desk({ open: true, parts: { standing: (item, known) => { usual.push(known); return known === "done" && cut.has(item.label) ? "unknown" : known; } } });
  h.desk.listed = [1];
  await h.tick();
  cut.add("D-1"); // the list was longer than what was read
  h.desk.listed = [];
  await h.tick();
  assert.equal(status(h, 1), "active");
  h.end();
  await h.tick();
  assert.equal(status(h, 1), "active", "nothing is decided on a list that says too little");
  await h.tick(5000);
  assert.equal(usual.at(-1), "wait", "a pass without a poll has no news");
  cut.clear();
  await h.tick();
  assert.equal(status(h, 1), "done");
  const plain = desk({ parts: { standing: (item, known) => { usual.push(known); return known; } } });
  plain.desk.listed = [1];
  await plain.tick();
  plain.end();
  await plain.tick();
  assert.deepEqual([usual.at(-1), status(plain, 1)], [undefined, "done"], "work that is not open ends with its run");
});

test("a retry waits for news from the system, and ends when nothing is left to do", async () => {
  const waiting = desk({ open: true });
  waiting.desk.listed = [1];
  await waiting.tick();
  waiting.end("error");
  for (let i = 0; i < 3; i += 1) await waiting.tick();
  assert.equal(waiting.started.length, 2);

  let wanted = true;
  const h = desk({ parts: { stillWanted: () => wanted } });
  h.desk.listed = [1];
  await h.tick();
  wanted = false;
  h.end("error");
  await h.tick();
  assert.deepEqual([status(h, 1), h.started.length, h.paused().length], ["done", 1, 0]);
  wanted = true;
  await h.tick();
  assert.equal(h.started.length, 2, "if it shows up again, that is new, with the same revision too");
});

test("a mark is made once, kept over a retry, and taken off when the work is over", async () => {
  const seen = [];
  let refuse = false;
  const h = desk({ parts: {
    started: async (item) => { seen.push(`on ${item.label}`); return { id: 7 }; },
    ended: async (item, mark) => { seen.push(`off ${item.label} ${mark.id}`); if (refuse) throw new SourceError("busy", { status: 502 }); },
  } });
  h.desk.listed = [1];
  await h.tick();
  h.end("error");
  await h.tick();
  assert.deepEqual(seen, ["on D-1"]);
  refuse = true;
  h.end();
  await h.tick();
  h.boot(); // what is left to do survives a restart
  await h.tick(5000);
  await h.tick(5000);
  assert.deepEqual(seen, ["on D-1", "off D-1 7"], "asked again in a minute, not on every pass");
  refuse = false;
  await h.tick();
  await h.tick();
  assert.deepEqual(seen.slice(2), ["off D-1 7"]);
});

test("a mark is saved right away, or a stop before the end of the pass would leave it up for good", async () => {
  const h = desk({ parts: { started: async () => ({ id: 7 }) } });
  h.desk.listed = [1];
  h.desk.problems = [{ id: "p", reason: "Something is odd." }];
  let saved;
  h.sent.push = (m) => { // the notice goes out after the runs have started, and the process could be killed there
    if (m.text.startsWith("⏸️")) saved = JSON.parse(h.saved).items["request:1"].mark;
    return Array.prototype.push.call(h.sent, m);
  };
  await h.tick();
  assert.deepEqual(saved, { id: 7 });
});

test("a mark that cannot be made does not stop the run", async () => {
  const h = desk({ parts: { started: async () => { throw new Error("not allowed"); } } });
  h.desk.listed = [1];
  await h.tick();
  assert.equal(status(h, 1), "active");
  assert.ok(h.logs.some((l) => /could not mark D-1 as started: not allowed/.test(l)));
});

test("a notice goes to a second place as well, and each place is tried on its own", async () => {
  let refuse = true;
  const h = desk({ settings: { maxAttempts: 1 }, parts: (d) => ({
    words: (item, { kind, count }) => ({ reason: `${kind} ${count}.`, next: "Ask me." }),
    note: (item, { reason }) => ({ to: item.label, reason }),
    isNote: (n) => typeof n.to === "string",
    deliver: async (n) => { if (refuse) throw new Error("closed"); d.delivered.push(n); },
  }) });
  h.desk.listed = [1];
  await h.tick();
  h.end("error");
  await h.tick();
  assert.deepEqual(h.paused(), ["⏸️ **[doors]** Failed on [D-1](<https://desk.example/1>)\nfailed 1.\nAsk me."]);
  assert.match(h.failures.at(-1), /notice not delivered/);
  h.boot();
  refuse = false;
  await h.tick(3 * 60_000);
  assert.deepEqual([h.desk.delivered, h.paused().length], [[{ to: "D-1", reason: "failed 1." }], 1]);
  assert.equal(h.failures.at(-1), "ok");
  const saved = JSON.parse(h.saved);
  Object.values(saved.notices)[0].note = { to: 5 };
  h.saved = JSON.stringify(saved);
  h.boot();
  await assert.rejects(h.tick(), /the note of the notice/);
});

test("the limit can be said right after the last round, once the system confirms it", async () => {
  /** @type {any} */ let answer = undefined;
  let asked = 0;
  const h = desk({ settings: { maxRounds: () => 1 }, parts: { lastRoundOver: async () => { asked += 1; if (answer === "down") throw new SourceError("down"); return answer; } } });
  h.desk.listed = [1];
  await h.tick();
  h.desk.listed = [];
  h.end();
  await h.tick();
  answer = "down";
  await h.tick();
  assert.equal(h.paused().length, 0);
  answer = undefined;
  await h.tick();
  const before = asked;
  for (let i = 0; i < 10; i += 1) await h.tick(5000);
  assert.equal(asked, before, "no answer is asked for once a minute, not on every pass");
  answer = true;
  await h.tick();
  await h.tick();
  assert.equal(h.paused().length, 1);
  assert.match(h.paused()[0], /I've had 1 run on this, which is the limit/);
});

test("work that is still there after its last round is unsolved, and that says the limit", async () => {
  for (const unsolved of [true, false]) {
    const h = desk({ settings: { maxRounds: (event) => (event === "thing_ready" ? 1 : 9) } });
    h.desk.listed = [{ id: 1, more: { unsolved } }];
    await h.tick();
    h.end();
    for (let i = 0; i < 3; i += 1) await h.tick();
    assert.equal(h.paused().length, unsolved ? 1 : 0);
  }
});

test("quiet work is seen and not started", async () => {
  const h = desk();
  h.desk.listed = [{ id: 1, more: { quiet: true } }];
  await h.tick();
  assert.equal(h.started.length, 0);
  h.desk.listed = [1];
  await h.tick();
  assert.equal(h.started.length, 1);
});

test("one lane runs one at a time, and the adapter's order comes before the engine's", async () => {
  const gone = DOORS.replace("name: doors", "name: gone").replace("thing_ready", "thing_gone");
  const h = desk({ rules: file(DOORS, gone), settings: { maxInFlight: 5 }, parts: {
    lane: (event) => (event === "thing_gone" ? "slow" : undefined),
    rank: (c) => -Number(c.label.slice(2)),
  } });
  const slow = (id) => ({ id, event: "thing_gone", rule: "gone" });
  h.desk.listed = [1, slow(2), 3, slow(4)];
  await h.tick();
  assert.deepEqual(h.started.map((r) => /example\/(\d)/.exec(r.message)[1]), ["4", "3", "1"]);
  h.runs.run1 = "ok";
  await h.tick();
  assert.match(h.started.at(-1).message, /example\/2/);
});

test("work that is set aside is not handled, and its problem is said once for its part of the system", async () => {
  let closed = true;
  const h = desk({ settings: { maxInFlight: 5 }, parts: {
    confirm: async (c) => (closed && c.scope === "east" ? { aside: true, problem: { id: "x", reason: "`east` is closed.", next: "" } } : c),
  } });
  const east = (id) => ({ id, scope: "east" });
  h.desk.listed = [east(1), east(2), { id: 3, scope: "west" }];
  for (let i = 0; i < 3; i += 1) await h.tick();
  assert.equal(h.started.length, 1);
  assert.deepEqual(h.paused(), ["⏸️ **[doors]** Paused\n`east` is closed."]);
  closed = false;
  await h.tick();
  assert.equal(h.started.length, 3);
  closed = true;
  h.desk.listed = [east(4)];
  await h.tick();
  assert.equal(h.paused().length, 2, "said again when it comes back");
  h.desk.listed = [];
  h.rules = file(DOORS.replace("Open it", "Paint it"));
  await h.tick();
  const aside = () => Object.keys(h.engine.state.notices).filter((id) => id.startsWith("aside:"));
  assert.deepEqual(aside(), ["aside:doors:east"], "kept over a change that leaves its rule in place");
  h.rules = file(DOORS.replace("kinds: [door]", "kinds: [door]\n    colour: red"));
  await h.tick();
  assert.deepEqual(aside(), ["aside:doors:east"], "a rule that is only refused keeps it, as it keeps its place");
  h.rules = file(WINDOWS);
  await h.tick();
  assert.deepEqual(aside(), [], "and forgotten with its rule");
});

test("a retry whose feed has no list yet: one notice for its part of the system", async () => {
  let closed = false;
  const h = desk({ parts: { confirm: async (c) => (closed ? { aside: true, problem: { id: "x", reason: "`east` is closed.", next: "" } } : c) } });
  h.desk.listed = [{ id: 1, scope: "east" }];
  await h.tick();
  closed = true;
  h.end("error");
  h.desk.down = true;
  h.boot(); // a new process, and its first poll fails
  await h.tick(); await h.tick();
  h.desk.down = false;
  await h.tick(); await h.tick();
  const aside = () => Object.keys(h.engine.state.notices).filter((id) => id.startsWith("aside:"));
  assert.equal(h.paused().filter((t) => /is closed/.test(t)).length, 1);
  assert.deepEqual(aside(), ["aside:doors:east"]);
  closed = false;
  await h.tick(); await h.tick();
  assert.deepEqual(aside(), []);
});

test("a retry of work that was saved without its scope takes it from the list of its feed", async () => {
  // Work that an earlier version saved, or that an adapter took over from a state of its own.
  const seen = [];
  const h = desk({ parts: { confirm: async (c) => { seen.push(c.scope); return c; } } });
  h.desk.listed = [{ id: 1, scope: "east" }];
  await h.tick();
  h.end("error");
  const saved = JSON.parse(h.saved);
  delete saved.items["request:1"].scope;
  h.saved = JSON.stringify(saved);
  h.boot();
  await h.tick(); await h.tick();
  assert.deepEqual(seen, ["east", "east"]);
  assert.equal(h.engine.state.items["request:1"].scope, "east", "and it is saved from then on");
});

test("the scope of work is what its feed said, whatever the answer just before the start leaves out", async () => {
  const h = desk({ parts: { confirm: async ({ key, event, rule, revision, url, label, at }) => ({ key, event, rule, revision, url, label, at }) } });
  h.desk.listed = [{ id: 1, scope: "east" }];
  await h.tick();
  assert.equal(h.engine.state.items["request:1"].scope, "east");
});

test("a saved scope that could not be one stops the plugin", async () => {
  const h = desk();
  h.desk.listed = [{ id: 1, scope: "east" }];
  await h.tick();
  for (const scope of [7, "east\nwest", "x".repeat(300)]) {
    const saved = JSON.parse(h.saved);
    saved.items["request:1"].scope = scope;
    h.saved = JSON.stringify(saved);
    h.boot();
    await assert.rejects(h.tick(), /the scope of the item/);
  }
});

test("a problem with work that is set aside is not said again when the plugin is loaded anew", async () => {
  // The first pass of a process finds the rules new, like after a change of them.
  const h = desk({ parts: { confirm: async () => ({ aside: true, problem: { id: "x", reason: "`east` is closed.", next: "" } }) } });
  h.desk.listed = [{ id: 1, scope: "east" }];
  for (let i = 0; i < 3; i += 1) await h.tick();
  assert.equal(h.paused().length, 1);
  for (let i = 0; i < 3; i += 1) { h.boot(); await h.tick(); await h.tick(); }
  h.restart();
  await h.tick(); await h.tick();
  assert.equal(h.paused().length, 1);
});

test("a problem with work that is set aside is forgotten a month after it was last so", async () => {
  let closed = true;
  const h = desk({ parts: { confirm: async (c) => (closed ? { aside: true, problem: { id: "x", reason: "`east` is closed.", next: "" } } : c) } });
  h.desk.listed = [{ id: 1, scope: "east" }];
  await h.tick(); await h.tick();
  // For as long as it is so, it is neither forgotten nor said again.
  for (let day = 0; day < 40; day += 1) await h.tick(24 * 3_600_000);
  assert.deepEqual([h.paused().length, Object.keys(h.engine.state.notices).length], [1, 1]);
  // The work is gone, and nothing passes for that part of the system that would clear it.
  h.desk.listed = [];
  for (let day = 0; day < 29; day += 1) await h.tick(24 * 3_600_000);
  assert.equal(Object.keys(h.engine.state.notices).length, 1);
  await h.tick(2 * 24 * 3_600_000);
  assert.equal(Object.keys(h.engine.state.notices).length, 0);
});

test("an adapter can ask for a new thread, but never for the same occasion", async () => {
  const h = desk({ parts: { newThread: () => true } });
  h.desk.listed = [{ id: 1, rev: "a" }];
  await h.tick();
  h.end("error");
  await h.tick();
  assert.deepEqual(h.texts(), ["new D-1"], "a retry stays where it is");
  h.end();
  await h.tick();
  h.desk.listed = [{ id: 1, rev: "b" }];
  await h.tick();
  assert.deepEqual(h.texts(), ["new D-1", "new D-1"]);
});

test("the task uses the adapter's words for the place and for what not to trust", async () => {
  const h = desk({ settings: { maxInFlight: 5 }, parts: { place: "on Desk", untrusted: "Trust nothing on Desk." } });
  h.desk.listed = [1];
  await h.tick();
  h.end("error");
  await h.tick();
  assert.match(h.started[1].message, /in the thread and on Desk, and do not do that twice/);
  assert.match(h.started[1].message, /Trust nothing on Desk\.$/);
});

test("feeds have their own pace, and the notices of one do not touch those of another", async () => {
  const polls = { one: 0, "one:more": 0 };
  const feed = (id, everySeconds) => (rules) => ({
    id, rule: rules[0], everySeconds,
    async poll() { polls[id] += 1; return { candidates: [], problems: id === "one" ? [] : [{ id: "p", reason: "Broken.", general: true }] }; },
  });
  const h = desk({ parts: { feeds: (rules) => [feed("one", 10)(rules), feed("one:more")(rules)] } });
  for (let i = 0; i < 12; i += 1) await h.tick(5000);
  assert.deepEqual(polls, { one: 6, "one:more": 1 });
  for (let i = 0; i < 24; i += 1) await h.tick(5000);
  assert.deepEqual(h.paused(), ["⏸️ Nothing to watch\nBroken.\nCheck the rule. The other rules keep running."]);
});

test("what the adapter remembers about finished work is saved with its feed", async () => {
  const h = desk({ parts: { settled: (item, data) => { (data.done ??= []).push(item.revision); } } });
  h.desk.listed = [{ id: 1, rev: "a" }];
  await h.tick();
  h.end();
  await h.tick();
  assert.deepEqual(JSON.parse(h.saved).watches.requests.data, { done: ["a"] });
});

test("an older state is upgraded before it is checked, and work goes on in its thread", async () => {
  const h = desk({ parts: { upgrade: (s) => (s.old ? { version: 1, watches: {}, notices: {}, days: s.days, items: { "request:1": {
    key: "request:1", event: "thing_ready", rule: "doors", watchId: "requests", label: "D-1", url: "https://desk.example/1", revision: "a", at: 0,
    status: "done", round: 2, attempt: 0, doneAt: 1, handled: "a", openedFor: "a", thread: { raw: "slack:channel:C1", channel: "slack", target: "channel:C1", messageId: "9.9" },
  } } } : s) } });
  h.saved = JSON.stringify({ old: true, version: 1, days: { date: "", runs: {} } });
  h.boot();
  h.desk.listed = [{ id: 1, rev: "a" }];
  await h.tick();
  assert.equal(h.started.length, 0);
  h.desk.listed = [{ id: 1, rev: "b" }];
  await h.tick();
  assert.deepEqual([h.sent.at(-1).text, h.sent.at(-1).threadId], ["again D-1 3", "9.9"]);
  assert.equal(JSON.parse(h.kept).old, true, "the file from before is kept, so that version can come back");
  h.kept = undefined;
  h.boot();
  await h.tick();
  assert.equal(h.kept, undefined, "and is not replaced by one of the new kind");
});

test("saved work of an adapter is checked by the adapter", async () => {
  const h = desk({ parts: { isData: (item) => item.data?.n === undefined } });
  h.desk.listed = [1];
  await h.tick();
  const saved = JSON.parse(h.saved);
  saved.items["request:1"].data = { n: "../x" };
  h.saved = JSON.stringify(saved);
  h.boot();
  await assert.rejects(h.tick(), /the data of the item/);
});

test("rules share a feed, and a rule that takes over work finds it", async () => {
  const h = desk({ rules: file(DOORS, WINDOWS), open: true });
  h.desk.listed = [{ id: 1, rule: "windows" }];
  await h.tick();
  assert.match(h.started[0].message, /rule "windows"/);
  h.rules = file(DOORS);
  h.end("error");
  h.desk.listed = [1];
  for (let i = 0; i < 4; i += 1) await h.tick();
  assert.match(h.started[1].message, /rule "doors"\./);
});

test("work stays open when the answer just before the start does not say so", async () => {
  const h = desk({ open: true, parts: { confirm: async ({ key, event, rule, revision, url, label, at }) => ({ key, event, rule, revision, url, label, at }) } });
  h.desk.listed = [1];
  await h.tick();
  h.end();
  for (let i = 0; i < 4; i += 1) await h.tick();
  assert.deepEqual([h.engine.state.items["request:1"].round, h.engine.state.items["request:1"].open], [1, true], "a retry of the same round, and not round after round");
});

/** One question for all rules whose ID names what it asks for, so it changes with the rules. */
const naming = (d) => ({
  feeds: (rules) => [{
    id: `requests:${rules.map((r) => r.name).join("+")}`, rule: rules[0],
    async poll() {
      if (d.down) throw new SourceError("down", { status: 502 });
      return { candidates: d.listed.map((n) => ({ key: `request:${n}`, event: rules[0].event, rule: rules[0], revision: "r", at: 0, url: `https://desk.example/${n}`, label: `D-${n}`, open: true })) };
    },
  }],
});

test("open work whose feed gets another ID goes on with the feed that lists it", async () => {
  const h = desk({ parts: naming });
  h.desk.listed = [1];
  await h.tick();
  h.rules = file(DOORS, WINDOWS);
  await h.tick();
  assert.equal(h.engine.state.items["request:1"].watchId, "requests:doors+windows");
  h.end("error");
  for (let i = 0; i < 4; i += 1) await h.tick();
  assert.equal(h.started.length, 2, "its retry is not forgotten");
  h.desk.listed = [];
  h.end();
  await h.tick();
  assert.equal(status(h, 1), "done");
});

test("open work that no feed lists any more is done, and does not keep its slot", async () => {
  for (const outcome of ["ok", "error"]) {
    const h = desk({ parts: naming });
    h.desk.listed = [1];
    await h.tick();
    h.desk.listed = [2]; // over at the same moment as the rules change, so no feed ever takes it
    h.rules = file(DOORS, WINDOWS);
    h.end(outcome);
    for (let i = 0; i < 3; i += 1) await h.tick();
    assert.equal(status(h, 1), "done");
    assert.match(h.started[1].message, /example\/2/, "the slot is free");
    assert.deepEqual(h.paused(), []);
  }
});

test("open work without a feed while the system does not answer has an end too, and a person is told", async () => {
  const h = desk({ settings: { jobTimeoutSeconds: 600 }, parts: naming });
  h.desk.listed = [1];
  await h.tick();
  h.desk.down = true;
  h.rules = file(DOORS, WINDOWS);
  h.end();
  for (let i = 0; i < 12; i += 1) await h.tick();
  assert.equal(status(h, 1), "stuck");
  assert.ok(h.paused().some((t) => /does not tell me whether the work is done/.test(t)));
  h.desk.down = false;
  h.desk.listed = [];
  await h.tick();
  assert.equal(status(h, 1), "done");
});

test("stuck work ends when its rule no longer covers it", async () => {
  let covers = true;
  const h = desk({ settings: { maxAttempts: 1 }, parts: (d) => ({ ...naming(d), covers: () => covers }) });
  h.desk.listed = [1];
  await h.tick();
  h.end();
  for (let i = 0; i < 4; i += 1) await h.tick();
  assert.equal(status(h, 1), "stuck");
  covers = false;
  h.desk.listed = [];
  h.desk.down = true;
  h.rules = file(WINDOWS, DOORS);
  await h.tick();
  assert.equal(status(h, 1), "done");
});

test("work that is no longer open ends with its run again", async () => {
  const h = desk();
  h.desk.listed = [{ id: 1, more: { open: true } }];
  await h.tick();
  h.desk.listed = [];
  h.end();
  await h.tick();
  h.desk.listed = [{ id: 1, rev: "b" }];
  await h.tick();
  h.end();
  await h.tick();
  assert.deepEqual([status(h, 1), h.engine.state.items["request:1"].round, h.started.length], ["done", 2, 2]);
  assert.equal("open" in JSON.parse(h.saved).items["request:1"], false);
});
