# How Longrun works

What the panel reads, how it decides a job's state and where each piece of information comes from.

## Logs and run folders

The folders in the `dirs` setting (`ignore` leaves out names such as an app log that never ends).
Longrun watches `~/orca/jobs`, used by `jobrun`. Add other folders in the settings. Relative patterns resolve from each
open local workspace, `~/` refers to your home directory, and `*` or `?` matches within one
path segment.

- **A log file** (`.log`, `.output`, `.txt`) is one job. It is running while it is written, and
  passed or failed by its last lines (`CI local: tudo passou`, `0 fail`, `FALHOU`, `exit 1`…).
- **A run folder**, a subfolder with one log per step (such as `ci-local-<stamp>/`),
  is one job whose steps are those logs, in the order they were created. When the folder also
  holds `steps.txt` (the plan, one command per line, written at the start) and `summary.log`
  (`ok   85s  bun run lint` per finished step, then the end line), the panel knows the steps
  still to come and the result of each one, wherever the command's own output went. A console
  log that says `Logs: <run folder>` is read as that run's summary instead of a job of its own.
  The process that writes the folder (`bash ci-local.sh`, also found in `/proc`) is merged
  into the run, which takes its pid, so the run's card is the one that can be stopped.
- **Cancelled is not failed.** A job stopped on purpose ends `cancelado`: an end line that says
  `cancelado`/`cancelled`, exit code 130 or 143 (SIGINT, SIGTERM), or a stop from the panel. Its
  card is neutral, the step it cut short reads `cancelada` and the rest `não rodou`; it does not
  count as a failure nor towards the estimates. A script can report it by
  writing `CI local: cancelado.` from a trap on INT/TERM.

Runs of one command form a family (`ci-local.log`, `ci-local-0712.log`, `ci-local-2026-12-08-1703/`).
The time left is the median of the same steps in up to five earlier runs of the family, or of
their whole duration when the steps are not known. Logs that each run overwrites
(`build-head.log`) keep their durations in the plugin's storage, for 30 days after the last run, or 7
when there was only one.

## Sessions, processes and `jobrun`

The panel lists jobs by the conversation that started them, with active conversations first.
Running jobs, waits, and lookups stay visible even when their conversation is collapsed. **Show more
jobs** reveals the ones that ended. Running jobs use the accent colour,
passed jobs are green, failed jobs are red, and waiting or stalled jobs are amber. A job that
exited well but counted failures is red too. The bar on the left of a running job has one slice for
each step it knows, and the one on a conversation has one for each of its jobs, newest first; past
12, the slices show each colour's share. Each state has a mark beside it. The arrow on a job opens
its command, project, exit code, steps and output.

- **Who and what for** come from the agent's own files, read locally and never sent anywhere
  (`src/agents.ts`). The session id is in the command's environment (`CLAUDE_CODE_SESSION_ID`,
  `CODEX_THREAD_ID`), its output path or `~/.claude/sessions/<pid>.json`. Claude's transcript
  (`~/.claude/projects/*/<session>.jsonl`) gives the conversation's title, the description Claude
  wrote for the command, which is the job's title, and its result; a subagent's transcript says
  which one ran it. Codex provides the conversation title and can supply the result and recent
  output from its rollout. A rule in the `names` setting wins over the description. When there
  is no description, the panel names the job by its command.
- **Other agents** (Gemini, OpenCode, Cursor, Aider…) are known by the program they are, and in Orca chats by
  the structured session ID Orca exposes to local tool processes. Tracked logs and `jobrun`
  can supply results for any agent. A process with no recorded outcome is shown as ended with
  an unknown exit code.
- **What nothing saw running** comes from the same records (`src/recorded.ts`): commands of at least
  `agentSeconds` in the last 24 hours, from the newest conversations. On Linux they are read once, the first time
  the plugin runs, so the list does not start empty. Without `/proc` they are read all the time: a Claude command
  with no end yet is running while its session is open, and Codex writes a command down only when it ends.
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
  total, so a grey fill goes across the bar until it ends (the bar stays empty with animations off, and for a server,
  which is not expected to end).
- **Any command an agent runs for long** (`agentSeconds`, 20 s by default, `0` turns it off) is a
  job too when it has a discoverable local shell, named by the command it was asked to run
  (read from Claude's `eval '…'`, in the shell's line or in the variable that hands it over, or
  from Codex's `-lc`, without the `cd`, `source`, `VAR=` and `timeout`/`nice` in front), with its
  output read from the file Claude sends a background command's output to. Polling loops (`sleep`
  with `pgrep`, `seq`, `while`) are not jobs, unless the line goes on to a queued command or to a
  test, build or check: then that is the job. A shell
  that holds a known command (`watch`) or a `jobrun` is not a second card: the known command or
  the log is the job, either way round, and a process listed through another job is never kept
  as ended.
- **`jobrun [-n name] -- command…`** (`bin/jobrun`, linked in `~/.local/bin`) runs a
  command with its output in `~/orca/jobs/<name>-<stamp>.log` and `<log>.meta.json` (session, the
  line the agent asked for, pid, exit code, end). The exit code ends the job as passed/failed (130/143 as cancelled), and a live pid
  keeps it running. A run folder may hold the same `meta.json`.
- **A command redirected to a file** (`cmd > build.log`) is read from that file, found through
  `/proc/<pid>/fd/1`: its last line while it runs, and how it ended from its last lines.
- **The estimate** weighs steps by their usual duration, gives a p25–p75 range, and says when
  fewer than `WEAK_RUNS` earlier runs back it.

For Claude and Codex process jobs, the result recorded in the agent's local transcript supplies
the exit code and failure reason when available. Codex rollouts are read from `CODEX_HOME` (or
`~/.codex` by default). A recorded exit code from the job's own log takes precedence.

## The queue

`jobrun` (`longrun run`) decides by what the command used before (`src/cli/peaks.ts`):

- It samples the memory held by the command and everything it started, and keeps the peak and duration of
  the last five measured runs, by repository and command, in `~/.local/state/longrun/peaks.json`. A linked worktree
  counts as its repository. A run that failed can raise the peak, never lower it.
- A command whose peak stays under 700 MB never waits. A test, build or check nobody measured yet is
  queued and runs alone once, to be measured. Any other unknown command runs at once and is measured too,
  and so does Biome, a check that takes a few MB.
- Admission accounts for available RAM, the desktop reserve, the running jobs' remaining reservations
  and host CPU load. The normal concurrency ceiling is one job per four logical cores.
- Waiting commands can be reordered. A command blocked by external memory pressure or unavailable GPU
  resources can let other eligible entries through.
- Each command writes a ticket in the local runtime directory. Tickets work with Orca closed, and a
  process that exits frees its place. Windows and macOS get system RAM readings from the OS.
- CUDA-aware Python scripts can opt in to GPU scheduling. A detected GPU and a working Python CUDA
  runtime are both required. The scheduler also checks VRAM, and the local Windows helper shares its
  GPU lock with other agents when available.

With `longrun cap on`, each queued command runs in a systemd scope of its own (`src/cli/cap.ts`). Its
`memory.max` is set again every second, to what was set aside for it or to all that is free down to half of
what is kept for the desktop, whichever is more. It may put 512 MB in swap, which slows it down first; past
that the kernel ends the whole scope. `memory.high` is not used, since a command with nothing to reclaim
freezes there. A command nobody measured then runs beside others, with 2 GB set aside, or half more than it
uses. Each queued run leaves a line in `~/.local/state/longrun/runs.jsonl`, which `longrun report` reads.

`--wait <seconds>` (30 minutes by default) bounds the wait; then it exits 75 and nothing ran. `--alone`
keeps every other queued command out, `--no-queue` skips the queue, and `--no-log` leaves the output alone.
`LONGRUN_QUEUE=0` turns the queue off, `LONGRUN_FLOOR_MB` changes what is kept free, and
`LONGRUN_CEILING_MB` sets the most one command may hold.

The hook (`src/cli/hook.ts`) puts `jobrun --` before the heavy commands of a shell line and leaves the rest
as written. A line it does not fully understand, such as one with a heredoc, is not touched, and an
error in the hook lets the command run as asked. When a foreground Claude call will have to wait, the hook also
extends its time limit by up to four minutes.

A queued command has no log until it starts, so the panel reads its place in the queue and shows the job it
waits for, by the title of its card.

## Search, history and language

Use **All conversations** to see recent jobs across agents, or **This conversation** to pick
a conversation. With only one conversation in history, Longrun selects it automatically.
Both views can search all retained runs by job name, command, project, agent, or failure
reason. Search also looks at the last output line. Results are paginated, and the totals at the top
filter the matches before paging. The panel reads full output when you open a job.

The retained history includes runs in watched log folders and recent process jobs that Longrun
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

## Why it failed

A failed job shows the line that says why: the first failing test (`(fail) …`), else the first
lint or type diagnostic (`file:1:2: error …`, `error TS…`), else a compiler or runtime error, and
only then the line that says a script exited. For a run folder it is read from the failed step's
log. The last line under a card skips links, rules and lone brackets.

## Outside the panel

- **Status bar:** what runs, with its progress (`CI local 58%`), or `✗ Build falhou` for 30 min
  after a failure; hidden otherwise. The tooltip lists each running job with its time left and
  each recent failure with its reason. Pressing it shows or hides the right sidebar.
- **Notifications:** a job seen running that ends after at least `notifyAfter` seconds (60 by
  default, 0 turns it off) says how it ended: passed, failed with its reason and counts, or
  cancelled. A log that only went quiet is not notified. The worker reads on its own every few
  seconds while something runs, so both work with the panel closed.
