# Security

## Reporting a problem

Please do not open a public issue. Use **Report a vulnerability** on this repository's Security tab.

## What this package protects against

An agent that starts by itself reads text written by others. The package decides when a run starts, and builds what the agent is told.

| Risk | What stops it |
|---|---|
| Outside text steers the agent's task | The task holds the rule's instructions and the adapter's `facts`. A title is shown in chat, and is neither saved nor put in the task |
| A title pings a whole channel or plants a link | Outside text is reduced to one plain line before it is posted |
| A half-finished edit of the rules takes effect | The file is used only when its content is what the last commit holds |
| The rules checkout makes the Gateway run a program | Git is only asked to look one object up |
| A rules file stops or slows the plugin | Only a regular file of up to 512 KiB is read, a wrong value refuses its rule and no other, and a refused file is parsed once |
| A damaged state file redirects messages or links | Its content is checked on load, and the plugin stops when it is not what the plugin writes |
| Endless loops or cost | Limits on rounds, tries, runs per rule and day, and runs at once |
| Silence after a failure | Every limit and failure is announced |

## What it does not protect against

- **The agent's own access.** Instructions are not a permission system.
- **Text the agent reads while it works.** The agent is told to treat it as untrusted, which helps but is not a guarantee.
- **An adapter that breaks its contract.** `facts`, `label` and `url` must hold nothing but links, IDs and numbers that matched a strict pattern. The package cannot check that for the adapter.
- **People who can change the rules or the host config.** Both are trusted.
