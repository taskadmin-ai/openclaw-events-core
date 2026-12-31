// The wiring to OpenClaw that every event plugin needs. It makes no decisions. The functions
// of the OpenClaw SDK are passed in by the plugin, so this package never imports OpenClaw and
// cannot end up with a copy of its own.

import { join } from "node:path";
import { createEngine } from "./engine.js";
import { errorText } from "./messages.js";
import { createRulesStore } from "./rules.js";
import { createCommittedCheck, createPoller, createRunCheck, createSender, createStateStore, threadSessionKey } from "./runtime.js";
import { resolveModel } from "./settings.js";

const TICK_MS = 5000;

/**
 * The service a plugin registers with `api.registerService`. It polls until it is stopped.
 *
 * `resolve` reads the host config. Its `problems` keep the plugin from starting, and what the
 * plugin needs and did not get belongs there too. `createSource` gets the signal that is
 * aborted when the plugin is stopped: a read that is under way has to end then.
 *
 * @template {object} F
 * @template {import("./settings.js").CommonSettings & { maxRounds: number }} S
 * @param {{
 *   id: string, api: any,
 *   sdk: { sendDurableMessageBatch: (params: any) => Promise<any>, runPluginCommandWithTimeout: (params: any) => Promise<any> },
 *   resolve: (raw: any, env: Record<string, string | undefined>) => S,
 *   parse: (source: string, settings: S) => import("./rules.js").ParsedRules<F>,
 *   createSource: (options: { settings: S, signal: AbortSignal, logger: import("./engine.js").Logger }) => import("./engine.js").Source<F>,
 * }} plugin
 */
export function createEventsService({ id, api, sdk, resolve, parse, createSource }) {
  /** @type {ReturnType<typeof createPoller> | undefined} */ let poller;
  /** The engine's last look at its runs, for `stop()`. @type {(() => Promise<void>) | undefined} */ let lastLook;
  return {
    id: `${id}-poller`, // unique over all plugins, not only in this one
    reload: { configPrefixes: [`plugins.entries.${id}`] },

    /** @param {any} ctx */
    async start(ctx) {
      const raw = ctx.config?.plugins?.entries?.[id]?.config ?? api.pluginConfig ?? {};
      const settings = resolve(raw, process.env);
      const model = resolveModel(settings.model, ctx.config, settings.agentId);
      const problems = [
        ...settings.problems,
        ...(settings.problems.length === 0 && !settings.rulesFile?.startsWith("/") ? ["rulesFile must be the absolute path of the rules file"] : []),
        ...(model.error ? [`model ${model.error}`] : []),
      ];
      if (problems.length > 0) {
        const err = new Error(`${id}: ${problems.join("; ")}. Not polling.`);
        ctx.logger.error(err.message);
        ctx.serviceHealth?.reportFailure(err);
        return;
      }

      const dir = join(ctx.stateDir, id);
      /** @type {{ tick(): Promise<void>, lastLook(): Promise<void> } | undefined} */ let engine;
      const loop = createPoller({
        everyMs: TICK_MS,
        pass: async () => { await engine?.tick(); },
        onError: (err) => {
          ctx.logger.error(`${id}: ${errorText(err)}`);
          ctx.serviceHealth?.reportFailure(err instanceof Error ? err : new Error(String(err)));
        },
      });
      const isCommitted = createCommittedCheck(async (argv, env) => {
        // The whole environment, so that Git is still found, with the check's own variables on top.
        const res = await sdk.runPluginCommandWithTimeout({ argv, timeoutMs: 15_000, env: { ...process.env, ...env } });
        return { code: res.code, stdout: res.stdout };
      });
      engine = createEngine({
        id, settings, logger: ctx.logger, stopping: () => loop.signal.aborted,
        hostStartedAt: Math.floor(performance.timeOrigin), // the plugin runs in the Gateway's own process
        source: createSource({ settings, signal: loop.signal, logger: ctx.logger }),
        rulesStore: createRulesStore({
          id, file: /** @type {string} */ (settings.rulesFile), parse: (source) => parse(source, settings),
          lastGoodFile: join(dir, "rules.last-good.yml"), logger: ctx.logger,
          ...(settings.requireCommittedRules ? { isCommitted } : {}),
        }),
        store: createStateStore(join(dir, "state.json")),
        send: createSender({ sendBatch: sdk.sendDurableMessageBatch, agentId: settings.agentId, config: () => api.runtime.config.current() }),
        sessionKeyFor: (reportTo, messageId) => threadSessionKey(settings.agentId, reportTo, messageId),
        startRun: async ({ sessionKey, message, idempotencyKey }) => {
          const { runId } = await api.runtime.subagent.run({
            sessionKey, message, idempotencyKey, deliver: false,
            ...(model.ref ? { provider: model.ref.provider, model: model.ref.model } : {}),
          });
          return { runId };
        },
        checkRun: createRunCheck(api.runtime.subagent, (sessionKey) =>
          api.runtime.agent.session.getSessionEntryAsync({ agentId: settings.agentId, sessionKey })),
        health: {
          failure: (err) => ctx.serviceHealth?.reportFailure(err),
          ok: () => ctx.serviceHealth?.clearFailure(),
        },
      });

      const running = engine;
      lastLook = () => running.lastLook().catch((err) => ctx.logger.warn(`${id}: could not take a last look at the runs: ${errorText(err)}`));
      poller = loop;
      loop.start();
      ctx.logger.info(`${id}: running for agent "${settings.agentId}" with rules from ${settings.rulesFile}` +
        (model.ref ? `, on model ${model.ref.provider}/${model.ref.model}` : ""));
    },

    async stop() {
      const stopped = poller;
      const look = lastLook;
      poller = undefined;
      lastLook = undefined;
      await stopped?.stop();
      // After the last pass, so that the two never write at the same time. And from here, not
      // from a pass: the Gateway still answers what a service asks while it is being stopped.
      await look?.();
    },
  };
}
