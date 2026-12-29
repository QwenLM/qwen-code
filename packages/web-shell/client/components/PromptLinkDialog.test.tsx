/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PromptLinkContext } from '../config/standalone';
import type { EditorHandle } from '../hooks/useComposerCore';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import type { PromptLinkDraftAttribution } from '../hooks/use-prompt-link-attribution';
import type { ParsedPromptLink } from '../utils/prompt-link';
import type { PromptLinkTransport } from '../utils/prompt-link-transport';
import { PromptLinkDialog } from './PromptLinkDialog';

let root: Root;
const dismiss = vi.fn();
const setText = vi.fn();
const getText = vi.fn(() => '');
const saveCurrentDraftToHistory = vi.fn();
const isShellMode = vi.fn(() => false);
const hasAttachments = vi.fn(() => false);
const editor = {
  current: {
    setText,
    getText,
    saveCurrentDraftToHistory,
    isShellMode,
    hasAttachments,
  } as unknown as EditorHandle,
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  getText.mockReturnValue('');
  isShellMode.mockReturnValue(false);
  hasAttachments.mockReturnValue(false);
  root = createRoot(document.createElement('div'));
});

afterEach(() => act(() => root.unmount()));

function renderLink(
  link: ParsedPromptLink | null,
  opts: {
    sessionId?: string;
    cwd?: string;
    workspaceId?: string;
    ready?: boolean;
    language?: WebShellLanguage;
    getCurrentSourceVersion?: () => number;
    transport?: PromptLinkTransport;
    onAppliedTrackedLink?: (attribution: PromptLinkDraftAttribution) => void;
    onClearTrackedAttribution?: () => void;
  } = {},
) {
  const sessionId = 'sessionId' in opts ? opts.sessionId : 's';
  const cwd = 'cwd' in opts ? opts.cwd : '/one';
  const workspaceId = 'workspaceId' in opts ? opts.workspaceId : 'ws-1';
  const ready = opts.ready ?? true;
  const language = opts.language ?? 'zh-CN';
  const getCurrentSourceVersion = opts.getCurrentSourceVersion ?? (() => 1);
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <PromptLinkContext.Provider value={link ? { link, dismiss } : null}>
          <PromptLinkDialog
            editor={editor}
            sessionId={sessionId}
            cwd={cwd}
            workspaceId={workspaceId}
            version={1}
            getCurrentSourceVersion={getCurrentSourceVersion}
            ready={ready}
            transport={opts.transport}
            onAppliedTrackedLink={opts.onAppliedTrackedLink}
            onClearTrackedAttribution={opts.onClearTrackedAttribution}
          />
        </PromptLinkContext.Provider>
      </I18nProvider>,
    ),
  );
}

function show(
  opts: {
    sessionId?: string;
    cwd?: string;
    workspaceId?: string;
    ready?: boolean;
    language?: WebShellLanguage;
    link?: ParsedPromptLink;
  } = {},
) {
  const link = opts.link ?? { sessionId: 's', text: 'hello', removed: 1 };
  renderLink(link, opts);
}

function click(text: string) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === text,
  );
  expect(button).toBeDefined();
  act(() => button!.click());
}

it('waits for readiness and only applies cleaned text after confirmation', () => {
  show({ ready: false });
  expect(document.querySelector('dialog,[role="dialog"]')).toBeNull();
  show();
  expect(document.body.textContent).toContain('已移除隐藏字符数： 1');
  expect(document.body.textContent).toContain('请先阅读再填入草稿');
  expect(document.body.textContent).toContain('/one · s');
  expect(setText).not.toHaveBeenCalled();
  click('用作草稿');
  expect(saveCurrentDraftToHistory).not.toHaveBeenCalled();
  expect(setText).toHaveBeenCalledWith('hello', { isolateHistory: true });
  expect(dismiss).toHaveBeenCalledOnce();
});

it('warns before replacing an existing draft and saves the old draft to history', () => {
  getText.mockReturnValue('existing draft');
  show({ language: 'en' });
  expect(document.body.textContent).toContain(
    'Confirming replaces your current draft without sending it.',
  );
  expect(
    Array.from(document.querySelectorAll('button')).some(
      (b) => b.textContent === 'Cancel',
    ),
  ).toBe(true);
  click('Use as draft');
  expect(saveCurrentDraftToHistory).toHaveBeenCalledOnce();
  expect(setText).toHaveBeenCalledWith('hello', { isolateHistory: true });
  expect(saveCurrentDraftToHistory.mock.invocationCallOrder[0]).toBeLessThan(
    setText.mock.invocationCallOrder[0],
  );
});

it('aborts the apply when the composer source changes before confirmation', () => {
  let currentSourceVersion = 1;
  getText.mockReturnValue('existing draft');
  renderLink(
    { sessionId: 's', text: 'hello', removed: 0 },
    { language: 'en', getCurrentSourceVersion: () => currentSourceVersion },
  );
  currentSourceVersion = 2;
  click('Use as draft');
  expect(saveCurrentDraftToHistory).not.toHaveBeenCalled();
  expect(setText).not.toHaveBeenCalled();
});

it('surfaces hidden-character alerts even when the prompt is rejected', () => {
  show({
    language: 'en',
    link: { sessionId: 's', text: '', removed: 2 },
  });
  expect(document.body.textContent).toContain('Hidden characters removed: 2');
  expect(document.body.textContent).toContain('Invalid prompt');
  expect(
    Array.from(document.querySelectorAll('button')).some(
      (b) => b.textContent === 'Close',
    ),
  ).toBe(true);
});

it('waits for requested workspaceId before opening', () => {
  const link: ParsedPromptLink = {
    sessionId: undefined,
    workspaceId: 'ws-2',
    text: 'hello',
    removed: 0,
  };
  show({ sessionId: undefined, workspaceId: 'ws-1', cwd: '/one', link });
  expect(document.querySelector('dialog,[role="dialog"]')).toBeNull();
  expect(dismiss).not.toHaveBeenCalled();
  show({ sessionId: undefined, workspaceId: 'ws-2', cwd: '/two', link });
  expect(document.body.textContent).toContain('/two');
});

it.each([
  ['s', '/two', 'ws-1'],
  ['other', '/one', 'ws-1'],
  ['s', '/one', 'ws-2'],
])('drops a pending preview on target change %s %s %s', (id, cwd, wsId) => {
  const link: ParsedPromptLink = { sessionId: 's', text: 'hello', removed: 1 };
  show({ link });
  show({ sessionId: id, cwd, workspaceId: wsId, link });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain('hello');
  expect(setText).not.toHaveBeenCalled();
});

it('re-captures draft state for a new link after a prior dialog', () => {
  const first: ParsedPromptLink = { sessionId: 's', text: 'first', removed: 0 };
  const second: ParsedPromptLink = {
    sessionId: 's',
    text: 'second',
    removed: 0,
  };
  show({ language: 'en', link: first });
  expect(document.body.textContent).toContain(
    'Review it before adding to your draft',
  );
  click('Use as draft');
  renderLink(null, { language: 'en' });
  getText.mockReturnValue('first draft');
  dismiss.mockClear();
  show({ language: 'en', link: second });
  expect(document.body.textContent).toContain(
    'Confirming replaces your current draft without sending it.',
  );
  expect(document.body.textContent).not.toContain(
    'Review it before adding to your draft',
  );
  expect(document.body.textContent).toContain('second');
});

it('re-captures draft state when a new link replaces an active pending link', () => {
  const first: ParsedPromptLink = { sessionId: 's', text: 'first', removed: 0 };
  const second: ParsedPromptLink = {
    sessionId: 's',
    text: 'second',
    removed: 0,
  };
  show({ language: 'en', link: first });
  getText.mockReturnValue('existing draft');
  show({ language: 'en', link: second });
  expect(document.body.textContent).toContain(
    'Confirming replaces your current draft without sending it.',
  );
  expect(document.body.textContent).toContain('second');
});

it('opens a new link on the current target after a prior dialog was cancelled', () => {
  const first: ParsedPromptLink = {
    sessionId: undefined,
    text: 'first',
    removed: 0,
  };
  show({ sessionId: undefined, link: first });
  click('取消');
  renderLink(null, { sessionId: undefined });
  dismiss.mockClear();
  const second: ParsedPromptLink = {
    sessionId: undefined,
    text: 'second',
    removed: 0,
  };
  show({
    sessionId: undefined,
    cwd: '/two',
    workspaceId: 'ws-2',
    link: second,
  });
  expect(dismiss).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('second');
});

it.each([isShellMode, hasAttachments])(
  'checks editor safety again on confirmation',
  (guard) => {
    show();
    guard.mockReturnValueOnce(true);
    click('用作草稿');
    expect(setText).not.toHaveBeenCalled();
  },
);

it('fetches tracked link, sanitizes hidden chars, records opened/applied, and arms send attribution', async () => {
  const recordEvent = vi.fn(async () => ({ recorded: true as const }));
  const transport: PromptLinkTransport = {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(async () => ({
      link: {
        id: 'trackedLinkId123456',
        text: 'Review\u200B PR now',
        workspaceId: 'ws-1',
        createdAt: 1000,
        sentCount: 0,
        createdBy: {
          kind: 'oauth',
          providerId: 'github',
          subject: '1',
          displayName: 'alice',
        },
      },
    })),
    recordEvent,
    revoke: vi.fn(),
    remove: vi.fn(),
  };
  const onAppliedTrackedLink = vi.fn();
  const link: ParsedPromptLink = {
    sessionId: undefined,
    workspaceId: 'ws-1',
    text: '',
    removed: 0,
    linkId: 'trackedLinkId123456',
  };

  renderLink(link, {
    sessionId: undefined,
    cwd: '/one',
    workspaceId: 'ws-1',
    transport,
    onAppliedTrackedLink,
  });
  await act(async () => {
    await Promise.resolve();
  });

  expect(document.body.textContent).toContain('Review PR now');
  expect(document.body.textContent).toContain('alice');
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
    '1',
  );
  expect(recordEvent).toHaveBeenCalledWith('trackedLinkId123456', {
    kind: 'opened',
    workspaceId: 'ws-1',
  });

  click('用作草稿');
  expect(setText).toHaveBeenCalledWith(
    'Review PR now',
    expect.objectContaining({
      isolateHistory: true,
      fillToken: expect.any(String),
    }),
  );
  expect(recordEvent).toHaveBeenCalledWith('trackedLinkId123456', {
    kind: 'applied',
    workspaceId: 'ws-1',
  });
  expect(onAppliedTrackedLink).toHaveBeenCalledWith({
    linkId: 'trackedLinkId123456',
    appliedText: 'Review PR now',
    fillToken: expect.any(String),
    sourceVersion: 1,
    sessionId: undefined,
    cwd: '/one',
  });
});

it('captures the existing draft before applying a tracked link', async () => {
  getText.mockReturnValue('Existing draft to replace');
  const onAppliedTrackedLink = vi.fn();
  const transport: PromptLinkTransport = {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(async () => ({
      link: {
        id: 'trackedLinkWithDraft123',
        text: 'Link replaces draft',
        workspaceId: 'ws-1',
        createdAt: 1000,
        sentCount: 0,
        createdBy: { kind: 'local' },
      },
    })),
    recordEvent: vi.fn(async () => ({ recorded: true as const })),
    revoke: vi.fn(),
    remove: vi.fn(),
  };
  renderLink(
    {
      sessionId: undefined,
      workspaceId: 'ws-1',
      text: '',
      removed: 0,
      linkId: 'trackedLinkWithDraft123',
    },
    {
      sessionId: undefined,
      transport,
      onAppliedTrackedLink,
    },
  );
  await act(async () => {
    await Promise.resolve();
  });
  click('用作草稿');
  expect(saveCurrentDraftToHistory).toHaveBeenCalledTimes(1);
  expect(onAppliedTrackedLink).toHaveBeenCalledWith(
    expect.objectContaining({
      appliedText: 'Link replaces draft',
      fillToken: expect.any(String),
    }),
  );
});

it('shows revoked error without apply button and records dismissed on cancel', async () => {
  const recordEvent = vi.fn(async () => ({ recorded: true as const }));
  const transport: PromptLinkTransport = {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(async () => {
      throw { status: 410, body: { code: 'prompt_link_revoked' } };
    }),
    recordEvent,
    revoke: vi.fn(),
    remove: vi.fn(),
  };
  renderLink(
    {
      sessionId: undefined,
      workspaceId: 'ws-1',
      text: '',
      removed: 0,
      linkId: 'revokedLinkId123456',
    },
    { sessionId: undefined, transport },
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(document.body.textContent).toContain('撤回');
  expect(
    Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === '用作草稿',
    ),
  ).toBeUndefined();
  expect(recordEvent).not.toHaveBeenCalled();

  // Active link cancel reports dismissed.
  const activeTransport: PromptLinkTransport = {
    ...transport,
    get: vi.fn(async () => ({
      link: {
        id: 'cancelLinkId1234567',
        text: 'Hello',
        createdAt: 1000,
        sentCount: 0,
        createdBy: { kind: 'local' },
      },
    })),
  };
  renderLink(
    {
      sessionId: undefined,
      workspaceId: 'ws-1',
      text: '',
      removed: 0,
      linkId: 'cancelLinkId1234567',
    },
    { sessionId: undefined, transport: activeTransport },
  );
  await act(async () => {
    await Promise.resolve();
  });
  click('取消');
  expect(recordEvent).toHaveBeenCalledWith('cancelLinkId1234567', {
    kind: 'dismissed',
    workspaceId: 'ws-1',
  });
});

it('clears tracked attribution when an inline prompt link is confirmed, but not on cancel or tracked apply', async () => {
  const onClearTrackedAttribution = vi.fn();
  const onAppliedTrackedLink = vi.fn();

  // Cancelling an inline link leaves any existing tracked attribution untouched.
  renderLink(
    {
      sessionId: undefined,
      workspaceId: 'ws-1',
      text: 'Inline draft',
      removed: 0,
    },
    {
      sessionId: undefined,
      onAppliedTrackedLink,
      onClearTrackedAttribution,
    },
  );
  click('取消');
  expect(onClearTrackedAttribution).not.toHaveBeenCalled();

  // Confirming an inline link clears any previously armed tracked attribution.
  renderLink(
    {
      sessionId: undefined,
      workspaceId: 'ws-1',
      text: 'Inline draft 2',
      removed: 0,
    },
    {
      sessionId: undefined,
      onAppliedTrackedLink,
      onClearTrackedAttribution,
    },
  );
  click('用作草稿');
  expect(setText).toHaveBeenCalledWith('Inline draft 2', {
    isolateHistory: true,
  });
  expect(onClearTrackedAttribution).toHaveBeenCalledTimes(1);
  expect(onAppliedTrackedLink).not.toHaveBeenCalled();

  // Confirming a tracked link arms attribution without calling onClearTrackedAttribution.
  onClearTrackedAttribution.mockClear();
  const transport: PromptLinkTransport = {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(async () => ({
      link: {
        id: 'trackedClearCheck123',
        text: 'Tracked draft',
        workspaceId: 'ws-1',
        createdAt: 1000,
        sentCount: 0,
        createdBy: { kind: 'local' },
      },
    })),
    recordEvent: vi.fn(async () => ({ recorded: true as const })),
    revoke: vi.fn(),
    remove: vi.fn(),
  };
  renderLink(
    {
      sessionId: undefined,
      workspaceId: 'ws-1',
      text: '',
      removed: 0,
      linkId: 'trackedClearCheck123',
    },
    {
      sessionId: undefined,
      transport,
      onAppliedTrackedLink,
      onClearTrackedAttribution,
    },
  );
  await act(async () => {
    await Promise.resolve();
  });
  click('用作草稿');
  expect(onAppliedTrackedLink).toHaveBeenCalledTimes(1);
  expect(onClearTrackedAttribution).not.toHaveBeenCalled();
});
