# Jobs Panel

A sidebar for [Orca](https://github.com/stablyai/orca) that tracks the long commands your agents run:
what is running, how far it got, how long it usually takes, and why it failed.

[![Release](https://img.shields.io/github/v/release/FrantzJupiter/orca-jobs-panel)](https://github.com/FrantzJupiter/orca-jobs-panel/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/screenshots/panel.png" width="420" alt="The Jobs panel with two running jobs under one conversation, using fictional data">

## Features

- **Finds jobs on its own.** Commands from Claude, Codex and other agents, processes on Linux, and
  log files, even when they were started outside the panel.
- **Grouped by conversation**, so you know who asked for each command and what it is for.
- **Progress and time left**, estimated from earlier runs of the same command.
- **The reason for a failure** on the card: the first failing test, type error or compiler error.
- **Search across the whole history**, by name, command, project, agent or failure.
- **Status bar and notifications** that work with the panel closed.
- **Portuguese and English**, following Orca's language.

## Install

Jobs requires Orca 1.4.274 or later. In **Settings → Plugins**, search the community catalog for
**Jobs** by **frantzjupiter**, or install from GitHub (use `orca-ide` outside an Orca terminal on Linux):

```sh
orca plugin install FrantzJupiter/orca-jobs-panel@v0.10.5
```

Review the requested access, then open **Jobs** in the right sidebar.

To track your own commands, put the included `bin/jobrun` on your PATH (needs Bash and jq):

```sh
jobrun -- npm test
```

Linux discovers processes through `/proc`. On macOS and Windows, Jobs tracks watched logs and run folders.

## Privacy

Everything stays on your machine: **Jobs sends nothing over the network**. It runs as a trusted Node
worker that reads watched log folders, Linux process metadata, and local Claude and Codex transcripts.

| Permission | Used for |
| --- | --- |
| `workspace:read` | Resolving log paths relative to each workspace |
| `settings:own` | Its configuration |
| `storage:own` | History and time estimates |
| `notifications:show` | Telling you when a job ends |

Automatic log cleanup is off by default. To opt in, set a trusted workspace-relative script under
**Settings → Plugins → Jobs**; Jobs runs it with `--apply`, and the script decides what to delete.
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
| `src/panel.tsx` | Draws the sidebar |

The full rules are in [How Jobs works](docs/how-it-works.md).

## Develop

There is no build step: Orca transpiles the files when it loads them.

```sh
npm install --no-package-lock
orca plugin types . --json
npm exec -- tsc -p .
orca plugin test . --json     # unit and panel tests
orca plugin check . --json    # renders the panel in each src/panel.check.ts scenario
orca plugin dev load .        # prints a fingerprint to approve with --approve
```

See the [changelog](CHANGELOG.md) and [how to release](docs/releasing.md).

## Feedback

Using Jobs? [Open an issue](https://github.com/FrantzJupiter/orca-jobs-panel/issues/new) and tell me
what is missing or broken. Reports that it works well are welcome too.

## License

[MIT](LICENSE). The Claude and OpenAI icons are credited in the [icon notice](assets/NOTICE.txt).
