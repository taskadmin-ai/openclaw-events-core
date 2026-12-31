import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { commonSettings, createEventsService, settingsReader } from "../index.js";
import { DOORS, file, parse } from "./helpers.js";

/** A pretend Gateway, as far as the service uses it. */
async function gateway(config = {}, source = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ec-service-"));
  const rulesFile = join(dir, "rules.yml");
  await writeFile(rulesFile, file(DOORS));
  const seen = { sent: [], runs: [], failures: [], logs: [], git: 0, signal: undefined, asked: [], messages: [] };
  const api = {
    runtime: {
      config: { current: () => ({}) },
      subagent: {
        run: async (r) => { seen.runs.push(r); return { runId: "r1" }; }, waitForRun: async () => ({ status: "pending" }),
        getSessionMessages: async (q) => { seen.asked.push(q); return { messages: seen.messages }; },
      },
      agent: { session: { getSessionEntryAsync: async () => undefined } },
    },
  };
  const service = createEventsService({
    id: "test-events", api,
    sdk: {
      sendDurableMessageBatch: async (m) => { seen.sent.push(m); return { status: "sent", receipt: { primaryPlatformMessageId: "m1" } }; },
      runPluginCommandWithTimeout: async () => { seen.git += 1; return { code: 1, stdout: "" }; },
    },
    resolve: (raw, env) => ({ ...commonSettings(settingsReader(raw, env), raw), maxRounds: 5 }),
    parse,
    createAdapter: ({ signal }) => {
      seen.signal = signal;
      return {
        system: "Tracker", watchId: (rule) => rule.name, confirm: async (c) => c, isUrl: () => true, isLabel: () => true,
        poll: async (rule) => ({ candidates: [{ key: "a", event: rule.event, rule, revision: "1", url: "https://tracker.example/a", label: "A", at: 0 }] }),
        openingMessage: () => "hello", followUpMessage: () => "again", facts: () => ["It is ready."], ...source,
      };
    },
  });
  const log = (m) => seen.logs.push(m);
  const ctx = {
    stateDir: join(dir, "state"), logger: { info: log, warn: log, error: log },
    config: { plugins: { entries: { "test-events": { config: { rulesFile, requireCommittedRules: false, ...config } } } }, agents: { defaults: { models: { "p/m": { alias: "fast" } } } } },
    serviceHealth: { reportFailure: (e) => seen.failures.push(e.message), clearFailure: () => seen.failures.push("ok") },
  };
  return { service, ctx, seen, dir };
}

test("the service starts a run through the Gateway, saves its state and stops", async () => {
  const { service, ctx, seen, dir } = await gateway({ model: "fast" });
  await service.start(ctx);
  for (let i = 0; i < 50 && seen.failures.length === 0; i += 1) await delay(20);
  await service.stop();
  assert.equal(service.id, "test-events-poller");
  assert.deepEqual([seen.sent[0].to, seen.sent[0].payloads], ["channel:C1", [{ text: "hello" }]]);
  const [run] = seen.runs;
  assert.deepEqual([run.provider, run.model, run.deliver, run.sessionKey], ["p", "m", false, "agent:main:slack:channel:c1:thread:m1"]);
  assert.match(run.message, /It is ready\./);
  assert.equal(JSON.parse(await readFile(join(dir, "state", "test-events", "state.json"), "utf8")).items.a.status, "active");
  assert.equal(seen.failures.at(-1), "ok");
  assert.equal(seen.signal.aborted, true);
});

test("the service asks the session about a run from before the start of its process", async () => {
  const { service, ctx, seen, dir } = await gateway();
  // What an earlier process left behind: a run that the Gateway now answers "pending" for.
  const item = {
    key: "a", event: "thing_ready", rule: "doors", watchId: "doors", label: "A", url: "https://tracker.example/a", revision: "1", at: 0,
    status: "active", round: 1, attempt: 1, doneAt: 0, startedAt: 1, runId: "r0", sessionKey: "agent:main:slack:channel:c1:thread:m0",
  };
  await mkdir(join(dir, "state", "test-events"), { recursive: true });
  await writeFile(join(dir, "state", "test-events", "state.json"), JSON.stringify({ version: 1, items: { a: item } }));
  seen.messages = [{ role: "assistant", stopReason: "stop", __openclaw: { runId: "r0" } }];
  await service.start(ctx);
  for (let i = 0; i < 50 && seen.asked.length === 0; i += 1) await delay(20);
  await service.stop();
  assert.deepEqual(seen.asked, [{ sessionKey: item.sessionKey, limit: 50 }]);
  const saved = JSON.parse(await readFile(join(dir, "state", "test-events", "state.json"), "utf8")).items.a;
  assert.deepEqual([saved.status, saved.handled, seen.runs.length], ["done", "1", 0], "it had ended well, so nothing is started again");
});

test("a setting that cannot be used keeps the service from polling, and says which", async () => {
  for (const [config, why] of [[{ rulesFile: "rules.yml" }, /rulesFile must be the absolute path/], [{ maxInFlight: 0 }, /maxInFlight must be/], [{ model: "slow" }, /model "slow" is neither/]]) {
    const { service, ctx, seen } = await gateway(config);
    await service.start(ctx);
    assert.match(seen.failures[0], why);
    assert.equal(seen.signal, undefined, "no source is made");
    await service.stop();
  }
});

test("rules that are not committed are not used, unless the host says so", async () => {
  const { service, ctx, seen } = await gateway({ requireCommittedRules: true });
  await service.start(ctx);
  for (let i = 0; i < 50 && seen.git === 0; i += 1) await delay(20);
  await service.stop();
  assert.equal(seen.runs.length, 0);
});
