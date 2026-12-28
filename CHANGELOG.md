# Changelog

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
