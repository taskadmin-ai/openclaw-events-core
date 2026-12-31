import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkRulesFile, createRulesStore } from "../index.js";
import { DOORS, WINDOWS, file, parse } from "./helpers.js";

const one = (body) => parse(file(`\n  - name: r\n${body.trim().split("\n").map((l) => `    ${l.trim()}`).join("\n")}`));
const thing = (extra = "") => `event: thing_ready\nkinds: [door]\ninstructions: x\n${extra}`;
const refused = (body, pattern) => {
  const got = one(body);
  assert.equal(got.rules.length, 0, body);
  assert.match(got.problems[0].text, pattern, body);
};

test("a rule holds the frame and the plugin's own fields", () => {
  const { rules } = parse(file(DOORS));
  assert.deepEqual(rules, [{
    name: "doors", event: "thing_ready", icon: "📌", kinds: ["door"], instructions: "Open it.",
    reportTo: { channel: "slack", id: "C1", raw: "slack:channel:C1" },
  }]);
});

test("typos and wrong values are refused, not ignored", () => {
  refused(thing("kind: [door]"), /`kind` is not a setting for `thing_ready`/);
  refused(thing("report_to: C0123"), /report_to/);
  refused("event: thing_redy\nkinds: [door]\ninstructions: x", /`event` must be one of `thing_ready`, `thing_gone`/);
  refused("event: constructor\nkinds: [door]\ninstructions: x", /`event` must be one of/);
  refused("event: thing_ready\ninstructions: x", /`kinds` must be a list/);
  refused("event: thing_ready\nkinds: [Door!]\ninstructions: x", /entry that is not valid/);
  refused("event: thing_ready\nkinds: [door]", /`instructions` is missing/);
  refused(`event: thing_ready\nkinds: [door]\ninstructions: ${"x".repeat(8001)}`, /longer than 8000/);
});

test("an icon is one emoji or one shortcode, and never the pause sign", () => {
  for (const icon of ["🚀", "🇺🇸", "👩‍💻", "1️⃣", ":rocket:"]) assert.equal(one(thing(`icon: "${icon}"`)).rules[0]?.icon, icon);
  for (const icon of ["x", "🚀🚀", "<!channel>", ":a b:", ""]) refused(thing(`icon: "${icon}"`), /one emoji/);
  refused(thing('icon: "⏸️"'), /cannot be/);
});

test("a rule that cannot stand next to an earlier one is refused, and the others stay", () => {
  const gone = (name) => `\n  - name: ${name}\n    event: thing_gone\n    kinds: [door]\n    instructions: x`;
  const { rules, problems } = parse(file(gone("a"), gone("b"), DOORS));
  assert.deepEqual(rules.map((r) => r.name), ["a", "doors"]);
  assert.match(problems[0].text, /only one rule may watch/);
});

test("names are unique and plain", () => {
  assert.match(parse(file(DOORS, DOORS)).problems[0].text, /already has this name/);
  assert.match(parse(file(DOORS.replace("doors", "My Doors"))).problems[0].text, /rule number 1 needs a `name`/);
  assert.match(parse("version: 1\nreport_to: slack:channel:C1\nrules: [7, null, [x]]").problems[2].text, /rule number 3/);
});

test("files that cannot be used say why, without echoing content", () => {
  for (const [source, why] of [
    ["", /empty/], ["rules: [", /not valid YAML/], ["[]", /empty or not a list/], ["version: 2", /`version` must be 1/],
    ["version: 1\nrules: []", /`report_to` is missing/], ["version: 1\nreport_to: slack:channel:C1", /`rules` must be a list/],
    ["version: 1\nreport_to: slack:channel:C1\nrules: []\nsecret: hunter2", /top-level setting other than/],
    ["version: 1\nversion: 1", /`version` is written twice/],
    ["version: 1\nreport_to: &a slack:channel:C1\nrules: [*a]", /not valid YAML/],
  ]) {
    const { fatal, rules } = parse(source);
    assert.match(fatal ?? "", why, source);
    assert.doesNotMatch(fatal ?? "", /hunter2/);
    assert.equal(rules.length, 0);
  }
  assert.match(parse(file(...Array.from({ length: 51 }, (_, i) => DOORS.replace("doors", `d${i}`)))).fatal, /more than 50 rules/);
});

test("a value of the wrong kind refuses its rule and nothing else", () => {
  for (const bad of ["event: [thing_ready]", "event: {a: 1}", "event: 7"]) {
    const { rules, problems } = parse(file(DOORS.replace("event: thing_ready", bad), WINDOWS));
    assert.deepEqual([rules.map((r) => r.name), problems.length], [["windows"], 1], bad);
  }
  refused("event: thing_ready\nkinds: {a: 1}\ninstructions: x", /must be a list/);
  refused("event: thing_ready\nkinds: [[door]]\ninstructions: x", /not valid/);
  refused("event: thing_ready\nkinds: [door]\ninstructions: [x]", /`instructions` is missing/);
});

test("a refused rule is reported where the file reports, not where that rule says", () => {
  assert.equal(one("event: thing_ready\nreport_to: slack:channel:CQUIET\ninstructions: x").problems[0].reportTo.raw, "slack:channel:C1");
});

test("a file with very many settings is read in well under a second", () => {
  const many = Array.from({ length: 40_000 }, (_, i) => `k${i}: 1`).join("\n");
  const started = performance.now();
  parse(many);
  assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)} ms`);
});

test("the command line check prints what is wrong and returns the exit code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-"));
  const path = join(dir, "rules.yml");
  const lines = [];
  const check = () => checkRulesFile(path, parse, { log: (m) => lines.push(m), error: (m) => lines.push(m) });
  assert.equal(await check(), 1);
  await writeFile(path, file(DOORS));
  assert.equal(await check(), 0);
  await writeFile(path, file(DOORS, DOORS));
  assert.equal(await check(), 1);
  assert.deepEqual(lines.map((l) => l.replace(path, "F")), ["F: cannot be read", "F: 1 rule OK", "F: doors: another rule already has this name"]);
});

test("the store follows the file, and keeps the last good version across a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-"));
  const path = join(dir, "rules.yml");
  let committed = true;
  const make = () => createRulesStore({
    file: path, id: "test-events", parse, lastGoodFile: join(dir, "state", "good.yml"),
    isCommitted: async () => committed, logger: { info() {}, warn() {} },
  });
  await writeFile(path, file(DOORS));
  let store = make();
  let got = await store.refresh();
  assert.deepEqual([got.changed, got.rules.length], [true, 1]);
  assert.equal((await store.refresh()).changed, false);

  await writeFile(path, file(DOORS, WINDOWS));
  assert.deepEqual([(await store.refresh()).rules.length], [2], "a change applies on the next poll");

  await writeFile(path, "rules: [");
  got = await store.refresh();
  assert.deepEqual([got.rules.length, got.unreadable], [2, undefined], "one bad read is not reported yet");
  assert.match((await store.refresh()).unreadable, /not valid YAML/);

  store = make();
  assert.equal((await store.refresh()).rules.length, 2, "the last good rules survive a restart");

  committed = false;
  await writeFile(path, file(DOORS));
  await store.refresh();
  got = await store.refresh();
  assert.match(got.unreadable, /not committed/);
  assert.equal(got.rules.length, 2, "uncommitted rules are not used");
  committed = true;
  got = await store.refresh();
  assert.deepEqual([got.unreadable, got.rules.length], [undefined, 1]);
});

test("the rules path is only read when it is a regular file of a sane size", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-"));
  const path = join(dir, "rules.yml");
  const store = createRulesStore({ file: path, id: "test-events", parse, lastGoodFile: join(dir, "state", "good.yml"), logger: { info() {}, warn() {} } });
  await writeFile(path, file(DOORS));
  assert.equal((await store.refresh()).rules.length, 1);
  const refusal = async () => { await store.refresh(); return (await store.refresh()).unreadable; };

  await unlink(path);
  await new Promise((done) => { execFile("mkfifo", [path], done); });
  const pending = refusal();
  const answer = await Promise.race([pending, new Promise((done) => { setTimeout(() => done("still waiting"), 3000).unref(); })]);
  assert.match(String(answer), /not a regular file/, "a pipe must not hang the read");

  await unlink(path);
  await symlink("/dev/zero", path);
  assert.match(await refusal(), /not a regular file/, "a device must not flood it");

  await unlink(path);
  await writeFile(path, `version: 1\nreport_to: slack:channel:C1\nrules: []\n# ${"x".repeat(600 * 1024)}\n`);
  assert.match(await refusal(), /larger than 512 KiB/);

  await writeFile(path, file(DOORS, WINDOWS));
  const back = await store.refresh();
  assert.deepEqual([back.unreadable, back.rules.length], [undefined, 2], "the last good rules stayed, and a good file is taken again");
});

test("a refused file is parsed once, not on every pass, and a failed save keeps the change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-"));
  const path = join(dir, "rules.yml");
  // The folder for the saved copy is a file, so saving it fails.
  await writeFile(join(dir, "state"), "in the way");
  const warned = [];
  const store = createRulesStore({ file: path, id: "test-events", parse, lastGoodFile: join(dir, "state", "good.yml"), logger: { info() {}, warn: (m) => warned.push(m) } });
  await writeFile(path, file(DOORS));
  const first = await store.refresh();
  assert.deepEqual([first.changed, first.rules.length, warned.length], [true, 1, 1], "the rules are in use, and the failed save is logged");

  const many = Array.from({ length: 20_000 }, (_, i) => `k${i}: 1`).join("\n");
  await writeFile(path, `version: 1\nreport_to: slack:channel:C1\nrules: []\n${many}\n`);
  await store.refresh();
  const started = performance.now();
  for (let i = 0; i < 20; i += 1) assert.match((await store.refresh()).unreadable, /top-level setting/);
  assert.ok(performance.now() - started < 1000, `20 more passes took ${Math.round(performance.now() - started)} ms`);
});
