import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { label } from '../public/labels.js';

// Every fixed French sentence the server can answer with, read from its sources. Those
// that name an environment variable stop the server at boot: no page ever shows them.
const messages = async () => {
  const found = new Set(), root = new URL('../src/', import.meta.url);
  for (const file of await readdir(root, { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const source = await readFile(new URL(file.replaceAll('\\', '/'), root), 'utf8');
    for (const [, text] of source.matchAll(/(?:fail\(\d{3}, |new Error\([^']*|error = |message: |claim\w*\([^']*)'([A-ZÀ-Ü][^']+\.)'/g)) found.add(text);
  }
  return [...found].filter(text => !/^[A-Z]+_/.test(text));
};

test('every server message has a Korean and a Vietnamese translation', async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let language;
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => language }, configurable: true });
  t.after(() => saved ? Object.defineProperty(globalThis, 'localStorage', saved) : delete globalThis.localStorage);
  const all = await messages();
  assert.ok(all.length > 40, `only ${all.length} messages found`);
  language = 'ko';
  const generic = label('Phrase sans traduction.');
  assert.deepEqual(all.filter(text => label(text) === generic), []);
  language = 'vi';
  assert.deepEqual(all.filter(text => label(text) === text), []);
});
