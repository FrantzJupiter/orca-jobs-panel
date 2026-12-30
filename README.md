# Longrun: Agent Jobs & Usage

A sidebar for [Orca](https://github.com/stablyai/orca) that tracks the background jobs and long commands
your agents run: what is running, how far it got, how long it usually takes, and why it failed. Above
them, how much is left of each agent's usage limits.

[![Release](https://img.shields.io/github/v/release/FrantzJupiter/orca-jobs-panel)](https://github.com/FrantzJupiter/orca-jobs-panel/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/screenshots/panel.png" width="420" alt="The panel with agent usage bars and two running jobs, using fictional data">

## Features

- **Finds jobs on its own.** Commands from Claude, Codex and other agents, processes on Linux, and
  log files, even when they were started outside the panel.
- **Grouped by conversation**, so you know who asked for each command and what it is for.
- **Progress and time left**, estimated from earlier runs of the same command.
- **The reason for a failure** on the card: the first failing test, type error or compiler error.
- **Agent usage at a glance**: the 5-hour, weekly or monthly limits of Claude, Codex, Gemini and the other
  plans Orca reads, in one compact line each. Hide it with one press.
- **Search across the whole history**, by name, command, project, agent or failure.
- **A queue for heavy commands**, so several agents do not exhaust the machine's memory together.
- **Each agent's limits**, with how much is left and when they reset.
- **Status bar and notifications** that work with the panel closed.
- **Portuguese and English**, following Orca's language.

## Install

Longrun requires Orca 1.4.274 or later. In **Settings → Plugins**, search the community catalog for
**Longrun** by **frantzjupiter**, or install from GitHub (use `orca-ide` outside an Orca terminal on Linux):

```sh
orca plugin install FrantzJupiter/orca-jobs-panel@v0.13.10
```

Review the requested access, then open **Jobs** in the right sidebar.

## Queue

`jobrun` runs a command with its log in the panel and, when it is heavy, waits until it fits in memory.
The panel lists the queue while something is in it: what runs, what waits and why.
Clone this repository and link its commands (they need Node 18 or later):

```sh
ln -s "$PWD/bin/jobrun" "$PWD/bin/longrun" ~/.local/bin/
jobrun -- npm test     # waits for its turn, then runs
longrun status         # free memory, the queue, and what is left of each plan
```

To send the heavy commands of Claude Code and Codex through it without asking them to:

```sh
longrun hooks install      # `uninstall` takes it out; your other hooks stay
```

Codex asks you to trust the new hook once, in `/hooks`. Claude Code judges the command as it will run, so a
permission rule such as `Bash(npm test)` needs `Bash(jobrun -- npm test)` and `Bash(jobrun --wait * -- npm test)`
beside it. Do not allow `Bash(jobrun:*)`: it allows any command written after `jobrun`. To let agents plan with
it, add to your `AGENTS.md` or `CLAUDE.md`:

> Before heavy or long work, or before starting subagents, run `longrun status` and follow its advice.

Nothing needs to be set up. The first time it opens, the panel lists what Claude and Codex ran in the last
24 hours, and from then on any command an agent runs for 20 seconds or more.

| | Linux | macOS and Windows |
| --- | --- | --- |
| Claude | While it runs, with steps and stop | While it runs |
| Codex | While it runs, with steps and stop | When it ends |
| Gemini, OpenCode, Cursor, Aider and the others Orca runs | While it runs | Through `jobrun` on macOS, or a watched log |

On Linux, Longrun finds commands in `/proc`. Elsewhere it reads them from the local records of Claude and Codex.

## Privacy

Your jobs, logs and transcripts stay on your machine: **Longrun sends them nowhere**. It runs as a
trusted Node worker that reads watched log folders, Linux process metadata, and local Claude and Codex
transcripts.

For the usage section it runs `orca account list` and, when Orca cannot read Antigravity, `agy -p /usage`,
at most every few minutes while the panel shows it. Those tools may contact their providers with the
accounts you already use; Longrun never reads or stores credentials. Hide the section to stop the readings.

| Permission | Used for |
| --- | --- |
| `workspace:read` | Resolving log paths relative to each workspace |
| `settings:own` | Its configuration |
| `storage:own` | History and time estimates |
| `notifications:show` | Telling you when a job ends |

Automatic log cleanup is off by default. To opt in, set a trusted workspace-relative script under
**Settings → Plugins → Longrun**; Longrun runs it with `--apply`, and the script decides what to delete.
Clearing the panel history only hides finished runs.

## How it works

```mermaid
flowchart LR
  L[Log files and run folders] --> W
  P[Linux processes] --> W
  T[Agent transcripts] --> W
  W[Node worker] <--> Panel[Sidebar panel]
  W --> S[Status bar and notifications]
```

| File | Role |
| --- | --- |
| `src/jobs.ts` | Reads logs into jobs and estimates them |
| `src/procs.ts` | Finds the commands that are running |
| `src/agents.ts`, `src/origin.ts` | Read agent transcripts and attach who and why to each job |
| `src/worker.ts` | Watches folders and answers the panel (types in `src/protocol.ts`) |
| `src/usage.ts` | Reads how much of each agent's plan is used |
| `src/panel.tsx` | Draws the sidebar |
| `src/cli/` | `jobrun` and `longrun`: the queue, `status` and the agents' hook |

The full rules are in [How Longrun works](docs/how-it-works.md).

## Develop

The panel has no build step: Orca transpiles the files when it loads them. The command line is bundled into
`bin/longrun`; run `npm run build` after changing `src/cli` or what it imports.

```sh
npm install --no-package-lock
orca plugin types . --json
npm exec -- tsc -p .
npm run check:build           # bin/longrun matches the source
orca plugin test . --json     # unit and panel tests
orca plugin check . --json    # renders the panel in each src/panel.check.ts scenario
orca plugin dev load .        # prints a fingerprint to approve with --approve
```

See the [changelog](CHANGELOG.md) and [how to release](docs/releasing.md).

## Feedback

Using Longrun? [Open an issue](https://github.com/FrantzJupiter/orca-jobs-panel/issues/new) and tell me
what is missing or broken. Reports that it works well are welcome too.

## License

[MIT](LICENSE). The Claude and OpenAI icons are credited in the [icon notice](assets/NOTICE.txt).
