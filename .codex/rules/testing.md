---
paths:
  - 'src-tauri/src/**'
  - 'fallback/tests/**'
---

# Tests

- Rust: unit tests in a `#[cfg(test)] mod tests` beside the code, named after the behavior
  (`refuses_a_lookalike_host`). Keep decisions pure so they need no window or event loop.
- Navigation and connection tests cover the allowed case and its refused neighbours: other scheme,
  other port, lookalike host, user info in the URL, a redirect out of the origin.
- The offline page is tested with `node --test` against its files; no browser is started.
- What a unit test cannot show (installers, signing, the system browser hand-off, a window on each
  system) is checked by hand on the build matrix's systems and reported in the pull request.
- Count the tests actually run and report a run that selected none as unverified.
