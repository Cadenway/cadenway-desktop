# cadenway-desktop: Claude Code tooling

This directory contains the repository's Claude Code agents, commands, scoped rules, skills,
hooks and project settings. The tables below explain when to use them.

Start from [AGENTS.md](../AGENTS.md) (the rules every assistant follows) and [CLAUDE.md](../CLAUDE.md)
(the Claude entry point).

## Settings (`settings.json`)

- **Hooks** are wired through `${CLAUDE_PROJECT_DIR}` so they resolve from any working directory:
  `guard.mjs` before every `Write` / `Edit` / `MultiEdit`, `guard-git.mjs` before every `Bash` /
  `PowerShell` command, and `format.mjs` after matching edit events for supported files.
  Apply the repository rules across tools.
- **Permissions** allow specific repository commands and read-only Git commands. The project
  denies `Read` on `.env` and `.env.*`. Follow the repository secret-handling rules across tools.
  The project does not pre-approve `git push`, `gh` writes or arbitrary shell commands.
- **Fast mode is off** (`fastMode: false` and `CLAUDE_CODE_DISABLE_FAST_MODE=1`). Agent models and
  efforts are explicit in each agent's frontmatter; do not silently substitute a model.
- **MCP**: `enabledMcpjsonServers` enables `context7` from the root `.mcp.json`.
- **No plugins** are enabled (`enabledPlugins: {}`). The folder is itself a plugin
  (`.claude-plugin/plugin.json`, `hooks/hooks.json`) for installations outside this checkout.

## Working with the sibling repositories

Start from this checkout and attach the peers you need, for example:

```powershell
claude --add-dir ../cadenway-webapp ../cadenway-api-contracts ../cadenway-ops
```

Peer checkouts are **read-only** from a cadenway-desktop session (the guard refuses edits there):
change them in their own session and pull request.

## Agents

Builders write only assigned files, inherit permissions and preserve concurrent work. Reviewers are
read-only: their tools exclude `Edit` and `Write`, and they ask the parent for the output of any
check that writes files. No agent delegates further.

| Agent | Responsibility | Model | Effort | Mode |
| --- | --- | --- | --- | --- |
| `cw-desktop-shell-builder` | Window, navigation, connect probe, plugins, capabilities, build configuration, offline page. | opus | high | Assigned writes |
| `cw-desktop-security-auditor` | What remote content reaches, capabilities, navigation, sign-in handoff, updates, signing. | opus | xhigh | Read-only |
| `cw-desktop-github-maintainer` | Workflows, templates and community files in .github/. | sonnet | medium | Assigned writes |

## Commands

| Command | What it does | Runs |
| --- | --- | --- |
| `/cw-shell` | Build or change the Tauri shell or the offline page. | `cw-desktop-shell-builder` |
| `/cw-security-review` | Audit desktop shell security. | `cw-desktop-security-auditor` |
| `/cw-github` | Change workflows, templates or community files in .github/. | `cw-desktop-github-maintainer` |
| `/cw-quality` | Run the local quality gate, stopping at the first failure. | runs the commands itself |

## Rules

| File | Subject | Loads for |
| --- | --- | --- |
| `rust.md` | Shell code | `src-tauri/**` |
| `capabilities.md` | Capabilities and the IPC bridge | `src-tauri/capabilities/**`, `src-tauri/permissions/**`, `src-tauri/tauri*.conf.json`, `src-tauri/src/lib.rs`, `src-tauri/src/bridge.rs`, `bridge/**` |
| `fallback.md` | Offline page | `fallback/**` |
| `testing.md` | Tests | `src-tauri/src/**`, `fallback/tests/**` |
| `comments.md` | Comments and docblocks | `src-tauri/**/*.rs`, `fallback/**/*.js`, `fallback/**/*.mjs` |
| `github.md` | GitHub files | `.github/**` |
| `language.md` | Language | always |
| `git-and-commits.md` | Git and commits | always |

## Skills

| Skill | Use |
| --- | --- |
| `cw-context` | Resolve product and cross-repository decisions using Cadenway's sources, vocabulary and ownership rules. |
| `cw-tech-tauri` | Build or review the Tauri 2 shell: windows, navigation, commands, capabilities, plugins, configuration and builds. |
| `cw-tech-github-actions` | Create or review GitHub Actions workflows and CI configuration. |
| `cw-tech-pnpm` | Work with pnpm packages, dependencies, scripts, or workspaces. |

## Hooks

| Hook | When | What it refuses or does |
| --- | --- | --- |
| `guard.mjs` | before `Write`, `Edit` or `MultiEdit` | Sibling checkouts, generated trees (`node_modules/`, `src-tauri/target/`, `src-tauri/gen/`, `src-tauri/icons/`), lockfiles (`Cargo.lock` included), `.git/`, secrets and tokens, shell, file system, HTTP, process or updater permissions in capabilities, `remote` entries outside `remote-app*.json`, and in them anything but one capability for the `main` window with `"local": false`, permissions `["bridge"]` (`["bridge-updates"]` in `remote-app*-updates.json`) and one `https://<host>/*` URL (capability files are checked as the whole file the write leaves), `unsafe` in the shell, unpinned third-party actions and `pull_request_target` in workflows. |
| `guard-git.mjs` | before `Bash` or `PowerShell` | Pushes to `main`, tag pushes, force-pushes, rewrites of pushed commits, hook bypasses, destructive resets, registry publishing (`cargo publish`, `yank` and `owner` included), branch names outside `<type>/<kebab>`. |
| `format.mjs` | after a successful `Write`, `Edit` or `MultiEdit` | Formats supported files with the repository's Prettier, and Rust files with `rustfmt`; a no-op until the formatter is installed. |
