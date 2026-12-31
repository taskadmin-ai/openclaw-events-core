# Changelog

## 0.2.1

- A notice about work that `confirm` set aside is no longer posted again after every restart of the Gateway or reload of the plugin. Version 0.2.0 forgot these notices whenever the rules changed, and the first pass of a process counts as a change. They are now forgotten with their rule, or 30 days after the problem was last there.
- The part of the system that a piece of work is in is saved with it. A retry in a new process whose first poll fails had none, so its notice went out under another name and was posted a second time, and its adapter was asked about a part without a name.

## 0.2.0

The part of a plugin that knows one system is now called an adapter, and it can do more. Everything new is optional.

- An adapter can ask one question for several rules, each at its own pace. It can say that work is done when the system says so, put something up while a run works, take a notice to a second place, group and order work, and take over a state from before. That file is kept next to the new one.
- A limit on rounds can depend on the event.
- Fixed: clearing the problems of one question could clear those of another one whose ID begins the same way, and they were then posted again.

**To change in a plugin:** `createSource` is now `createAdapter`, the `source` of `createEngine` is now `adapter`, and the type `Source` is now `Adapter`. The state file of 0.1 is read as it is.

## 0.1.1

- A run that ends well just before a restart of the Gateway is no longer started a second time. A planned restart waits for running work and follows within a second of its end, before the plugin has looked again. Afterwards OpenClaw answers for such a run as for one that still works, so it was taken for one that the restart cut off. The plugin now asks the run's session how it ended. That also covers a process that was killed.
- A run that waits for its own subagents is still tried again after a restart, whatever its session says.
- For plugins: `createEndCheck` is new, and `createRunCheck` answers `"yielded"` for a run that goes on under another ID. `createEventsService` wires both, so a plugin that uses it has nothing to change. The test host has `h.sessions` and `h.sessionDown` for what a session says after `h.restart()`.

## 0.1.0

First version: rules files, chat threads, limits, run tracking, notices, the service wiring and a test host.
