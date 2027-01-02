/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openTeamCatalog, parseTeamModels } from './managed-team-catalog.js';

const a = { id: 'a', model: 'local/q:1', port: 1024 };
const b = { id: 'b', model: 'other', port: 65535 };
const parse = (...models: unknown[]) =>
  parseTeamModels(JSON.stringify(models), undefined, undefined);
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'team-catalog-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('keeps no configuration disabled and legacy access implicit and immutable', () => {
  expect(parseTeamModels(undefined, undefined, undefined)).toEqual([]);
  const models = parseTeamModels(undefined, '1024', a.model);
  expect(models).toEqual([{ ...a, id: 'default', legacy: true }]);
  const catalog = openTeamCatalog(directory, models);
  expect(catalog.allowed('member')).toEqual(['default']);
  expect(() => catalog.set('member', [])).toThrow('invalid_input');
  expect(readdirSync(directory)).toEqual([]);
});

it.each([
  ['secret', undefined, undefined],
  ['[]', '1024', undefined],
  ['[]', undefined, 'foo'],
  [undefined, '01024', 'foo'],
  [undefined, '1024', undefined],
  [undefined, undefined, 'foo'],
])('rejects invalid or mixed configuration', (raw, port, model) => {
  expect(() => parseTeamModels(raw, port, model)).toThrow(/^invalid_input$/u);
});

it.each([
  { port: 1023 },
  { port: 65536 },
  { port: '1024' },
  { model: 'bad name' },
  { id: '../bad' },
  { id: 'b' },
  { token: 'secret' },
])('rejects malformed or duplicate entries', (change) => {
  expect(() => parse({ ...a, ...change }, b)).toThrow(/^invalid_input$/u);
});

it('persists exact per-actor replacements and hides ports', () => {
  const catalog = openTeamCatalog(directory, parse(a, b));
  expect(catalog.allowed('one')).toEqual([]);
  catalog.set('one', ['a', 'b']);
  catalog.set('two', ['b']);
  catalog.set('one', ['a']);
  const reopened = openTeamCatalog(directory, parse(b, a));
  expect(reopened.list()).toEqual([
    { id: 'b', model: b.model, legacy: false, actorIds: ['two'] },
    { id: 'a', model: a.model, legacy: false, actorIds: ['one'] },
  ]);
  expect(() => reopened.set('one', ['b', 'missing'])).toThrow('invalid_input');
  expect(() => reopened.set('one', ['a', 'a'])).toThrow('invalid_input');
  expect(reopened.allowed('one')).toEqual(['a']);
  reopened.set('one', []);
  expect(reopened.allowed('one')).toEqual([]);
  expect(reopened.allowed('two')).toEqual(['b']);
  expect(readdirSync(directory)).toEqual(['team-catalog.json']);
});

it.each([{ id: 'new' }, { model: 'new' }, { port: 8080 }])(
  'does not inherit grants when the endpoint changes',
  (change) => {
    openTeamCatalog(directory, parse(a, b)).set('one', ['a', 'b']);
    expect(
      openTeamCatalog(directory, parse({ ...a, ...change }, b)).allowed('one'),
    ).toEqual(['b']);
  },
);
