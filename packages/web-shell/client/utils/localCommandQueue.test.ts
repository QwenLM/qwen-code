import { describe, expect, it, vi } from 'vitest';
import {
  appendOrDeferLocalUserMessage,
  isCommandPrompt,
} from './localCommandQueue';

describe('appendOrDeferLocalUserMessage', () => {
  it('appends and returns false when no turn is streaming', () => {
    const append = vi.fn();
    const enqueue = vi.fn();

    const deferred = appendOrDeferLocalUserMessage(
      false,
      '/context',
      undefined,
      {
        append,
      },
    );

    expect(deferred).toBe(false);
    expect(append).toHaveBeenCalledExactlyOnceWith('/context');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('suppresses local commands and returns true while a turn is streaming', () => {
    const append = vi.fn();
    const enqueue = vi.fn();

    const deferred = appendOrDeferLocalUserMessage(
      true,
      '/context',
      undefined,
      {
        append,
      },
    );

    expect(deferred).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it('does not enqueue images when suppressing', () => {
    const append = vi.fn();
    const enqueue = vi.fn();
    const images = [{ data: 'base64xx', media_type: 'image/png' }];

    appendOrDeferLocalUserMessage(true, '/stats', images, { append });

    expect(enqueue).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});

describe('isCommandPrompt', () => {
  it('treats slash and shell prefixes as commands', () => {
    expect(isCommandPrompt('/context detail')).toBe(true);
    expect(isCommandPrompt('/stats')).toBe(true);
    expect(isCommandPrompt('!ls -la')).toBe(true);
    expect(isCommandPrompt('！ls -la')).toBe(true);
    expect(isCommandPrompt('  ！ls')).toBe(true);
    expect(isCommandPrompt('  /context')).toBe(true); // leading whitespace
  });

  it('treats bang-prefixed text as prose when shell commands are unsupported', () => {
    expect(isCommandPrompt('!ls -la', false)).toBe(false);
    expect(isCommandPrompt('！ls -la', false)).toBe(false);
    expect(isCommandPrompt('  !ls', false)).toBe(false);
    expect(isCommandPrompt('/stats', false)).toBe(true);
    expect(isCommandPrompt('!ls -la', true)).toBe(true);
  });
  it('treats multiline bang prose as prose even when shell commands are supported', () => {
    expect(isCommandPrompt('!git\nstatus', true)).toBe(false);
    expect(isCommandPrompt('！git\nstatus', true)).toBe(false);
    expect(isCommandPrompt('![diagram](a.png)\nexplain', true)).toBe(false);
    expect(isCommandPrompt('/stats\nmore', true)).toBe(true);
  });
  it('treats prose as not a command', () => {
    expect(isCommandPrompt('summarize the project structure')).toBe(false);
    expect(isCommandPrompt('what does this do?')).toBe(false);
    expect(isCommandPrompt('')).toBe(false);
  });
});
