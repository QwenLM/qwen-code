// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  isChannelAliasInput,
  setFocusedChannelAliasInput,
  unsetFocusedChannelAliasInput,
} from './model-picker-alias';
it('recognizes an alias input through shadow DOM event retargeting', () => {
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const input = document.createElement('input');
  input.setAttribute('data-channel-input', '');
  shadow.append(input);
  document.body.append(host);
  let event: Event | undefined;
  let matched = false;
  const listener = (next: Event) => {
    event = next;
    matched = isChannelAliasInput(next);
  };
  document.addEventListener('keydown', listener, true);
  try {
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        composed: true,
      }),
    );
    expect(event?.target).toBe(host);
    expect(matched).toBe(true);
  } finally {
    document.removeEventListener('keydown', listener, true);
    host.remove();
  }
});
it('recognizes a focused alias input through a closed shadow root', () => {
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const input = document.createElement('input');
  input.setAttribute('data-channel-input', '');
  shadow.append(input);
  document.body.append(host);
  let event: Event | undefined;
  let matched = false;
  const listener = (next: Event) => {
    event = next;
    matched = isChannelAliasInput(next);
  };
  document.addEventListener('keydown', listener, true);
  try {
    setFocusedChannelAliasInput(input);
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        composed: true,
      }),
    );
    expect(event?.target).toBe(host);
    expect(event?.composedPath()).not.toContain(input);
    expect(matched).toBe(true);
    unsetFocusedChannelAliasInput(input);
    matched = true;
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        composed: true,
      }),
    );
    expect(matched).toBe(false);
  } finally {
    setFocusedChannelAliasInput(null);
    document.removeEventListener('keydown', listener, true);
    host.remove();
  }
});
it('recognizes the alias save button as part of the alias editor', () => {
  const button = document.createElement('button');
  button.setAttribute('data-channel-alias-save', '');
  document.body.append(button);
  let matched = false;
  const listener = (next: Event) => {
    matched = isChannelAliasInput(next);
  };
  document.addEventListener('keydown', listener, true);
  try {
    button.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(matched).toBe(true);
  } finally {
    document.removeEventListener('keydown', listener, true);
    button.remove();
  }
});
it('ignores events outside alias inputs', () => {
  const button = document.createElement('button');
  document.body.append(button);
  let matched = true;
  const listener = (next: Event) => {
    matched = isChannelAliasInput(next);
  };
  document.addEventListener('keydown', listener, true);
  try {
    button.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(matched).toBe(false);
  } finally {
    document.removeEventListener('keydown', listener, true);
    button.remove();
  }
});
