# Events core for OpenClaw plugins

The shared part of event plugins for [OpenClaw](https://github.com/openclaw/openclaw). An event plugin watches one system and starts an agent when something happens there.

**This is a library, not a plugin.** There is nothing here to install in OpenClaw. A plugin brings it along as a normal dependency. Plugins that use it:

- [openclaw-github-events](https://github.com/taskadmin-ai/openclaw-github-events) for GitHub
- [openclaw-jira-events](https://github.com/taskadmin-ai/openclaw-jira-events) for Jira

The [software page](https://www.taskadmin.ai/software) says what the plugins do, for people who would use them.

## What it does

| Part | Holds |
|---|---|
| `src/rules.js` | The rules file: parsing, checking, the last good version, reading only what is committed |
| `src/engine.js` | What starts, when it is finished, retries, limits, and every notice about them |
| `src/runtime.js` | Sending messages, sessions, run status, the state file, the polling loop |
| `src/messages.js` | Shared texts, the agent's task, and making outside text safe to show |
| `src/settings.js` | Reading host settings without silent defaults |
| `src/service.js` | The wiring to the Gateway |
| `testing.js` | A pretend host for a plugin's tests |

## What a plugin adds

A plugin brings two things. The types in `src/rules.js` and `src/engine.js` describe them in full.

**A rules format**: the events it knows, and the settings a rule can have besides `name`, `event`, `instructions`, `icon` and `report_to`.

**An adapter**: everything that is special about the system. The engine decides when a run starts and when it is tried again, keeps the limits and threads, and saves all of it. It asks the adapter for the rest and never learns which system it is.

Every adapter answers these:

| Part | Answers |
|---|---|
| `watchId(rule)`, `poll(rule, context)` | What does this rule look for, and what waits for it now? |
| `confirm(candidate, context)` | Is this still true, just before a run starts? |
| `openingMessage`, `followUpMessage` | What is posted in the channel? |
| `facts(candidate, run)` | What is the agent told? Links, IDs and numbers only |
| `isUrl(url)`, `isLabel(label)` | Is this one of the system's own links or labels? |

That is all for a system where work ends with its run. The other parts are optional, and leaving one out keeps the usual behavior:

| Part | For |
|---|---|
| `feeds(rules)`, `covers(rule, item)` | Several rules that share one question, a rule that asks several, or a question with its own pace. In place of `watchId` and `poll` |
| `standing(item, usual)` | Correcting what the engine makes of `open` work, which ends when it is no longer listed and not when its run ends |
| `stillWanted(item)` | A retry that may have nothing left to do |
| `rank(candidate, item)`, `lane(event)` | An order of its own, and events that share one slot |
| `newThread(candidate, thread)` | A new opening message for work that has a thread |
| `started(item)`, `ended(item, mark)` | Something to put up while the work goes on, and to take down after it |
| `settled(item, data)` | Remembering what was done, in the adapter's own terms |
| `lastRoundOver(item)` | Saying that the limit is reached right away, and not only when the work comes back |
| `words(item, stop)` | Better words for a limit or a failure |
| `note(item, stop)`, `deliver(note, notice)`, `isNote(note)` | The same notice in a second place, such as a comment where the work is |
| `place`, `untrusted` | How the task speaks about the system |
| `isData(item)`, `upgrade(state)` | Checking what was saved, and taking over a state from before the plugin used this package |

A limit on rounds can be one number, or a function of the event.

```js
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createEventsService } from "openclaw-events-core";

export default definePluginEntry({
  id: "acme-events",
  name: "Acme Events",
  description: "Starts agent runs from Acme.",
  register(api) {
    if (api.registrationMode !== "full") return;
    api.registerService(createEventsService({ id: "acme-events", api, sdk, resolve, parse, createAdapter }));
  },
});
```

`sdk` holds two functions of the OpenClaw plugin SDK. The plugin passes them in, so this package never imports OpenClaw.

Until version 1.0 this interface can change with the middle number of the version. A plugin names one exact version, so it moves when it is ready.

## Development

Use the Node version in `.nvmrc`.

    npm ci
    npm test
    npm run typecheck

## License

[MIT](LICENSE)
