# Changelog

## 0.17.1 - 2026-12-31

- Animate queue moves, new rows and drag targets with short transitions.
- Keep queue rows stable during unchanged refreshes and respect the animation setting and reduced motion.

## 0.17.0 - 2026-12-31

- Drag waiting jobs into position in the Fila sidebar tab.
- Give the Jobs queue labeled reorder buttons and a full-width hover area on waiting rows.
- Restore the Windows NVIDIA readings when Orca starts the worker without `ProgramFiles`.
- Place machine usage directly below the remaining limits.

## 0.16.3 - 2026-12-31

- Allow five seconds for Windows NVIDIA driver queries so cold GPU discovery can finish in the worker.

## 0.16.2 - 2026-12-31

- Rename completed items to History and make manual refresh trigger a fresh worker scan.
- Pause or resume the queue, reorder waiting jobs and cancel unwanted work from the panel.
- Show GPU and VRAM readings in `longrun status`.
- Tighten the panel's content width so its right edge aligns with the left.

## 0.16.1 - 2026-12-31

- Find `nvidia-smi` by its Windows system path when the worker PATH does not include it.

## 0.16.0 - 2026-12-31

- Discover native Windows agent processes, show their job details, and cancel process trees from Orca.
- Reorder or cancel queue entries in the sidebar and see the waiting count in the status bar.
- Use available RAM, CPU load and prior job measurements to pace managed commands across desktop hosts.
- Schedule CUDA-aware Python jobs by available VRAM, with a CPU fallback for compatible scripts.
  On Windows, use the existing GPU helper and its shared lock when installed.
- See CPU, RAM, GPU and VRAM usage in a collapsible resource section.
- Resolve Windows log folders and open their output in the panel.

The existing plugin permissions are unchanged.

## 0.15.1 - 2026-12-31

- A background command the agent stopped, or that was left behind when the conversation was resumed, no longer
  stays running forever.
- A running job the panel has no process of (every agent command on Windows and macOS) can be taken off the list.

## 0.15.0 - 2026-12-30

- A press anywhere on a task or a job opens or closes it: its bar, its progress and its margins included, not only
  its name and a small arrow.
- The queue is a card that is always there and opens with a press. It says how many commands run and wait and the
  memory free, and each command opens to what it runs, its folder, its memory and how long it usually takes.
- Stopping a job and clearing a task's finished jobs moved inside what opens, so a stray press does not reach them.

## 0.14.0 - 2026-12-30

- The queue has a section of its own while something is in it: what runs with its memory and time left, then what
  waits, by its place, with who asked for it and why it waits. Commands run without a log are there too.
- Each task is one card with its jobs, their progress and their details inside, under `In progress` or `Done` with
  how many there are. Names of tasks and of running jobs are no longer cut.

## 0.13.10 - 2026-12-30

- The panel no longer stops with `value exceeds 262144 bytes` after many different commands: the durations it keeps
  stay under what Orca stores, and one that cannot be saved costs an estimate instead of the whole list.
- The refresh button turns while it reads and then shows whether it worked.
- The limits have their own refresh button, whose tooltip says when they were last read.

## 0.13.9 - 2026-12-29

- Following a running job takes about a fifth of the processor time it did with hundreds of finished logs: the log
  of a command that ended is read once, and again only if it changes.

## 0.13.8 - 2026-12-29

- A script Claude runs by its path alone (`tools/suite.sh`) has its name and description too.
- A command that prints nothing shows how long it took instead of `0 s`, so its next run has an estimate.

## 0.13.7 - 2026-12-29

- Several queued commands started by one script are one job named by what its agent said of the script, instead of
  `Call e2e + e2e + e2e`. Without a description, each name is said once.

## 0.13.6 - 2026-12-29

- Commands run by recent Claude Code versions have their own names again. They all read
  `Source ~/.claude/shell-snapshots/…`, and shared one estimate.
- Commands the queue holds keep the description their agent wrote, also when several start together.
- A command that first waits for something (`until …; do sleep 5; done; bun test`) is named by what it goes on to
  run. One that only waits still has no card.
- `source env.sh >/dev/null 2>&1` and `cd app || exit 1` in front of a command are left out of its name.
- A waiting job names the job ahead of it by its title, not by its command line.
- A linter given test files is a check, not tests, and Biome no longer waits in the queue to be measured.
- Durations of commands nobody runs any more are forgotten: after 30 days, or 7 when they ran only once.

## 0.13.5 - 2026-12-29

- A finished job takes two lines until it is opened: its name, then how it ended and when.

## 0.13.4 - 2026-12-29

- The time left of a running job is above its bar, so its name has the whole width.
- A finished job says how many tests or steps failed, how many passed, and why, each on its own line.

## 0.13.3 - 2026-12-29

- The time left on a running job is shorter, so its name is cut less.

## 0.13.2 - 2026-12-29

- A clearer order on each job: its name with the time left, or how it ended, on the right, and under it its
  kind in a badge, with the progress or duration as a number beside it.

## 0.13.1 - 2026-12-29

- On a running job, when it started and the stop and details buttons share a line above the card, so the
  title has the whole width.

## 0.13.0 - 2026-12-29

- **A memory ceiling for each queued command**, off by default and turned on with `longrun cap on` (Linux with
  systemd). It moves with the memory that is free; a command that would take what the machine needs is ended
  alone, with the reason in its card and in the agent's output. With it, a command nobody measured no longer
  waits for an empty queue: 2 GB are set aside for it, and more as it grows.
- What the queue sets aside follows a command that uses more than it did before.
- `longrun report` adds up a week of waits, estimates that fell short and commands the ceiling ended.

## 0.12.5 - 2026-12-29

- A command waiting in the queue says so: a clock, how long it has waited and what it waits for, a grey bar,
  and its own count beside the task's others, instead of looking like it runs.
- A task's three dots are gone: pressing its name opens its other jobs and shows the whole name.

## 0.12.4 - 2026-12-29

- Pressing a task's name only opens and closes its jobs again, without lighting them up.

## 0.12.3 - 2026-12-29

- Every running job has the thin bar. Without an estimate its fill is a quiet grey, and no longer stops at the
  start of each lap.
- A server has no bar going round, since it is not expected to end.
- A task's name reads as a heading: the coloured bar beside it is gone, its jobs are indented under it, and when a
  job started, its stop button and its arrow are inside its card.
- Pressing a task's name lights up its jobs, and pressing it again puts them out. A running card's progress
  lights up under the pointer as its name does.
- The stop button keeps its red mark without a border around it.
- The heavy commands of one agent call are one job with a step for each, instead of a job each.

## 0.12.2 - 2026-12-29

- The bar of a job without an estimate is half as thick, and fills and empties at the same pace.

## 0.12.1 - 2026-12-29

- The usage section and `longrun status` show what is left of each limit, not what is spent. Rings empty as a
  limit runs out, and turn amber with 20% left and red with 5%.

## 0.12.0 - 2026-12-29

- **Works from the first minute.** The panel opens with what Claude and Codex ran in the last 24 hours, instead
  of an empty list.
- **macOS and Windows** list the commands of Claude while they run, and those of Codex when they end, without a log.
- The commands of the other agents Orca runs in a terminal, such as Gemini, OpenCode, Cursor and Aider, are found
  on Linux, whichever shell they use.
- More commands are followed outside an agent too: npm, Yarn, Next.js, Vite, Jest, pytest, Go, Gradle, Maven,
  .NET and CMake.
- The bar of a job without an estimate no longer jumps while the jobs are read.

## 0.11.0 - 2026-12-29

- **A queue for heavy commands.** `jobrun` measures the memory each command uses and starts the next one
  only when its usual peak fits beside what is running. Light commands never wait. A command that found no
  room in time exits 75 without having run.
- **`longrun status`** tells an agent how much memory is free, what is queued, and how much of each plan is
  left and when it resets, with `--json` for scripts.
- **`longrun hooks install`** sends the heavy commands of Claude Code and Codex through the queue on their
  own. It is optional, keeps your other hooks, and `longrun hooks uninstall` removes it.
- Agent usage is a compact table of rings, with the time each limit resets always in sight.
- A job without an estimate has a bar that goes round, filling and then emptying from the left, instead of one
  that stays empty.
- The bar beside a running job has one slice for each step, coloured by its state, and each conversation has
  the same bar with one slice for each job. A job that exited well but counted failures is no longer green.
- `jobrun` now needs Node 18 or later, instead of Bash and jq.

## 0.10.8 - 2026-12-28

- The plugin is now called **Longrun: Agent Jobs & Usage**. Its id, settings and history stay the same, and
  the sidebar tab is still **Jobs**.
- A usage section on top shows how much of each agent's 5-hour, weekly or monthly limit is spent, and can
  be hidden.
- Animations are fast: changing the filter and opening a conversation take about 0.2 s instead of seconds.
  Cards and bars keep their width while the list slides.
- Every running job shows its progress bar again, also without an estimate.
- A job that goes on after one of its steps failed says so in amber. Red is only for jobs that ended.

## 0.10.7 - 2026-12-28

- Changing the filter slides the list in from its side, and a job's card grows in as it starts and shrinks
  after it ends. Turn this off with the new **Animações** setting.
- A job that ends keeps the panel's plain background; its result shows in the bar and the mark.
- Finished jobs show only when they ended; how long they took is in their details.
- A folder of loose logs is a run only with a plan, a summary, a `meta.json`, or a dated name.

## 0.10.6 - 2026-12-28

- Conversations and jobs light up under the pointer, and pressing one opens or closes it.
- The totals at the top are now the filter, replacing the tabs that overflowed a narrow sidebar.
- A running job says how long ago it started, such as "Started 4 min ago".
- Jobs outside an agent show their icon in the header.
- A job that ends stays in sight for a moment, tinted by its result, before it folds. Conversations open
  and close in a short cascade, and the progress bar moves smoothly.

## 0.10.5 - 2026-12-28

- Running jobs and conversations are ordered by start time, so they stop swapping places.
- A folder with a single loose log and no plan, summary or `meta.json` is no longer listed as a run.
- Counts and conversation actions sit above the title, and a job's state and controls above the job.
- The conversation header shows the agent's icon and name.

## 0.10.4 - 2026-12-28

- Jobs inside a conversation no longer repeat the agent and project shown in its header.

## 0.10.3 - 2026-12-28

- The default watched folder is now only `~/orca/jobs`. To watch a folder inside your workspaces, add
  its relative path to the **Pastas de log** setting.
- Removed project-specific job names.

## 0.10.2 - 2026-12-28

- Running waits and lookups stay visible in collapsed conversations.

## 0.10.1 - 2026-12-28

- Conversations start collapsed, with running jobs visible and the rest behind **Show more jobs**.

## 0.10.0 - 2026-12-28

- First public release.
