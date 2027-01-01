// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../transcriptRenderMode';
import { AssistantMessage } from '../components/messages/AssistantMessage';
import { ReadAloudSettingsRow } from './ReadAloudSettingsRow';
import { ReadAloudButton as TranscriptReadAloudButton } from './ReadAloudButton.transcript-stub';
import * as messagesStub from './messages.transcript-stub';
import {
  READ_ALOUD_STORAGE_KEY,
  getReadAloudSnapshot,
  readAloudPlaybackId,
  resetReadAloudControllerForTest,
  setReadAloudLocalOnly,
  setReadAloudRate,
  setReadAloudVoiceURI,
  toggleReadAloud,
  useReadAloudTranscriptTeardown,
} from './read-aloud-controller';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
  };
});

class MockUtterance {
  text: string;
  lang = '';
  rate = 1;
  voice: SpeechSynthesisVoice | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: SpeechSynthesisErrorEvent) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

interface MockSpeechHarness {
  utterances: MockUtterance[];
  cancel: ReturnType<typeof vi.fn>;
  speak: ReturnType<typeof vi.fn>;
  setVoices(next: SpeechSynthesisVoice[]): void;
  fireVoicesChanged(): void;
}

function makeVoice(
  voiceURI: string,
  name: string,
  lang: string,
  localService: boolean,
  isDefault = false,
): SpeechSynthesisVoice {
  return {
    voiceURI,
    name,
    lang,
    localService,
    default: isDefault,
  };
}

function installMockSpeechSynthesis(
  initialVoices: SpeechSynthesisVoice[],
): MockSpeechHarness {
  let voices = [...initialVoices];
  const utterances: MockUtterance[] = [];
  const listeners = new Map<string, Set<EventListener>>();
  let activeUtterance: MockUtterance | null = null;

  const synth = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices: vi.fn(() => voices),
    speak: vi.fn((utterance: MockUtterance) => {
      synth.speaking = true;
      activeUtterance = utterance;
      utterances.push(utterance);
    }),
    cancel: vi.fn(() => {
      const canceled = activeUtterance;
      activeUtterance = null;
      synth.speaking = false;
      synth.pending = false;
      if (canceled) {
        queueMicrotask(() => {
          canceled.onerror?.({
            error: 'canceled',
          } as SpeechSynthesisErrorEvent);
        });
      }
    }),
    pause: vi.fn(),
    resume: vi.fn(),
    addEventListener: vi.fn((type: string, cb: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb);
    }),
    dispatchEvent: vi.fn(() => true),
    onvoiceschanged: null,
  };

  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    writable: true,
    value: synth,
  });
  Object.defineProperty(window, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: MockUtterance,
  });

  return {
    utterances,
    cancel: synth.cancel,
    speak: synth.speak,
    setVoices(next) {
      voices = [...next];
    },
    fireVoicesChanged() {
      const event = new Event('voiceschanged');
      for (const cb of listeners.get('voiceschanged') ?? []) {
        cb(event);
      }
    },
  };
}

function uninstallMockSpeechSynthesis(): void {
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  Object.defineProperty(window, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function render(
  node: ReactNode,
  options: {
    language?: 'en' | 'zh-CN' | 'ru';
    renderMode?: TranscriptRenderMode;
  } = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={options.language ?? 'en'}>
        <TranscriptRenderModeProvider
          value={options.renderMode ?? 'interactive'}
        >
          <TranscriptDocumentExpandedProvider value={true}>
            {node}
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  resetReadAloudControllerForTest();
  uninstallMockSpeechSynthesis();
  window.localStorage.removeItem(READ_ALOUD_STORAGE_KEY);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AssistantMessage ReadAloudButton', () => {
  it('hides the button when speechSynthesis is unavailable or in document mode', () => {
    uninstallMockSpeechSynthesis();
    const unsupported = render(
      <AssistantMessage content="Hello world" showFooterActions />,
    );
    expect(
      unsupported.querySelector('button[aria-label="Read aloud"]'),
    ).toBeNull();

    installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);
    resetReadAloudControllerForTest();
    const docMode = render(
      <AssistantMessage content="Hello world" showFooterActions />,
      { renderMode: 'document' },
    );
    expect(docMode.querySelector('button[aria-label="Read aloud"]')).toBeNull();
  });

  it('reads cleaned assistant text aloud with a local voice and stops on second click', () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('remote-en', 'Google US English', 'en-US', false, true),
      makeVoice('local-en', 'Samantha', 'en-US', true, false),
    ]);

    const container = render(
      <AssistantMessage
        content={'## Plan\n\nRun **checks**.\n\n```ts\nconst x = 1;\n```'}
        showFooterActions
      />,
    );

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-pressed')).toBe('false');

    act(() => {
      button!.click();
    });

    expect(harness.speak).toHaveBeenCalledTimes(1);
    expect(harness.utterances[0]?.text).toBe('Plan');
    expect(harness.utterances[0]?.voice?.voiceURI).toBe('local-en');
    expect(harness.utterances[0]?.voice?.localService).toBe(true);
    expect(button?.getAttribute('aria-label')).toBe('Stop reading');
    expect(button?.getAttribute('aria-pressed')).toBe('true');
    expect(button?.getAttribute('data-read-aloud-active')).toBe('true');

    // Finish first chunk -> automatically queues second chunk.
    act(() => {
      harness.utterances[0]?.onend?.();
    });
    expect(harness.utterances).toHaveLength(2);
    expect(harness.utterances[1]?.text).toBe('Run checks.');

    // Finish final chunk -> resets button to idle.
    act(() => {
      harness.utterances[1]?.onend?.();
    });
    expect(button?.getAttribute('aria-label')).toBe('Read aloud');
    expect(button?.getAttribute('aria-pressed')).toBe('false');

    // Start again and stop manually.
    act(() => {
      button!.click();
    });
    expect(button?.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      button!.click();
    });
    expect(harness.cancel).toHaveBeenCalled();
    expect(button?.getAttribute('aria-pressed')).toBe('false');
  });

  it('switches active playback cleanly from one assistant message to another', async () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);

    const container = render(
      <>
        <AssistantMessage content="First answer." showFooterActions />
        <AssistantMessage content="Second answer." showFooterActions />
      </>,
    );

    const buttons = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );
    expect(buttons).toHaveLength(2);

    act(() => {
      buttons[0]!.click();
    });
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(buttons[1]?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      buttons[1]!.click();
      // Flush the async `canceled` error from message A's aborted utterance so
      // stale-token guards are exercised against real engine event ordering.
      await Promise.resolve();
    });
    expect(harness.cancel).toHaveBeenCalled();
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(buttons[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(getReadAloudSnapshot().activeId).not.toBeNull();
    expect(harness.utterances.at(-1)?.text).toBe('Second answer.');
  });

  it('fails closed without speaking when localOnly is enabled and only remote voices exist', () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('remote-en', 'Google US English', 'en-US', false, true),
    ]);

    const container = render(
      <AssistantMessage content="Confidential answer." showFooterActions />,
    );

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );
    act(() => {
      button!.click();
    });

    expect(harness.speak).not.toHaveBeenCalled();
    expect(button?.getAttribute('aria-pressed')).toBe('false');
    const notice = container.querySelector('[data-read-aloud-error]');
    expect(notice?.getAttribute('data-read-aloud-error')).toBe(
      'no-local-voice',
    );
    expect(notice?.textContent).toContain('No local/offline voice');

    // Disabling localOnly allows remote voice and persists to localStorage.
    act(() => {
      setReadAloudLocalOnly(false);
    });
    act(() => {
      button!.click();
    });
    expect(harness.speak).toHaveBeenCalledTimes(1);
    expect(harness.utterances[0]?.voice?.voiceURI).toBe('remote-en');

    // Re-enabling localOnly while remote voice is active stops playback immediately.
    act(() => {
      setReadAloudLocalOnly(true);
    });
    expect(harness.cancel).toHaveBeenCalled();
    expect(button?.getAttribute('aria-pressed')).toBe('false');
  });

  it('waits for voiceschanged when getVoices() is initially empty', async () => {
    const harness = installMockSpeechSynthesis([]);
    const container = render(
      <AssistantMessage content="Привет мир." showFooterActions />,
      { language: 'ru' },
    );

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Прочитать вслух"]',
    );
    expect(button).not.toBeNull();

    act(() => {
      button!.click();
    });
    expect(harness.speak).not.toHaveBeenCalled();

    await act(async () => {
      harness.setVoices([
        makeVoice('local-ru', 'Milena', 'ru-RU', true, false),
      ]);
      harness.fireVoicesChanged();
      await Promise.resolve();
    });

    expect(harness.speak).toHaveBeenCalledTimes(1);
    expect(harness.utterances[0]?.voice?.voiceURI).toBe('local-ru');
    expect(harness.utterances[0]?.text).toBe('Привет мир.');
  });

  it('stops playback on the pagehide teardown', () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);
    const container = render(
      <AssistantMessage
        messageId="msg-long"
        content="Long reply."
        showFooterActions
      />,
    );
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );
    act(() => {
      button!.click();
    });
    expect(harness.speak).toHaveBeenCalledTimes(1);
    expect(getReadAloudSnapshot().activeId).toBe('msg-long');

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(harness.cancel).toHaveBeenCalled();
    expect(getReadAloudSnapshot().activeId).toBeNull();
  });

  it('keeps playback when the reading row unmounts and re-attaches on remount', () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);
    let setFirstVisible!: (visible: boolean) => void;
    function Transcript() {
      const [firstVisible, setFirst] = useState(true);
      setFirstVisible = setFirst;
      return (
        <>
          {firstVisible && (
            <AssistantMessage
              messageId="msg-first"
              content="First answer."
              showFooterActions
            />
          )}
          <AssistantMessage
            messageId="msg-second"
            content="Second answer."
            showFooterActions
          />
        </>
      );
    }
    const container = render(<Transcript />);
    const buttons = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );
    act(() => {
      buttons[0]!.click();
    });
    expect(harness.speak).toHaveBeenCalledTimes(1);
    expect(getReadAloudSnapshot().activeId).toBe('msg-first');

    // Scrolling the reading row out of the virtual window unmounts only that
    // row; playback must survive.
    act(() => {
      setFirstVisible(false);
    });
    expect(harness.cancel).not.toHaveBeenCalled();
    expect(getReadAloudSnapshot().activeId).toBe('msg-first');

    // The row scrolls back in: the new button re-attaches to the same playback.
    act(() => {
      setFirstVisible(true);
    });
    const remounted = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Stop reading"]',
    );
    expect(remounted).toHaveLength(1);
    expect(remounted[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(harness.cancel).not.toHaveBeenCalled();
  });

  it('stops playback when the session teardown runs or the reading message is removed', async () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);
    let update!: (next: { sessionKey: string; ids: string[] }) => void;
    function Session() {
      const [state, setState] = useState({
        sessionKey: 'session-1',
        ids: ['msg-first'],
      });
      update = setState;
      useReadAloudTranscriptTeardown(
        state.sessionKey,
        state.ids.map((id) => ({ id })),
      );
      return null;
    }
    render(<Session />);
    const firstSessionId = readAloudPlaybackId('session-1', 'msg-first');

    await act(async () => {
      await toggleReadAloud(firstSessionId, 'First answer.');
    });
    expect(harness.speak).toHaveBeenCalledTimes(1);
    expect(getReadAloudSnapshot().activeId).toBe(firstSessionId);

    // The message being read is removed from the transcript.
    act(() => {
      update({ sessionKey: 'session-1', ids: [] });
    });
    expect(harness.cancel).toHaveBeenCalledTimes(1);
    expect(getReadAloudSnapshot().activeId).toBeNull();

    // Restart with the message back in the transcript, then switch/close the
    // session: the session boundary tears down.
    act(() => {
      update({ sessionKey: 'session-1', ids: ['msg-first'] });
    });
    await act(async () => {
      await toggleReadAloud(firstSessionId, 'First answer.');
    });
    expect(getReadAloudSnapshot().activeId).toBe(firstSessionId);
    act(() => {
      update({ sessionKey: 'session-2', ids: ['msg-first'] });
    });
    expect(harness.cancel).toHaveBeenCalledTimes(2);
    expect(getReadAloudSnapshot().activeId).toBeNull();

    // Restart with the message present, then unmount the transcript (session
    // closed): teardown stops it.
    const secondSessionId = readAloudPlaybackId('session-2', 'msg-first');
    await act(async () => {
      await toggleReadAloud(secondSessionId, 'First answer.');
    });
    expect(getReadAloudSnapshot().activeId).toBe(secondSessionId);
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
    expect(harness.cancel).toHaveBeenCalledTimes(3);
    expect(getReadAloudSnapshot().activeId).toBeNull();
  });

  it('keys playback by transcript so a sibling pane cannot claim or stop the same message id', () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);
    let updateSibling!: (next: {
      sessionKey: string;
      mounted: boolean;
    }) => void;
    function SiblingPane() {
      const [state, setState] = useState({
        sessionKey: 'session-2',
        mounted: true,
      });
      updateSibling = setState;
      useReadAloudTranscriptTeardown(
        state.sessionKey,
        state.mounted ? [{ id: 'assistant-4' }] : [],
      );
      return state.mounted ? (
        <AssistantMessage
          sessionKey={state.sessionKey}
          messageId="assistant-4"
          content="Sibling answer."
          showFooterActions
        />
      ) : null;
    }
    const container = render(
      <>
        <AssistantMessage
          sessionKey="session-1"
          messageId="assistant-4"
          content="Primary answer."
          showFooterActions
        />
        <SiblingPane />
      </>,
    );
    const readButtons = () => [
      ...container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Read aloud"]',
      ),
    ];
    const stopButtons = () => [
      ...container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Stop reading"]',
      ),
    ];

    act(() => {
      readButtons()[0]!.click();
    });
    expect(harness.speak).toHaveBeenCalledTimes(1);
    const ownedId = readAloudPlaybackId('session-1', 'assistant-4');
    expect(getReadAloudSnapshot().activeId).toBe(ownedId);
    // Only the pane whose transcript owns the message shows Stop reading.
    expect(stopButtons()).toHaveLength(1);
    expect(readButtons()).toHaveLength(1);

    // The sibling pane holds the same per-session message id under a different
    // transcript key: switching or closing it must not stop the first pane.
    act(() => {
      updateSibling({ sessionKey: 'session-3', mounted: true });
    });
    act(() => {
      updateSibling({ sessionKey: 'session-3', mounted: false });
    });
    expect(harness.cancel).not.toHaveBeenCalled();
    expect(getReadAloudSnapshot().activeId).toBe(ownedId);
  });

  it('resets the button when the engine interrupts the current utterance itself', () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);
    const container = render(
      <AssistantMessage content="Long reply." showFooterActions />,
    );
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );
    act(() => {
      button!.click();
    });
    expect(button?.getAttribute('aria-pressed')).toBe('true');

    // The engine ended playback on its own, so playbackToken is still current.
    act(() => {
      harness.utterances[0]?.onerror?.({
        error: 'interrupted',
      } as SpeechSynthesisErrorEvent);
    });

    expect(button?.getAttribute('aria-label')).toBe('Read aloud');
    expect(button?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('[data-read-aloud-error]')).toBeNull();

    // The next click starts playback again instead of only clearing stale state.
    act(() => {
      button!.click();
    });
    expect(harness.speak).toHaveBeenCalledTimes(2);
    expect(button?.getAttribute('aria-pressed')).toBe('true');
  });

  it('adopts local-only restored in another tab and stops active remote playback', () => {
    const harness = installMockSpeechSynthesis([
      makeVoice('remote-en', 'Google US English', 'en-US', false, true),
    ]);
    const container = render(
      <AssistantMessage content="Confidential answer." showFooterActions />,
    );
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );
    act(() => {
      setReadAloudLocalOnly(false);
      button!.click();
    });
    expect(harness.utterances[0]?.voice?.voiceURI).toBe('remote-en');
    expect(button?.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      window.localStorage.setItem(
        READ_ALOUD_STORAGE_KEY,
        JSON.stringify({ localOnly: true, voiceURI: '', rate: 1 }),
      );
      window.dispatchEvent(
        new StorageEvent('storage', { key: READ_ALOUD_STORAGE_KEY }),
      );
    });

    expect(harness.cancel).toHaveBeenCalled();
    expect(button?.getAttribute('aria-pressed')).toBe('false');
    expect(getReadAloudSnapshot().preferences.localOnly).toBe(true);
  });

  it('re-arms the error auto-dismiss timer when the same error repeats', () => {
    vi.useFakeTimers();
    installMockSpeechSynthesis([
      makeVoice('remote-en', 'Google US English', 'en-US', false, true),
    ]);
    const container = render(
      <AssistantMessage content="Confidential answer." showFooterActions />,
    );
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Read aloud"]',
    );

    act(() => {
      button!.click();
    });
    expect(container.querySelector('[data-read-aloud-error]')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    act(() => {
      button!.click();
    });
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    // Still visible 6.5 s after the first click because the second click reset
    // the 6 s dismiss timer.
    expect(container.querySelector('[data-read-aloud-error]')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(4_500);
    });
    expect(container.querySelector('[data-read-aloud-error]')).toBeNull();
  });

  it('pins AssistantMessage footer visibility rules for active and error states', () => {
    const cssPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../components/messages/AssistantMessage.module.css',
    );
    const css = readFileSync(cssPath, 'utf8');
    const opacityRule = css.match(/[^{}]*\{\s*opacity:\s*1;\s*\}/);
    expect(opacityRule?.[0]).toContain(
      ".messageFooter:has([data-read-aloud-active='true'])",
    );
    expect(opacityRule?.[0]).toContain(
      '.messageFooter:has([data-read-aloud-error])',
    );
  });
});

describe('ReadAloudSettingsRow & persistence', () => {
  it('renders local-only toggle with accessible hint, voice status, and persists rate and voiceURI', () => {
    installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
      makeVoice('remote-en', 'Google US English', 'en-US', false, false),
    ]);

    const container = render(<ReadAloudSettingsRow />);
    expect(container.textContent).toContain('Read aloud');
    expect(container.textContent).toContain(
      'Saved for this browser site only.',
    );
    expect(container.textContent).toContain('1 local voice available.');

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Local / offline voices only"]',
    );
    expect(toggle?.getAttribute('aria-checked')).toBe('true');

    const describedById = toggle?.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const hintEl = describedById
      ? document.getElementById(describedById)
      : null;
    expect(hintEl?.textContent).toContain(
      'Keep text on this device by using only local system voices.',
    );

    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-checked')).toBe('false');

    act(() => {
      setReadAloudRate(1.5);
      setReadAloudVoiceURI('local-en');
    });

    const saved = JSON.parse(
      window.localStorage.getItem(READ_ALOUD_STORAGE_KEY) ?? '{}',
    );
    expect(saved).toEqual({
      localOnly: false,
      voiceURI: 'local-en',
      rate: 1.5,
    });
  });

  it('preserves a pinned remote voiceURI across toggling local-only on and off', () => {
    installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, false),
      makeVoice('remote-en', 'Google US English', 'en-US', false, true),
    ]);

    act(() => {
      setReadAloudLocalOnly(false);
      setReadAloudVoiceURI('remote-en');
    });
    expect(getReadAloudSnapshot().preferences.voiceURI).toBe('remote-en');

    act(() => {
      setReadAloudLocalOnly(true);
    });
    expect(getReadAloudSnapshot().preferences).toMatchObject({
      localOnly: true,
      voiceURI: 'remote-en',
    });

    act(() => {
      setReadAloudLocalOnly(false);
    });
    expect(getReadAloudSnapshot().preferences).toMatchObject({
      localOnly: false,
      voiceURI: 'remote-en',
    });
    expect(
      JSON.parse(window.localStorage.getItem(READ_ALOUD_STORAGE_KEY) ?? '{}')
        .voiceURI,
    ).toBe('remote-en');
  });

  it('omits the saved-to-site claim when storage is unavailable', () => {
    installMockSpeechSynthesis([
      makeVoice('local-en', 'Samantha', 'en-US', true, true),
    ]);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });

    const container = render(<ReadAloudSettingsRow />);
    expect(container.textContent).toContain(
      'Preference applies to this session only.',
    );
    expect(container.textContent).not.toContain(
      'Saved for this browser site only.',
    );
  });

  it('keeps transcript stubs empty for exported HTML documents', () => {
    expect(TranscriptReadAloudButton({ content: 'hello' })).toBeNull();
    expect(messagesStub.READ_ALOUD_MESSAGES_EN).toEqual({});
    expect(messagesStub.READ_ALOUD_MESSAGES_ZH).toEqual({});
    expect(messagesStub.READ_ALOUD_MESSAGES_ZH_TW).toEqual({});
    expect(messagesStub.READ_ALOUD_MESSAGES_RU).toEqual({});
    expect(messagesStub.READ_ALOUD_MESSAGES_AR).toEqual({});
    expect(messagesStub.READ_ALOUD_MESSAGES_JA).toEqual({});
  });
});
