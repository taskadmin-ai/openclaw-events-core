# Events core for OpenClaw plugins

The shared part of event plugins for [OpenClaw](https://github.com/openclaw/openclaw). An event plugin watches one system and starts an agent when something happens there.

**This is a library, not a plugin.** There is nothing here to install in OpenClaw. A plugin brings it along as a normal dependency. Plugins that use it:

- [openclaw-github-events](https://github.com/taskadmin-ai/openclaw-github-events) for GitHub (moving to this package)
- [openclaw-jira-events](https://github.com/taskadmin-ai/openclaw-jira-events) for Jira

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

**A source**: the part that talks to the system.

| Function | Answers |
|---|---|
| `watchId(rule)` | What does this rule look for? When the answer changes, the rule starts afresh |
| `poll(rule, context)` | What waits for this rule now? |
| `confirm(candidate)` | Is this still true, just before a run starts? |
| `openingMessage`, `followUpMessage` | What is posted in the channel? |
| `facts(candidate, run)` | What is the agent told? Links, IDs and numbers only |
| `isUrl(url)`, `isLabel(label)` | Is this one of the system's own links or labels? |

```js
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createEventsService } from "openclaw-events-core";

export default definePluginEntry({
  id: "acme-events",
  name: "Acme Events",
  description: "Starts agent runs from Acme.",
  register(api) {
    if (api.registrationMode !== "full") return;
    api.registerService(createEventsService({ id: "acme-events", api, sdk, resolve, parse, createSource }));
  },
});
```

Until version 1.0 this interface can change with the middle number of the version. It fits systems where a run ends the work. Work that ends when the system says so, or that writes something back, will need more. A plugin names one exact version, so it moves when it is ready.

`sdk` holds two functions of the OpenClaw plugin SDK. The plugin passes them in, so this package never imports OpenClaw.

## Development

Use the Node version in `.nvmrc`.

    npm ci
    npm test
    npm run typecheck

## License

[MIT](LICENSE)
