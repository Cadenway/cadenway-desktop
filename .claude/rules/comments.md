---
paths:
  - 'src-tauri/**/*.rs'
  - 'fallback/**/*.js'
  - 'fallback/**/*.mjs'
---

# Comments and docblocks

- Write comments in English and explain purpose, contracts, constraints and trade-offs: why a
  navigation is refused, why a timeout has its value, which security property a check keeps. Do not
  paraphrase identifiers or leave commented-out code. A TODO must include a task ID.
- Rust: every item has a `///` doc comment saying what it is for, then what a caller relies on.
  A public function that can panic has a `# Panics` section and one returning `Result` says when it
  fails, as `clippy::pedantic` expects. Module files open with a `//!` paragraph on their role.
- JavaScript of the offline page: a `/** */` sentence on each function and constant whose purpose
  is not plain from its name. The page has no build step and no types; describe arguments and the
  values returned where the caller depends on them.
- Cite the decision or the plan section that imposes a behavior (the desktop app plan, the sign-in
  handoff contract) rather than restating it. Keep comments in sync in the same change.
- Never put a secret, a signing key, a token or personal data in a comment, a test or a log line.
