// @vitest-environment jsdom

import type { DaemonLiveStatus } from '@qwen-code/sdk';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { LiveVoiceButton } from './LiveVoiceButton';

const live = vi.hoisted(() => ({
  supported: true,
  browserSupported: true,
  browserHost: {
    phase: 'connected',
    inputLevel: { current: { level: 0, at: 0 } },
    screenShare: { supported: false },
  },
  status: undefined as DaemonLiveStatus | undefined,
  refresh: vi.fn(),
  setMute: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('./useLiveVoice', () => ({ useLiveVoice: () => live }));

let root: Root;

beforeEach(() => {
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
});

function render(
  status: Partial<DaemonLiveStatus>,
  open = true,
  language: WebShellLanguage = 'en',
) {
  live.status = {
    v: 1,
    available: true,
    state: 'listening',
    shortcut: '',
    host: { kind: 'browser' },
    callId: 'first',
    ...status,
  };
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <LiveVoiceButton open={open} />
      </I18nProvider>,
    ),
  );
}

const toggle = () =>
  document.querySelector<HTMLButtonElement>('[data-live-captions-toggle]')!;
const captions = () => document.querySelector('[data-live-captions]');

describe('Live Voice captions', () => {
  it.each([
    ['en', 'Captions', 'You'],
    ['zh-CN', '字幕', '你'],
    ['zh-TW', '字幕', '你'],
    ['ja', '字幕', 'あなた'],
    ['ru', 'Субтитры', 'Вы'],
    ['ar', 'الترجمة النصية', 'أنت'],
  ] as const)(
    'labels both speakers and the toggle in %s',
    (lang, name, user) => {
      render({ transcript: 'Hello', caption: 'Hi' }, true, lang);
      expect(toggle().getAttribute('aria-label')).toBe(name);
      act(() => toggle().click());
      expect(captions()?.textContent).toContain(user);
      expect(captions()?.textContent).toContain('Qwen');
      expect(
        captions()?.querySelector(`[aria-label="${user}"]`)?.textContent,
      ).toBe('Hello');
      expect(
        captions()?.querySelector('[aria-label="Qwen"]')?.textContent,
      ).toBe('Hi');
    },
  );

  it('toggles plain text independently of task status and call controls', () => {
    render({
      transcript: '<b>hello</b>',
      caption: '<img>',
      statusText: 'Scanning',
    });
    const button = toggle();
    expect(
      button.previousElementSibling?.matches('[data-live-mute-output]'),
    ).toBe(true);
    expect(button.nextElementSibling?.matches('[data-live-hangup]')).toBe(true);
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(document.body.textContent).not.toContain('hello');
    expect(document.body.textContent).not.toContain('<img>');
    act(() => {
      button.focus();
      button.click();
    });
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(captions()?.closest('[aria-live="polite"]')).toBeTruthy();
    expect(captions()?.textContent).toContain('<b>hello</b>');
    expect(captions()?.textContent).toContain('<img>');
    expect(captions()?.querySelector('b, img')).toBeNull();
    expect(document.body.textContent).toContain('Scanning');
    act(() => button.click());
    expect(captions()).toBeNull();
    expect(document.body.textContent).not.toContain('hello');
    expect(live.setMute).not.toHaveBeenCalled();
    expect(live.stop).not.toHaveBeenCalled();
  });

  it('replaces each side from the latest status and leaves no blank rows', () => {
    render({});
    const regions = [...document.querySelectorAll('[aria-live="polite"]')];
    act(() => toggle().click());
    expect(captions()).toBeNull();
    render({ transcript: 'First', caption: 'Reply' });
    expect(regions).toContain(captions()?.closest('[aria-live="polite"]'));
    expect(captions()?.textContent).toContain('Reply');
    render({ state: 'thinking', transcript: 'Second', caption: '  ' });
    expect(captions()?.textContent).toContain('Second');
    expect(captions()?.textContent).not.toContain('First');
    expect(captions()?.textContent).not.toContain('Qwen');
    const longReply = 'x'.repeat(8192);
    render({ state: 'speaking', caption: longReply });
    expect(captions()?.textContent).not.toContain('You');
    expect(captions()?.textContent).toContain(longReply);
    render({ transcript: ' \n ', caption: '' });
    expect(captions()).toBeNull();
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps the preference across dismissal but not a direct call change', () => {
    render({ transcript: 'First call' });
    act(() => toggle().click());
    render({ transcript: 'First call' }, false);
    expect(captions()).toBeNull();
    render({ caption: 'Updated while closed' });
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(captions()?.textContent).toContain('Updated while closed');
    render({ callId: 'second', transcript: 'Second call' });
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(captions()).toBeNull();
    render({ callId: 'first', caption: 'Late status' });
    expect(captions()).toBeNull();
    render({ callId: 'second', transcript: 'Second call' });
    act(() => toggle().click());
    expect(captions()?.textContent).toContain('Second call');
    expect(captions()?.textContent).not.toContain('Updated while closed');
  });

  it('resets on idle even when the host omits call IDs', () => {
    render({ callId: undefined, transcript: 'Old' });
    act(() => toggle().click());
    expect(captions()?.textContent).toContain('Old');
    render({ state: 'idle', callId: undefined, transcript: 'Old' });
    expect(toggle()).toBeNull();
    expect(captions()).toBeNull();
    render({ callId: undefined });
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
  });
});
