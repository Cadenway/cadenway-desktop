<!--
Title: Conventional Commits, for example `fix(shell): keep the sign-in page in the system browser`.
It becomes the squash commit on main. See .github/CONTRIBUTING.md.
-->

## Task

Fixes: CAD-

<!-- Use `Refs: CAD-…` instead when this pull request does not complete the task. -->

## Summary

<!-- What changes and why, in a few lines. -->

## Checks run

<!-- Tick what you ran locally. A check you did not run stays unticked, with the reason. -->

- [ ] `pnpm format:check`
- [ ] `pnpm lint`
- [ ] `pnpm test`
- [ ] `pnpm test:fallback`
- [ ] `pnpm tauri build --debug --no-bundle`
- [ ] Tried by hand on: <!-- Windows, macOS, Linux -->

## Security

- [ ] No change to what the window may show, to the capabilities or to the Content Security Policy
- [ ] Changes one of them, explained above

## Release

- [ ] Nothing special
- [ ] Must ship after: <!-- pull requests in other repositories, in order -->

## Screenshots

<!-- Before and after, in light and dark themes, for any visual change. Delete this section otherwise. -->
