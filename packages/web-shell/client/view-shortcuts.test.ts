// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { matchViewShortcut } from './view-shortcuts';

function keyEvent(init: KeyboardEventInit) {
  return new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
}

describe('matchViewShortcut', () => {
  const chatPane = document.createElement('div');

  it.each([
    [
      'Ctrl+Alt+N',
      { code: 'KeyN', key: 'n', ctrlKey: true, altKey: true },
      'sideTask',
    ],
    [
      'Ctrl+Alt+N with CapsLock',
      { code: 'KeyN', key: 'N', ctrlKey: true, altKey: true },
      'sideTask',
    ],
    [
      'Meta+Alt+N',
      { code: 'KeyN', key: 'n', metaKey: true, altKey: true },
      'sideTask',
    ],
    [
      'Meta+Alt+N with an Option glyph',
      { code: 'KeyN', key: 'ń', metaKey: true, altKey: true },
      'sideTask',
    ],
    [
      'Meta+Alt+N with an Option dead key',
      { code: 'KeyN', key: 'Dead', metaKey: true, altKey: true },
      'sideTask',
    ],
    [
      'AltGr-produced accented Latin character',
      { code: 'KeyN', key: 'ń', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'AltGr-produced symbol',
      { code: 'KeyN', key: '@', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'AltGr-produced dead key',
      { code: 'KeyN', key: 'Dead', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'unidentified Ctrl+Alt key',
      { code: 'KeyN', key: 'Unidentified', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'empty Ctrl+Alt key',
      { code: 'KeyN', key: '', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'different physical key',
      { code: 'KeyQ', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'different physical key producing n',
      { code: 'KeyQ', key: 'n', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'both Ctrl and Meta',
      {
        code: 'KeyN',
        key: 'n',
        ctrlKey: true,
        metaKey: true,
        altKey: true,
      },
      undefined,
    ],
    [
      'ISO backslash',
      { code: 'IntlBackslash', key: '\\', ctrlKey: true },
      'split',
    ],
  ] as const)('maps %s without a layout map', (_name, init, expected) => {
    expect(matchViewShortcut(keyEvent(init), chatPane)).toBe(expected);
  });

  it.each([
    [
      'Cyrillic base letter',
      new Map([['KeyN', 'т']]),
      { code: 'KeyN', key: 'т', ctrlKey: true, altKey: true },
      'sideTask',
    ],
    [
      'Greek base letter',
      new Map([['KeyN', 'ν']]),
      { code: 'KeyN', key: 'ν', ctrlKey: true, altKey: true },
      'sideTask',
    ],
    [
      'Dvorak base letter',
      new Map([['KeyN', 'b']]),
      { code: 'KeyN', key: 'b', ctrlKey: true, altKey: true },
      'sideTask',
    ],
    [
      'CapsLock base letter',
      new Map([['KeyN', 'n']]),
      { code: 'KeyN', key: 'N', ctrlKey: true, altKey: true },
      'sideTask',
    ],
    [
      'AltGr accented Latin over base n',
      new Map([['KeyN', 'n']]),
      { code: 'KeyN', key: 'ń', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'AltGr non-Latin over base n',
      new Map([['KeyN', 'n']]),
      { code: 'KeyN', key: 'ν', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'AltGr Latin over base Cyrillic',
      new Map([['KeyN', 'н']]),
      { code: 'KeyN', key: 'n', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'AltGr dead key over base n',
      new Map([['KeyN', 'n']]),
      { code: 'KeyN', key: 'Dead', ctrlKey: true, altKey: true },
      undefined,
    ],
    [
      'Meta+Alt Option glyph with layout map',
      new Map([['KeyN', 'n']]),
      { code: 'KeyN', key: 'ń', metaKey: true, altKey: true },
      'sideTask',
    ],
    [
      'Meta+Alt Option dead key with layout map',
      new Map([['KeyN', 'n']]),
      { code: 'KeyN', key: 'Dead', metaKey: true, altKey: true },
      'sideTask',
    ],
  ] as const)(
    'uses the active layout for %s',
    (_name, layout, init, expected) => {
      expect(matchViewShortcut(keyEvent(init), chatPane, layout)).toBe(
        expected,
      );
    },
  );

  it('ignores an already-prevented event', () => {
    const event = keyEvent({
      code: 'KeyN',
      key: 'n',
      ctrlKey: true,
      altKey: true,
    });
    event.preventDefault();
    expect(matchViewShortcut(event, chatPane)).toBeUndefined();
  });
});
