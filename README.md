# Jobs Panel

Track long-running commands from Orca agents and local logs. The Jobs sidebar shows what is
running, how far it got, how long it usually takes, and why it failed. It can also notify you
when a job ends.

Using Jobs? [Open an issue](https://github.com/FrantzJupiter/orca-jobs-panel/issues/new) and tell me
what is missing or broken. Reports that it works well are welcome too.

## Install

Jobs requires Orca 1.4.274 or later. In **Settings → Plugins**, search the community catalog
for **Jobs** by **frantzjupiter**. You can also install the tagged release directly from GitHub.
On Linux, use `orca-ide` outside an Orca terminal.

```sh
orca plugin install FrantzJupiter/orca-jobs-panel@v0.10.2
```

Review the requested access when Orca prompts you, then open **Jobs** in the right sidebar.
To track your own commands, optionally put the included `bin/jobrun` on your PATH. It needs
Bash and jq.

```sh
jobrun -- npm test
```

Linux supports automatic discovery of local processes through `/proc`. Watched logs and run
folders provide tracking on macOS and Windows. Use Bash for the optional `jobrun` helper.

## Local data and permissions

Jobs uses a trusted Node worker to read watched log folders, Linux process metadata, and local
Claude and Codex transcripts. It uses `workspace:read` to resolve workspace-relative log paths,
`settings:own` for its configuration, `storage:own` for history and estimates, and
`notifications:show` for job completion. It does not send this data over the network.

Automatic log cleanup is disabled by default. To opt in, enter a trusted workspace-relative
script under **Settings → Plugins → Jobs → Limpar logs antigos**. Jobs runs that script with
`--apply` where it exists in open local workspaces. The script decides which files to delete.
Clearing the panel history is a separate action and only hides completed runs from the panel.

## What it reads

The folders in the `dirs` setting (`ignore` leaves out names such as the app's `desktop.log`).
Jobs watches `~/orca/jobs`, used by `jobrun`, and looks for `twp/local/logs` in open workspaces
that have that folder. Add other folders in the settings. Relative patterns resolve from each
open local workspace, `~/` refers to your home directory, and `*` or `?` matches within one
path segment.

- **A log file** (`.log`, `.output`, `.txt`) is one job. It is running while it is written, and
  passed or failed by its last lines (`CI local: tudo passou`, `0 fail`, `FALHOU`, `exit 1`…).
- **A run folder**, a subfolder with one log per step (`twp/ci-local.sh`'s `ci-local-<stamp>/`),
  is one job whose steps are those logs, in the order they were created. When the folder also
  holds `steps.txt` (the plan, one command per line, written at the start) and `summary.log`
  (`ok   85s  bun run lint` per finished step, then the end line), the panel knows the steps
  still to come and the result of each one, wherever the command's own output went. A console
  log that says `Logs: <run folder>` is read as that run's summary instead of a job of its own.
  The process that writes the folder (`bash twp/ci-local.sh`, also found in `/proc`) is merged
  into the run, which takes its pid, so the run's card is the one that can be stopped.
- **Cancelled is not failed.** A job stopped on purpose ends `cancelado`: an end line that says
  `cancelado`/`cancelled`, exit code 130 or 143 (SIGINT, SIGTERM), or a stop from the panel. Its
  card is neutral, the step it cut short reads `cancelada` and the rest `não rodou`; it does not
  count as a failure nor towards the estimates. `twp/ci-local.sh` writes `CI local: cancelado.`
  from a trap on INT/TERM.

Runs of one command form a family (`ci-local.log`, `ci-local-0712.log`, `ci-local-2026-12-08-1703/`).
The time left is the median of the same steps in up to five earlier runs of the family, or of
their whole duration when the steps are not known. Logs that each run overwrites
(`build-head.log`) keep their durations in the plugin's storage.

## Sessions, processes and `jobrun`

The panel lists jobs by the conversation that started them, with active conversations first.
Running jobs, waits, and lookups stay visible even when their conversation is collapsed. **Show more
jobs** reveals the ones that ended. Running jobs use the accent colour,
passed jobs are green, failed jobs are red, and waiting or stalled jobs are amber. Each state
has a mark beside it. The arrow on a job opens its command, project, exit code, steps and output.

- **Who and what for** come from the agent's own files, read locally and never sent anywhere
  (`src/agents.ts`). The session id is in the command's environment (`CLAUDE_CODE_SESSION_ID`,
  `CODEX_THREAD_ID`), its output path or `~/.claude/sessions/<pid>.json`. Claude's transcript
  (`~/.claude/projects/*/<session>.jsonl`) gives the conversation's title, the description Claude
  wrote for the command, which is the job's title, and its result; a subagent's transcript says
  which one ran it. Codex provides the conversation title and can supply the result and recent
  output from its rollout. A rule in the `names` setting wins over the description. When there
  is no description, the panel names the job by its command.
- **Other agents** are grouped by the structured session ID Orca exposes to local tool
  processes. The panel uses the provider name when Orca provides it. Tracked logs and `jobrun`
  can supply results for any agent. A process with no recorded outcome is shown as ended with
  an unknown exit code.
- **The exit code** in the transcript, or in the `[exited with code N]` that ends the output, beats
  what the output seems to say. A wait or a lookup (`grep`, `ls`, `curl`) that exits 1 is not a
  failure.
- **The kind of work** (tests, build, server, lookup…) is read in `src/command.ts` from the words
  that run, not from quoted code or from a file the command writes.

- **Commands that write no log** (the exe build, `cargo build`) are found in `/proc` by the
  `watch` setting, with the agent taken from the process ancestry and session metadata. Nested
  commands such as `bun run build` inside `tauri build` are grouped into the outer job. The
  scripts it runs are its steps: the innermost ones running at each read, done when they are gone.
  The bar and the time left come from earlier runs of the same command; the first run has no
  total, so the bar stays indeterminate and the card counts the steps done.
- **Any command an agent runs for long** (`agentSeconds`, 20 s by default, `0` turns it off) is a
  job too when it has a discoverable local shell, named by the command it was asked to run
  (read from Claude's `eval '…'` or Codex's `-lc`, without the `cd`, `source`, `VAR=` and
  `timeout`/`nice` in front), with its output read from the file Claude sends a background
  command's output to. Polling loops (`sleep` with `pgrep`, `seq`, `while`) are not jobs. A shell
  that holds a known command (`watch`) or a `jobrun` is not a second card: the known command or
  the log is the job, either way round, and a process listed through another job is never kept
  as ended.
- **`jobrun [-n name] -- command…`** (`bin/jobrun`, linked in `~/.local/bin`) runs a
  command with its output in `~/orca/jobs/<name>-<stamp>.log` and `<log>.meta.json` (session, pid,
  exit code). The exit code ends the job as passed/failed (130/143 as cancelled), and a live pid
  keeps it running. A run folder may hold the same `meta.json`.
- **A command redirected to a file** (`cmd > build.log`) is read from that file, found through
  `/proc/<pid>/fd/1`: its last line while it runs, and how it ended from its last lines.
- **The estimate** weighs steps by their usual duration, gives a p25–p75 range, and says when
  fewer than `WEAK_RUNS` earlier runs back it.

For Claude and Codex process jobs, the result recorded in the agent's local transcript supplies
the exit code and failure reason when available. Codex rollouts are read from `CODEX_HOME` (or
`~/.codex` by default). A recorded exit code from the job's own log takes precedence.

## Search, history and language

Use **All conversations** to see recent jobs across agents, or **This conversation** to pick
a conversation. With only one conversation in history, Jobs selects it automatically.
Both views can search all retained runs by job name, command, project, agent, or failure
reason. Search also looks at the last output line. Results are paginated, and the status tabs
filter the matches before paging. The panel reads full output when you open a job.

The retained history includes runs in watched log folders and recent process jobs that Jobs
observed. The header trash button clears completed jobs from history across all conversations.
Active jobs and log files are preserved. Use **Undo** to restore the last clear.

The panel follows Orca's language. Portuguese and English are available, with English as the
fallback. Status bar messages, notifications, and built-in job names follow the same language.
Log output, agent descriptions and user-defined names are displayed as recorded.

## Counts

A card says how many passed of the total, `7/8 passaram · 1 falhou`: the steps whose result is
known (a run folder's summary, a log's `ok`/`FAIL` lines), else the tests a runner printed. A run
folder shows both, `7/8 passaram · 16173/16173 testes passaram`: its commands, and the tests its
logs counted.

Test totals are summed over the whole log, not read from its tail, because a run prints one block
per batch (`bun test` called by `tools/dev/unit-tests`, `cargo test` per binary). Each read takes
only what was written since the last, and a log written anew starts over. Understood: bun's
` 12 pass` / ` 1 fail`, Playwright's `12 passed`, Vitest's `Tests 1 failed | 12 passed`, TAP's
`# pass 12`, cargo's `test result: ok. 12 passed; 0 failed`. A process's phases are only seen to
end, not to pass, so they count nothing.

How a build or test run ended is read from its last lines: `built in 8s`, `Built application`,
`test result: ok`, `Found 0 errors` pass; `error TS…`, `Found 3 errors`, `test result: FAILED`,
`non-zero status`, `build failed` fail; `Terminado`/`Killed` cancel.

## Outside the panel

- **Status bar:** what runs, with its progress (`CI local 58%`), or `✗ Build falhou` for 30 min
  after a failure; hidden otherwise. The tooltip lists each running job with its time left and
  each recent failure with its reason. Pressing it shows or hides the right sidebar.
- **Notifications:** a job seen running that ends after at least `notifyAfter` seconds (60 by
  default, 0 turns it off) says how it ended: passed, failed with its reason and counts, or
  cancelled. A log that only went quiet is not notified. The worker reads on its own every few
  seconds while something runs, so both work with the panel closed.

## Why it failed

A failed job shows the line that says why: the first failing test (`(fail) …`), else the first
lint or type diagnostic (`file:1:2: error …`, `error TS…`), else a compiler or runtime error, and
only then the line that says a script exited. For a run folder it is read from the failed step's
log. The last line under a card skips links, rules and lone brackets.

## Files

`src/jobs.ts` reads logs into jobs and estimates them, `src/procs.ts` finds the commands running,
`src/agents.ts` reads what the agents wrote of them and `src/origin.ts` puts it on each job, `src/worker.ts` watches the folders and
answers the panel (`jobs.list`, `jobs.tail`; `src/protocol.ts` types both sides),
`src/panel.tsx` draws them and `src/format.ts` writes durations and times.

## Develop

```sh
npm install --no-package-lock
orca plugin types . --json
npm exec -- tsc -p .
orca plugin test . --json     # src/worker.test.ts, in Node
orca plugin check . --json    # renders the panel in each src/panel.check.ts scenario
orca plugin dev load .        # Review the access and copy the approval fingerprint.
orca plugin dev load . --approve <fingerprint>
```

Orca transpiles the files when they load, so there is no build step. Install the dev dependencies for type checking only. A worker reload drops its
in-memory state; what must last goes to storage. New capabilities need a new approval.

See the [publication plan](PUBLISHING.md) for release preparation and catalog submission.

## License

Jobs is released under the [MIT License](LICENSE). See the [provider icon notice](assets/NOTICE.txt)
for attribution and license details for the Claude and OpenAI icons.
