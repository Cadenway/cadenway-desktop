// The offline page has no build step: these checks keep its copy, its markup and its script in
// agreement, since a missing key would leave a blank message on the only page shown offline.

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');
const readJson = async (path) => JSON.parse(await read(path));

/** Placeholders such as `{seconds}` in a message, sorted. */
const placeholders = (message) =>
  [...message.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();

test('the French catalog translates every English message, with the same placeholders', async () => {
  const english = await readJson('locale/messages.json');
  const french = await readJson('locale/messages.fr.json');
  assert.deepEqual(Object.keys(french).sort(), Object.keys(english).sort());
  for (const [key, message] of Object.entries(english)) {
    assert.equal(typeof message, 'string', key);
    assert.notEqual(message.trim(), '', key);
    assert.notEqual(french[key].trim(), '', key);
    assert.deepEqual(placeholders(french[key]), placeholders(message), key);
  }
});

test('every message the page and its script use exists in the catalog', async () => {
  const english = await readJson('locale/messages.json');
  const html = await read('index.html');
  const script = await read('offline.js');
  const used = new Set([
    ...[...html.matchAll(/data-message="([\w-]+)"/g)].map(([, key]) => key),
    ...[...script.matchAll(/\btext\('([\w-]+)'/g)].map(([, key]) => key),
    // The values of REASON_MESSAGES.
    ...[...script.matchAll(/^\s+[\w-]+: '([\w-]+)',$/gm)].map(([, key]) => key),
  ]);
  assert.ok(used.size >= 6, `found only ${[...used].join(', ')}`);
  for (const key of used) assert.ok(key in english, `missing message ${key}`);
});

test('the page has a message for each reason the shell can refuse with', async () => {
  const shell = await readFile(new URL('../src-tauri/src/connect.rs', root), 'utf8');
  const script = await read('offline.js');
  const enumBody = shell.match(/pub enum ConnectError \{([\s\S]*?)\n\}/)?.[1] ?? '';
  const variants = [...enumBody.matchAll(/^\s{4}([A-Z]\w*)/gm)].map(([, name]) =>
    name.replace(/[A-Z]/g, (letter, index) => (index ? '-' : '') + letter.toLowerCase()),
  );
  assert.deepEqual(variants, ['unreachable', 'unavailable', 'navigation', 'forbidden']);
  // Reasons without their own message fall back to the generic one, which must exist.
  assert.match(script, /REASON_MESSAGES\[reason\] \?\? 'failed'/);
  for (const reason of ['unreachable', 'unavailable']) {
    assert.match(script, new RegExp(`^\\s+${reason}: '${reason}',$`, 'm'));
  }
});

test('French copy stays in the French catalog', async () => {
  // Letters that English copy does not use; the source language of every file but the French
  // catalog is English.
  const french = /[àâçéèêëîïôùûüÿœæ«»]/i;
  const files = ['index.html', 'offline.js', 'offline.css', 'locale/messages.json'];
  for (const name of await readdir(new URL('tests/', root))) files.push(`tests/${name}`);
  for (const file of files) {
    const lines = (await read(file)).split('\n');
    const line = lines.findIndex(
      (content) => french.test(content) && !content.includes('french ='),
    );
    assert.equal(line, -1, `${file}:${line + 1} holds French text`);
  }
});
