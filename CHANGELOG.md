# Changelog

## 0.1.1

- A run that ends well just before a restart of the Gateway is no longer started a second time. A restart waits for running work and follows within a moment of its end, before the plugin has looked again. Afterwards OpenClaw answers for such a run as for one that still works, so it was taken for one that the restart cut off. The plugin now takes a last look at its runs when it stops, and saves which ones ended well. When the process is killed without a stop, this can still happen.

## 0.1.0

First version: rules files, chat threads, limits, run tracking, notices, the service wiring and a test host.
