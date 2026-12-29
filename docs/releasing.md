# Releasing

1. Bump the version in `orca-plugin.json`, the install command in `README.md` and `CHANGELOG.md`.
2. Run TypeScript, `npm run check:build`, `orca plugin test .` and `orca plugin check .`, and render fixture data in both
   languages and themes.
3. Check the commit with `orca plugin validate .` and `orca plugin release-entry .`.
4. Tag it `v<version>` and push the tag. The community catalog indexes repositories with the
   `orca-plugin` topic about every 30 minutes.
5. Create the GitHub release from the tag, since the README badge reads it:
   `gh release create v<version> --verify-tag --latest --title "Longrun <version>" --notes-file <notes.md>`.
   The notes sum up the changelog since the last release and say whether the permissions changed.
6. Install from the catalog and check the permission prompt, the panel and the upgrade.

Screenshots and fixtures use fictional data only.

See [Orca's publishing guide](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/plugins/publish.mdx).
