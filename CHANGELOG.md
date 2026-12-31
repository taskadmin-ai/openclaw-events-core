# Changelog

## 0.1.1

- A run that ends well just before a restart of the Gateway is no longer started a second time. A planned restart waits for running work and follows within a second of its end, before the plugin has looked again. Afterwards OpenClaw answers for such a run as for one that still works, so it was taken for one that the restart cut off. The plugin now asks the run's session how it ended. That also covers a process that was killed.
- A run that waits for its own subagents is still tried again after a restart, whatever its session says.
- For plugins: `createEndCheck` is new, and `createRunCheck` answers `"yielded"` for a run that goes on under another ID. `createEventsService` wires both, so a plugin that uses it has nothing to change. The test host has `h.sessions` and `h.sessionDown` for what a session says after `h.restart()`.

## 0.1.0

First version: rules files, chat threads, limits, run tracking, notices, the service wiring and a test host.
