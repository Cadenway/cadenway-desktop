#!/usr/bin/env node
/**
 * PreToolUse hook (cadenway-desktop): refuse writes that are never right in this repository.
 * Deny = exit 2 with the reason on stderr; everything else = exit 0.
 *
 * Reads `tool_input.file_path` and the written text (`content`, `new_string`, or the
 * `edits[].new_string` of a MultiEdit) and denies, in this order:
 *
 *  1. Sibling checkouts (`../cadenway-*`): read-only from a cadenway-desktop session.
 *  2. Generated trees and build outputs. Edit the source and rebuild.
 *  3. Lockfiles edited by hand (`pnpm-lock.yaml`, `package-lock.json`, `Cargo.lock`). Use the
 *     package manager or cargo.
 *  4. Git internals (`.git/`).
 *  5. Secrets: `.env*` files other than `.env.example`, token-shaped text, private keys, an
 *     `_authToken` other than the `${NODE_AUTH_TOKEN}` placeholder.
 *  6. Capability files, checked as the whole file the write leaves (an Edit or a MultiEdit is
 *     applied to the current file first; a Codex patch is applied by its adapter), see
 *     `capabilityProblem`: no shell, file system, HTTP, process or updater permission anywhere;
 *     `remote` only in `remote-app*.json`, which hold one capability for the `main` window with
 *     `"local": false`, permissions exactly `["bridge"]` (`["bridge-updates"]` in
 *     `remote-app*-updates.json`) and exactly one `https://<host>/*` URL
 *     (no wildcard host, no port). A write whose result cannot be computed is refused.
 *  7. Repository-specific rules (see REPO_RULES): unsafe Rust and the workflow rules.
 *
 * Deliberately conservative: ordinary sources, specs, docs and configuration stay writable. The hook
 * only acts inside a cadenway-desktop checkout (marker: `.claude/.claude-plugin/plugin.json` named
 * cadenway-desktop), so it is inert elsewhere.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCheckoutRoot, hasRepoMarker, readHookPayload } from './hook-runtime.mjs';

const GENERATED = [
  [/^(?:.*\/)?node_modules\//, 'an installed dependency'],
  [/^(?:.*\/)?coverage\//, 'a coverage report'],
  [/^src-tauri\/target\//, 'the cargo build output'],
  [/^src-tauri\/gen\//, 'the schemas Tauri generates at build time'],
  [/^src-tauri\/icons\//, 'the icons `pnpm tauri icon assets/app-icon.svg` generates'],
];

const TOKEN_PATTERNS = [
  new RegExp(['gh', '[pousr]_', '[A-Za-z0-9]{36,}'].join('')),
  new RegExp(['github', '_pat_', '[A-Za-z0-9_]{22,}'].join('')),
  new RegExp(['npm', '_', '[A-Za-z0-9]{36}'].join('')),
  new RegExp(['-----BEGIN ', '[A-Z ]*', 'PRIVATE KEY-----'].join('')),
  new RegExp(['AGE-SECRET-KEY-', '1[0-9A-Z]{20,}'].join('')),
];

/** Every capability file of the shell. */
const CAPABILITY = /^src-tauri\/capabilities\/[^/]+\.json$/;

/** The capability files of the bridge, one per build: the only ones that may name remote URLs. */
const REMOTE_CAPABILITY = /^src-tauri\/capabilities\/remote-app(?:-[a-z0-9-]+)?\.json$/;

/** The one remote URL a remote-app capability names: an https host, no port, every path. */
const REMOTE_URL = /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\/\*$/;

/** Repository-specific rules: [test(rel, body) => boolean, message]. */
const REPO_RULES = [
  [(rel, body) => /^src-tauri\/src\/.+\.rs$/.test(rel) && /\bunsafe\s*(?:\{|fn\b|impl\b)|#!?\[allow\(unsafe_code\)\]/.test(body), 'the shell forbids unsafe code (lints.rust.unsafe_code = "forbid").'],
  [(rel, body) => /^\.github\/workflows\/.+\.ya?ml$/.test(rel) && /uses:\s*(?!\.\/|docker:\/\/)[^@\s]+@(?![0-9a-f]{40}\b)/.test(body), 'pin third-party actions to a full commit SHA, with the version in a comment.'],
  [(rel, body) => /^\.github\/workflows\/.+\.ya?ml$/.test(rel) && /pull_request_target/.test(body), 'pull_request_target runs with secrets on untrusted code; use pull_request, or ask the user.'],
];

const deny = (message) => ({ message });

/** Walks upward from a path and returns the nearest cadenway-desktop checkout root, or null. */
export function findRepoRoot(start) {
  return findCheckoutRoot(start);
}

/** Resolves the checkout that owns a linked worktree's sibling repositories. */
function findPrimaryCheckout(root) {
  try {
    const gitEntry = lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
    if (!gitEntry?.isFile()) return root;
  } catch {
    return null;
  }

  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  const commonDirectory = result.stdout.trimEnd();
  if (!path.isAbsolute(commonDirectory)) return null;

  const primary = path.dirname(commonDirectory);
  return hasRepoMarker(primary) ? primary : null;
}

/**
 * The whole file a Write, Edit or MultiEdit leaves: the written content, or the current file with
 * each replacement applied in order. `null` when it cannot be computed (an unreadable file, a
 * replacement whose text is not there).
 */
export function resultingText(absolute, input) {
  if (!input) return null;
  if (typeof input.content === 'string') return input.content;
  const edits = Array.isArray(input.edits) ? input.edits : typeof input.old_string === 'string' ? [input] : null;
  if (!edits) return null;
  let text;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch {
    text = '';
  }
  for (const edit of edits) {
    const from = String(edit?.old_string ?? '');
    const to = String(edit?.new_string ?? '');
    if (!from) {
      if (text) return null;
      text = to;
      continue;
    }
    if (!text.includes(from)) return null;
    text = edit?.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
  }
  return text;
}

/**
 * The file a Codex `*** Update File` patch leaves: each hunk's context and removed lines replaced
 * by its context and added lines, in order. `null` when a hunk does not apply.
 */
export function applyPatchUpdate(current, lines) {
  const hunks = [];
  let hunk = null;
  for (const line of lines) {
    if (line.startsWith('@@') || hunk === null) {
      hunk = { from: [], to: [] };
      hunks.push(hunk);
      if (line.startsWith('@@')) continue;
    }
    if (line === '*** End of File') continue;
    const marker = line[0];
    const text = line.slice(1);
    if (marker === ' ' || marker === '-') hunk.from.push(text);
    if (marker === ' ' || marker === '+') hunk.to.push(text);
    if (line === '') {
      hunk.from.push('');
      hunk.to.push('');
    }
  }
  let text = current.replace(/\r\n/g, '\n');
  let position = 0;
  for (const { from, to } of hunks) {
    if (from.length === 0 && to.length === 0) continue;
    if (from.length === 0) return null;
    const before = from.join('\n');
    const at = text.indexOf(before, position);
    if (at < 0) return null;
    const after = to.join('\n');
    text = text.slice(0, at) + after + text.slice(at + before.length);
    position = at + after.length;
  }
  return text;
}

/** Checks a capability file as a whole; answers what is wrong with it, or null. */
export function capabilityProblem(rel, text) {
  if (/"(?:shell|fs|http|process|updater):/.test(text)) {
    return 'the shell grants no shell, file system, HTTP, process or updater permission to a page (rules/capabilities.md).';
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return 'a capability file must be valid JSON as a whole; write the whole file so the guard can check it (rules/capabilities.md).';
  }
  const capabilities = Array.isArray(document)
    ? document
    : Array.isArray(document?.capabilities)
      ? document.capabilities
      : [document];
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!REMOTE_CAPABILITY.test(rel)) {
    return capabilities.some((capability) => isObject(capability) && 'remote' in capability)
      ? 'remote content reaches only the bridge: no capability but remote-app*.json declares remote URLs (rules/capabilities.md).'
      : null;
  }
  const [capability] = capabilities;
  if (capabilities.length !== 1 || !isObject(capability)) {
    return 'a remote-app file holds exactly one capability (rules/capabilities.md).';
  }
  if (capability.local !== false) {
    return 'a remote-app capability is for the application origin only: keep "local": false (rules/capabilities.md).';
  }
  // remote-app*-updates.json, enabled only by the release workflow's configurations, grant the
  // update commands' set alone; every other remote-app file the bridge set alone.
  const set = rel.endsWith('-updates.json') ? 'bridge-updates' : 'bridge';
  if (JSON.stringify(capability.permissions) !== JSON.stringify([set])) {
    return `a remote-app capability grants the \`${set}\` permission set and nothing else (rules/capabilities.md).`;
  }
  const remote = capability.remote;
  const urls = isObject(remote) ? remote.urls : undefined;
  if (Object.keys(remote ?? {}).join() !== 'urls' || !Array.isArray(urls) || urls.length !== 1 || typeof urls[0] !== 'string' || !REMOTE_URL.test(urls[0])) {
    return 'a remote-app capability names exactly one `https://<host>/*` URL, the build\'s application origin: no wildcard host, no port (rules/capabilities.md).';
  }
  if (JSON.stringify(capability.windows) !== '["main"]' || 'webviews' in capability) {
    return 'a remote-app capability applies to the `main` window only (rules/capabilities.md).';
  }
  return null;
}

/** Extracts the text a tool intends to write (Write, Edit or MultiEdit payloads). */
export function writtenText(input) {
  if (!input) return '';
  if (Array.isArray(input.edits)) return input.edits.map((e) => e?.new_string ?? '').join('\n');
  return String(input.content ?? input.new_string ?? '');
}

/** Refuses writes into a sibling Cadenway checkout. */
export function evaluateSibling(root, absolute) {
  const relative = path.relative(path.dirname(root), path.resolve(absolute));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const [folder] = relative.split(/[\\/]/);
  if (folder === path.basename(root)) return null;
  if (!/^cadenway-[a-z0-9-]+$/i.test(folder)) return null;
  return deny(
    `${relative.replace(/\\/g, '/')} belongs to the sibling checkout ${folder}, which is read-only from a ` +
      'cadenway-desktop session. Write the need down for its owner (its cw-* agents) and change it in its own session and pull request.',
  );
}

/**
 * Applies the write policy to a repository-relative path and the proposed text. `whole` is the
 * file the write leaves (`resultingText`, `applyPatchUpdate`): `null` when it cannot be computed,
 * left out when the text is the whole file. `deleted` marks a deletion.
 */
export function evaluateWrite(relative, text, { whole, deleted = false } = {}) {
  const rel = relative.replace(/\\/g, '/').replace(/^\.\//, '');
  const base = rel.split('/').pop() ?? '';
  const body = String(text ?? '');

  for (const [pattern, what] of GENERATED) {
    if (pattern.test(rel)) return deny(`${rel} is ${what}. Edit the source and regenerate it instead.`);
  }
  if (base === 'pnpm-lock.yaml' || base === 'package-lock.json' || base === 'Cargo.lock') {
    return deny(`${rel} is a lockfile. Change dependencies with pnpm or cargo, never by hand.`);
  }
  if (rel === '.git' || /^(?:.*\/)?\.git\//.test(rel)) {
    return deny(`${rel} is inside .git/. Git internals and hooks are not edited by agents.`);
  }
  if (/(^|\/)\.env(\.|$)/.test(rel) && base !== '.env.example') {
    return deny(`${rel} looks like a secret environment file. Do not write secrets; document the variable in .env.example.`);
  }
  if (TOKEN_PATTERNS.some((p) => p.test(body))) {
    return deny(`${rel}: the text contains what looks like a token or a private key. Never write secrets.`);
  }
  if (/_authToken\s*=\s*(?!\$\{[A-Z_]+\})\S/.test(body)) {
    return deny(`${rel}: an _authToken must stay the \${NODE_AUTH_TOKEN} placeholder.`);
  }
  if (CAPABILITY.test(rel) && !deleted) {
    const problem = capabilityProblem(rel, whole === undefined ? body : (whole ?? ''));
    if (problem) return deny(`${rel}: ${problem}`);
  }
  for (const [test, message] of REPO_RULES) {
    if (test(rel, body)) return deny(`${rel}: ${message}`);
  }
  return null;
}

function main() {
  const payload = readHookPayload();
  if (payload === undefined) return 0;
  const input = payload?.tool_input;
  const file = input?.file_path ?? input?.filePath;
  if (!file) return 0;
  const cwd = payload?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const absolute = path.resolve(cwd, file);
  const session = findRepoRoot(cwd);
  if (session) {
    const primary = findPrimaryCheckout(session);
    if (!primary) {
      process.stderr.write('Blocked: cannot resolve the primary checkout for this worktree.\n');
      return 2;
    }
    const sibling = evaluateSibling(primary, absolute);
    if (sibling) {
      process.stderr.write(`Blocked: ${sibling.message}\n`);
      return 2;
    }
  }
  const root = findRepoRoot(path.dirname(absolute));
  if (!root) return 0;
  const relative = path.relative(root, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return 0;
  const denial = evaluateWrite(relative, writtenText(input), { whole: resultingText(absolute, input) });
  if (!denial) return 0;
  process.stderr.write(`Blocked: ${denial.message}\n`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
