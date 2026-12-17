// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { isChannelAliasInput } from './model-picker-alias';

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
