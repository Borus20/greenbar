import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANGS } from '../src/i18n.ts';

const marks = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();

function compare(path: string, a: unknown, b: unknown): void {
  if (typeof a === 'string') {
    assert.equal(typeof b, 'string', path);
    assert.ok((b as string).trim(), `${path} is empty`);
    assert.equal(marks(b as string), marks(a), path);
    return;
  }
  assert.deepEqual(Object.keys(b as object).sort(), Object.keys(a as object).sort(), path);
  for (const key of Object.keys(a as object))
    compare(`${path}.${key}`, (a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]);
}

test('every language has every text and every placeholder', () => {
  for (const [code, texts] of Object.entries(LANGS)) compare(code, LANGS.en, texts);
});
