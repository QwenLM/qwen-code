/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  addCliModelToSettingsText,
  isHeadlessRun,
} from './cli-model-overlay.js';

function providersAfter(
  settings: Record<string, unknown>,
  cliModel: string,
): unknown {
  const text = addCliModelToSettingsText(JSON.stringify(settings), cliModel);
  return (JSON.parse(text!) as Record<string, unknown>)['providers'];
}

describe('addCliModelToSettingsText', () => {
  it('declares the id on the provider model.name points at', () => {
    expect(
      providersAfter(
        {
          providers: {
            fake: { baseUrl: 'http://x', model: 'fake-model' },
            other: { baseUrl: 'http://y', model: 'o' },
          },
          model: { name: 'fake/fake-model' },
        },
        'undeclared',
      ),
    ).toEqual({
      fake: {
        baseUrl: 'http://x',
        model: 'fake-model',
        models: [{ model: 'undeclared' }],
      },
      other: { baseUrl: 'http://y', model: 'o' },
    });
  });

  it('appends after the models already declared', () => {
    expect(
      providersAfter(
        { providers: { p: { models: [{ model: 'a' }] } } },
        'undeclared',
      ),
    ).toEqual({ p: { models: [{ model: 'a' }, { model: 'undeclared' }] } });
  });

  it('uses the only provider when model.name is not set', () => {
    expect(providersAfter({ providers: { p: { model: 'a' } } }, 'b')).toEqual({
      p: { model: 'a', models: [{ model: 'b' }] },
    });
  });

  it('uses the one provider that declares a bare model.name', () => {
    expect(
      providersAfter(
        {
          providers: { p: { model: 'a' }, q: { model: 'c' } },
          model: { name: 'c' },
        },
        'b',
      ),
    ).toEqual({
      p: { model: 'a' },
      q: { model: 'c', models: [{ model: 'b' }] },
    });
  });

  it('returns the text unchanged when there is nothing to add', () => {
    const cases: Array<[string, string]> = [
      // Already declared, as model or in models.
      [JSON.stringify({ providers: { p: { model: 'a' } } }), 'a'],
      [JSON.stringify({ providers: { p: { models: [{ model: 'a' }] } } }), 'a'],
      // A provider-prefixed id is the kernel's to check.
      [JSON.stringify({ providers: { p: { model: 'a' } } }), 'p/b'],
      // No current provider: several and no model.name, or a prefix naming none.
      [JSON.stringify({ providers: { p: {}, q: {} } }), 'b'],
      [
        JSON.stringify({ providers: { p: {} }, model: { name: 'gone/a' } }),
        'b',
      ],
      [JSON.stringify({ model: { name: 'a' } }), 'b'],
      // Comments survive when nothing changes; invalid JSON is the loader's to report.
      ['{\n  // keep\n  "providers": { "p": { "model": "a" } }\n}', 'a'],
      ['{ not json', 'b'],
      [JSON.stringify({ providers: { p: {} } }), '  '],
    ];
    for (const [text, cliModel] of cases) {
      expect(addCliModelToSettingsText(text, cliModel)).toBe(text);
    }
    expect(addCliModelToSettingsText(undefined, 'b')).toBeUndefined();
  });

  it('reads JSONC user settings', () => {
    const text =
      '{\n  // comment\n  "providers": { "p": { "model": "a", }, },\n}';
    expect(
      JSON.parse(addCliModelToSettingsText(text, 'b')!)['providers'],
    ).toEqual({ p: { model: 'a', models: [{ model: 'b' }] } });
  });
});

describe('isHeadlessRun', () => {
  const tty = { stdinIsTTY: true, stdoutIsTTY: true };

  it('follows the argv first', () => {
    expect(isHeadlessRun(true, {}, tty)).toBe(true);
    expect(isHeadlessRun(false, {}, tty)).toBe(false);
  });

  it('treats CI as headless outside integration tests', () => {
    expect(isHeadlessRun(false, { CI: 'true' }, tty)).toBe(true);
    expect(isHeadlessRun(false, { GITHUB_ACTIONS: 'true' }, tty)).toBe(true);
    expect(
      isHeadlessRun(
        false,
        { CI: 'true', QWEN_CLI_INTEGRATION_TEST: 'true' },
        tty,
      ),
    ).toBe(false);
  });

  it('treats a piped stdin or stdout as headless', () => {
    expect(
      isHeadlessRun(false, {}, { stdinIsTTY: false, stdoutIsTTY: true }),
    ).toBe(true);
    expect(isHeadlessRun(false, {}, { stdinIsTTY: true })).toBe(true);
  });
});
