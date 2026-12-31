# Working on this repository

The shared part of the OpenClaw event plugins. Read `README.md` for what it does and `SECURITY.md` for what it protects.

## Write for a stranger

Code, comments, tests, docs, branch names, commit messages, issues and pull requests: write all of it as public text. What belongs here is the package, its tests and docs, the technical reason for a change, public facts with a link where it helps, and made-up examples (`acme`, `octocat`, `C0123456789`). Anything else does not. When in doubt, leave it out and ask a maintainer. Read the whole outgoing diff and the commit messages before every push. If something slipped through, stop and tell a maintainer, because a later commit does not remove it.

## Rules that must not break

1. This package names no system it watches and does not import OpenClaw. What is special to one system belongs in its plugin.
2. The agent's task holds the rule's instructions and the adapter's facts. Never a title or other free text from outside.
3. Outside text goes through `plain()`, `label()`, `code()` or `marked()` before it is posted.
4. When a limit or a failure stops or skips work, it is announced, once. Silence is a bug.
5. A failed poll changes nothing. It must never look like "nothing is waiting".
6. The opening message is saved as soon as it is sent, and before the run starts. So a restart does not repeat the run. It can repeat the message only when it falls between the two.
7. A setting that cannot be used is an error, never a silent default.

## Things learned the hard way

- Work that ended well is done, whatever has become of its rule meanwhile. Look at the outcome before the rule.
- Rules that are new to the process are not rules that have changed. Forget what was saved only after a change.
- The other way round as well: on the first pass of a process the rules count as changed. What is forgotten "when the rules change" is forgotten on every restart, and a notice that is forgotten is said again. Forget a notice with the thing it is about: its rule, its feed, or the time since it was last so.
- A retry is not made from a list. Whatever a retry needs has to be saved with its work: `open`, `scope`, `data`. A feed may have no list yet, in a new process whose first poll fails.
- The ID of one feed can begin with that of another. Compare IDs as a whole, not by how they begin.
- A plugin on hosts everywhere has saved work. Before a change to the engine or the state file, let the old version save a state in many situations, let the new one take it over, and compare what both do next.
- The Gateway gives a service five seconds to stop. A pass can take longer, so it has to give up when it is asked to. Check `stopping()` in every new loop. Reads end at the signal, writes finish.
- After a restart OpenClaw does not take up a run that a plugin started, and answers for it as for one that still works. Compare the start of the run with the start of the process. A reload of the plugin is no restart: the run goes on.
- OpenClaw answers the same for a run that had ended well just before the restart. That is the usual case, not a rare one: a planned restart waits for running work and follows within a second of its end, and a pass comes every five seconds. By the time a service is asked to stop, the Gateway takes no more questions about runs, so a last look in `stop()` gets no answer. After the restart the run's session still knows: its last assistant message carries the ID of the run and the reason it stopped (`createEndCheck`). `__openclaw.runId` is not a documented field. Without it the answer is "not known to have ended well", and the run is tried again.
- A run that goes on under another ID, to wait for its own subagents, is remembered as `yielded`. After a restart it counts as cut off, because its session shows how the first part ended and not the whole. A restart in that state has not been tried on a real Gateway.
- Without a service manager OpenClaw restarts inside the same process, and `performance.timeOrigin` does not move. A run that such a restart cuts off is not recognized. A Gateway under systemd gets a new process and is not affected.
- What is saved is read again later and turned into links, chat targets and the agent's task. `assertState()` checks it on load. Add a check there for every new field that ends up in one of those.
- A rule can be named like something every object has, such as `constructor`. Use `Object.hasOwn` before reading a count by name.
- Never run `git status`, `git ls-files`, `git diff` or `git add` in a checkout that someone less trusted can write. Git runs programs that the checkout's own config names. Look objects up with `git rev-parse`, with `GIT_ALLOW_PROTOCOL` set to nothing and `GIT_NO_LAZY_FETCH=1`.
- A path is not a file until the open file says so. Open without waiting, check the handle, then read.
- The YAML parser's check for repeated keys is quadratic. Keep `uniqueKeys` off and use `repeatedKey()`.
- Slack decodes HTML entities on the way, so `&lt;!channel&gt;` in a title becomes a channel ping. `plain()` breaks every `&`. Slack also links a bare domain.
- A Discord thread made from a message has that message's ID. It does not exist until someone creates it, and Discord refuses a message to it until then. A Slack thread is named by its first message.
- The work runs in the session of its chat thread, so a person who replies there reaches the session that did it. Keep `threadSessionKey` in step with how OpenClaw names those sessions.

## Changing something

- Work on a branch and open a pull request.
- Add a test for every behavior you change. For a safeguard, also remove it once and see the test fail.
- Plain JavaScript with JSDoc types and no build step. One runtime dependency, `yaml`. Do not add another without a strong reason.
- Add an option when a plugin needs it, not before. A new part of the adapter is optional and named after what it is for, not after the system that needs it first. Without it, nothing changes.
- A change to the interface raises the middle version number while the version starts with 0. The plugins name one exact version, so each of them moves when it is ready.

## Releasing

1. In a pull request, set the version with `npm version <x.y.z> --no-git-tag-version` and add its section to `CHANGELOG.md`.
2. After the merge, a maintainer tags that commit on `main`: `git tag -s v<x.y.z> -m v<x.y.z>`, then `git push origin v<x.y.z>`.
3. The release workflow runs the tests and publishes a GitHub Release with the package. The plugins depend on that file, and their lock files hold its checksum.

Never move or reuse a tag. A bad release is fixed by a new one.
