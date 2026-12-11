---
description: "Run the local quality gate, stopping at the first failure."
argument-hint: "[optional test name filter]"
allowed-tools: Bash(pnpm format:check), Bash(pnpm lint), Bash(pnpm test), Bash(pnpm test *), Bash(pnpm test:fallback), Bash(pnpm tauri build --debug --no-bundle)
---

Follow the [quality procedure](../../docs/development.md#full-local-quality-gate) from this checkout. Run and report the checks yourself.
With an argument, use the focused test procedure. Otherwise run the full gate in order.
