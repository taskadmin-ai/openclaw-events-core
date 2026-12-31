# Changelog

## 0.2.0

The part of a plugin that knows one system is now called an adapter, and it can do more. Everything new is optional.

- An adapter can ask one question for several rules, each at its own pace. It can say that work is done when the system says so, put something up while a run works, take a notice to a second place, group and order work, and take over a state from before.
- A limit on rounds can depend on the event.
- Fixed: clearing the problems of one question could clear those of another one whose ID begins the same way, and they were then posted again.

**To change in a plugin:** `createSource` is now `createAdapter`, the `source` of `createEngine` is now `adapter`, and the type `Source` is now `Adapter`. The state file of 0.1 is read as it is.

## 0.1.0

First version: rules files, chat threads, limits, run tracking, notices, the service wiring and a test host.
