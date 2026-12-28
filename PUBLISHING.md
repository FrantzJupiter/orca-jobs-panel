# Publishing Jobs for Orca

Jobs tracks long commands from logs, local Linux processes, and supported agent transcripts. It
shows progress, recent output and exit status in the sidebar. Publish it as a community plugin.

## Release 0.10.1

Jobs tracks local jobs by conversation, searches the full retained history, shows progress
and recent output, and clears completed jobs from the panel in one step. Conversations start
collapsed with active jobs visible. **Show more jobs** reveals the remaining jobs in a conversation.
Automatic log cleanup is off on a fresh install.
The README describes the trusted worker, the files it reads, the platform differences and how
to enable a cleanup script explicitly.

Jobs is published from [FrantzJupiter/orca-jobs-panel](https://github.com/FrantzJupiter/orca-jobs-panel)
under the [MIT License](LICENSE). The provider icon notice is in [assets/NOTICE.txt](assets/NOTICE.txt).

## Verify the candidate

- Run TypeScript, `orca plugin test .`, and `orca plugin check .` in the development checkout.
  Render fixture data in Portuguese and English and in light and dark mode.
- Validate and inspect an export of the release commit. Use `git archive` to exclude checkout
  data, including `node_modules` and generated Orca files. Use `orca plugin release-entry .`
  to obtain the commit and content hash for the release.
- Test a fresh install on Orca 1.4.274 before claiming that version was tested. Verify process
  discovery on Linux and log-only operation on macOS and Windows. Test the catalog version
  against a clean profile after publication.
- For optional listing screenshots, use fictional jobs with a running build, a failed test
  with output, and a completed job. Inspect the images and archive for personal paths,
  transcripts and other local data before uploading.

## Community catalog

1. Review the release commit. Tag it with `v` followed by the manifest version.
2. Publish the public GitHub repository and tag, then add the repository topic orca-plugin.
   The Orca community catalog is generated automatically.
3. Refresh Orca's community catalog and install the tagged release in a clean profile. Verify
   the listing, permission prompt, panel and upgrade behavior for the published version.

[Orca publishing guide](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/plugins/publish.mdx)
· [Orca listing policy](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-listing-policy.md)
· [Community catalog](https://github.com/stablyai/orca-community-plugins)

## Ideas from related plugins

- Subagents & Workers shows how search and a reader for recent output help when several agents
  run jobs. Jobs includes both a conversation selector and search across the retained history.
  The selector uses stable session identifiers and lets the user choose the conversation to follow.
  [Subagents & Workers](https://github.com/gomez5757/orca-plugin-subagentes)
- Codex Session Inspector uses recorded tool output to explain failed commands. Jobs includes the
  recent output when there is a matching transcript. A link to the source session is worth
  revisiting when Orca exposes a supported way to open it by ID.
  [Codex Session Inspector](https://github.com/yoshhiide/orca-plugin-codex-session-inspector)
- BG Task Runner launches saved commands. Berth schedules commands based on available resources.
  A full-height output reader is a candidate for Jobs. Saved command execution and scheduling
  would expand its scope beyond monitoring.
  [BG Task Runner](https://github.com/xiaolizi-ha-01/bg-task-runner) · [Berth](https://github.com/xrchitron/berth)
