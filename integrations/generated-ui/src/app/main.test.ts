/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShowResult, parseToolResult } from '../contracts.js';
import type { GeneratedDocument } from '../contracts.js';
import type {
  Capture,
  CaptureResult,
  ViewState,
  ViewStateHost,
} from './controller.js';
import type { UiEffect } from './runtime-contract.js';

const presentation = vi.hoisted(() => ({
  onStatus: undefined as ((state: ViewState) => void) | undefined,
  onDocument: undefined as ((document: GeneratedDocument) => void) | undefined,
  capture: vi.fn<() => CaptureResult>(),
  stateHost: undefined as ViewStateHost | undefined,
  onEffect: undefined as
    | ((effect: UiEffect, capture: Capture) => void)
    | undefined,
  onEvent: undefined as
    | ((event: {
        id: string;
        type: 'input' | 'change' | 'click';
        value: string;
        checked: boolean;
      }) => void)
    | undefined,
}));
vi.mock('./surface.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./surface.js')>();
  return {
    ...actual,
    ViewSurface: class extends actual.ViewSurface {
      constructor(...args: ConstructorParameters<typeof actual.ViewSurface>) {
        super(...args);
        presentation.onEvent = args[1];
      }
    },
  };
});
vi.mock('./controller.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./controller.js')>();
  return {
    ...actual,
    ViewController: class extends actual.ViewController {
      constructor(
        ...args: ConstructorParameters<typeof actual.ViewController>
      ) {
        super(...args);
        presentation.onStatus = args[3];
        presentation.onDocument = args[2];
        presentation.stateHost = args[4];
        presentation.onEffect = args[5];
      }
      override captureSnapshot() {
        return presentation.capture();
      }
    },
  };
});

const bridge = vi.hoisted(() => ({
  events: new Map<string, (value?: unknown) => void>(),
  connect: vi.fn(),
  getHostContext: vi.fn(),
  getHostVersion: vi.fn(),
  getHostCapabilities: vi.fn(),
  sendMessage: vi.fn(),
  updateModelContext: vi.fn(),
  request: vi.fn(),
  downloadFile: vi.fn(),
  onteardown: undefined as (() => Promise<object>) | undefined,
}));
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: class {
    constructor() {
      return {
        ...bridge,
        addEventListener: (name: string, callback: (value?: unknown) => void) =>
          bridge.events.set(name, callback),
        set onteardown(callback: () => Promise<object>) {
          bridge.onteardown = callback;
        },
      };
    }
  },
  applyDocumentTheme: vi.fn(),
  applyHostStyleVariables: vi.fn(),
}));

const input = {
  title: 'Verified capacity',
  summary: 'Four workers provide 100 requests/s.',
  html: '<output id="answer">100</output>',
  css: '',
  javascript: '',
};
const text = (id: string) => document.getElementById(id)!.textContent;
const frame = () => document.getElementById('view') as HTMLIFrameElement;
const hidden = (id: string) => document.getElementById(id)!.hidden;
function present(state: Partial<ViewState>) {
  presentation.onStatus!({
    phase: 'ready',
    viewAvailable: true,
    edited: false,
    rejectedEvents: 0,
    ...state,
  });
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  presentation.onStatus = undefined;
  bridge.events.clear();
  bridge.connect.mockResolvedValue(undefined);
  bridge.getHostContext.mockReturnValue({});
  bridge.getHostVersion.mockReturnValue({ name: 'qwen-code-web-shell' });
  bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
  bridge.sendMessage.mockResolvedValue({});
  bridge.updateModelContext.mockResolvedValue({});
  bridge.request.mockResolvedValue({});
  bridge.downloadFile.mockResolvedValue({});
  presentation.capture.mockReturnValue({ ok: false, reason: 'not-ready' });
  vi.stubGlobal('Worker', undefined);
  document.body.innerHTML = readFileSync('src/app/index.html', 'utf8');
  await import('./main.js');
});

const fixView = () => document.getElementById('fix-view') as HTMLButtonElement;
const continueView = () =>
  document.getElementById('continue-analysis') as HTMLButtonElement;
const messageState = () =>
  document.getElementById('message-status')!.dataset['state'];
const perform = (effect: UiEffect, value = '8') =>
  presentation.onEffect!(effect, capture(value));
const send = (text = 'My RGB values are R=1, G=2, B=3.', value?: string) =>
  perform({ kind: 'send', text }, value);
const failed = (error = 'Script error: ReferenceError: total.') =>
  present({ phase: 'error', viewAvailable: false, error });
const capture = (value = '8'): Capture => ({
  ok: true,
  snapshot: {
    schemaVersion: 1,
    documentId: 'g1-example',
    activationId: 'one',
    inputRevision: 1,
    inputs: { workers: { value, checked: false } },
  },
  rejectedEvents: 0,
});
function ready() {
  presentation.onDocument!(parseToolResult(createShowResult(input)));
  presentation.capture.mockImplementation(() => {
    present({ edited: true });
    return capture();
  });
  present({ edited: true });
}
function deferred() {
  let resolve!: (result: { isError?: boolean }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ isError?: boolean }>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function reconnect(context: Record<string, unknown>) {
  await bridge.onteardown!();
  vi.resetModules();
  bridge.getHostContext.mockReturnValue(context);
  await import('./main.js');
  await vi.waitFor(() => expect(bridge.connect).toHaveBeenCalled());
  await Promise.resolve();
}

async function withContextHost() {
  bridge.getHostCapabilities.mockReturnValue({
    message: { text: {} },
    updateModelContext: { text: {} },
  });
  await reconnect({});
}

describe('keep chatting with the current values', () => {
  it('offers the current values as model context after they change', async () => {
    await withContextHost();
    ready();
    expect(continueView().hidden).toBe(true);
    await vi.waitFor(
      () => expect(bridge.updateModelContext).toHaveBeenCalledTimes(1),
      { timeout: 3000 },
    );
    const [request] = bridge.updateModelContext.mock.calls[0];
    expect(request.content[0].type).toBe('text');
    expect(request.content[0].text).toContain('attached to their message');
    expect(request.content[0].text).toContain('"value": "8"');
    // The capture it made publishes again; unchanged values are not resent.
    present({ edited: true });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(bridge.updateModelContext).toHaveBeenCalledTimes(1);
  });

  it('does not offer context before a value changes', async () => {
    await withContextHost();
    present({});
    presentation.onEvent!({
      id: 'tab',
      type: 'click',
      value: '',
      checked: false,
    });
    present({});
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(bridge.updateModelContext).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not attach values the view just sent, until they change (queued click: %s)',
    async (queuedClick) => {
      await withContextHost();
      const pending = deferred();
      bridge.sendMessage.mockReturnValue(pending.promise);
      ready();
      send();
      if (queuedClick) {
        presentation.capture.mockReturnValue({ ok: false, reason: 'busy' });
        present({ phase: 'running', edited: true });
        await Promise.resolve();
        send();
        presentation.capture.mockReturnValue(capture());
      }
      present({ edited: true });
      pending.resolve({});
      await vi.waitFor(() => expect(messageState()).toBe('accepted'));
      expect(bridge.sendMessage).toHaveBeenCalledOnce();
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(bridge.updateModelContext).not.toHaveBeenCalled();
      presentation.capture.mockReturnValue(capture('9'));
      present({ edited: true });
      await vi.waitFor(
        () => expect(bridge.updateModelContext).toHaveBeenCalledTimes(1),
        { timeout: 3000 },
      );
    },
  );

  it('does not attach delivered values again when a later click is refused', async () => {
    await withContextHost();
    ready();
    send();
    await vi.waitFor(() => expect(messageState()).toBe('accepted'));
    bridge.sendMessage.mockResolvedValue({
      isError: true,
      _meta: { 'qwen-code/message-review': 'failed' },
    });
    send();
    await vi.waitFor(() => expect(text('message-status')).toBe('Not sent.'));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(bridge.updateModelContext).not.toHaveBeenCalled();
  });

  it.each([
    ['another message is pending', 'My rate is 9.'],
    ['it had no visible text', '\u200d'],
  ])('still attaches values of a click when %s', async (_, ignored) => {
    await withContextHost();
    bridge.sendMessage.mockReturnValue(deferred().promise);
    ready();
    if (ignored !== '\u200d') send();
    send(ignored, '9');
    presentation.capture.mockReturnValue(capture('9'));
    present({ edited: true });
    await vi.waitFor(
      () => expect(bridge.updateModelContext).toHaveBeenCalledOnce(),
      { timeout: 3000 },
    );
    expect(
      bridge.updateModelContext.mock.calls[0][0].content[0].text,
    ).toContain('"value": "9"');
  });

  it.each([
    ['not yet attached', 0],
    ['already attached', 1],
  ])('attaches values %s when the message was not sent', async (_, before) => {
    await withContextHost();
    bridge.sendMessage.mockResolvedValue({
      isError: true,
      _meta: { 'qwen-code/message-review': 'failed' },
    });
    ready();
    if (before)
      await vi.waitFor(
        () => expect(bridge.updateModelContext).toHaveBeenCalledOnce(),
        { timeout: 3000 },
      );
    send();
    await vi.waitFor(
      () => expect(bridge.updateModelContext).toHaveBeenCalledTimes(before + 1),
      { timeout: 3000 },
    );
  });

  it('does not offer context to hosts without model context support', async () => {
    ready();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(bridge.updateModelContext).not.toHaveBeenCalled();
  });

  it('offers edited values for review on a message-only host', async () => {
    expect(continueView().hidden).toBe(true);
    ready();
    expect(continueView().hidden).toBe(false);

    presentation.capture.mockReturnValueOnce({ ok: false, reason: 'busy' });
    continueView().click();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    presentation.capture.mockReturnValueOnce(capture('9'));
    present({ edited: true });

    await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledOnce());
    const [request] = bridge.sendMessage.mock.calls[0];
    expect(request.role).toBe('user');
    expect(request.content).toEqual([
      {
        type: 'text',
        text: expect.stringContaining(
          'Continue the analysis using the captured view parameters',
        ),
      },
    ]);
    expect(request.content[0].text).toContain('"value": "9"');
    expect(bridge.updateModelContext).not.toHaveBeenCalled();
  });
});

describe('card frame', () => {
  it('uses the host locale for its own text', async () => {
    await reconnect({ locale: 'zh-CN' });
    expect(text('title')).toBe('交互视图');
    expect(frame().title).toBe('生成的交互内容');
    expect(text('status')).toBe('正在等待完整视图…');
    ready();
    failed();
    expect(text('fix-view')).toBe('请助手修复此视图');
    expect(document.documentElement.lang).toBe('zh-CN');
  });

  it('switches language when the host context changes', async () => {
    present({ phase: 'starting', viewAvailable: false });
    expect(text('status')).toBe('Starting the interactive view…');
    bridge.getHostContext.mockReturnValue({ locale: 'zh-CN' });
    bridge.events.get('hostcontextchanged')!();
    expect(text('status')).toBe('正在启动交互视图…');
  });

  it('shows only the title and the view at rest on the bundled host', async () => {
    await withContextHost();
    presentation.onDocument!(parseToolResult(createShowResult(input)));
    present({ phase: 'starting', viewAvailable: false });
    expect(hidden('status')).toBe(false);
    expect(hidden('summary')).toBe(true);
    for (const phase of ['running', 'ready'] as const) {
      present({ phase, edited: true });
      expect(frame().hidden).toBe(false);
      expect(
        ['status', 'summary', 'notice', 'stopped'].filter((id) => !hidden(id)),
      ).toEqual([]);
      expect(document.querySelector('footer')!.hidden).toBe(true);
    }
    expect(text('title')).toBe(input.title);
    expect(
      [...document.querySelectorAll('button')].filter(
        (button) => !button.closest('[hidden]'),
      ),
    ).toHaveLength(0);
  });

  it('brings the summary back when the view failed', () => {
    ready();
    present({ phase: 'error', error: 'The view exceeded its input limit.' });
    expect(hidden('status')).toBe(false);
    expect(hidden('summary')).toBe(false);
    expect(text('summary')).toBe(input.summary);
  });

  it('localizes the frame’s own failures but not the document’s', async () => {
    await reconnect({ locale: 'zh-CN' });
    ready();
    present({
      phase: 'error',
      viewAvailable: false,
      error: 'The view exceeded its execution time limit.',
    });
    expect(text('status')).toBe('视图超出了执行时间限制。');
    await reconnect({ locale: 'zh-CN' });
    ready();
    present({
      phase: 'error',
      viewAvailable: false,
      error: "Script error: ReferenceError: 'total' is not defined",
    });
    expect(text('status')).toBe(
      "Script error: ReferenceError: 'total' is not defined",
    );
  });

  it('says how to start again when stopped before the view appeared', () => {
    present({ phase: 'stopped', viewAvailable: false });
    expect(document.getElementById('stopped')!.hidden).toBe(true);
    expect(document.getElementById('notice')!.hidden).toBe(false);
    expect(text('notice')).toBe('Reopen the view to start it again.');
  });

  it('overlays a stopped view instead of leaving its controls looking live', () => {
    ready();
    present({ phase: 'stopped', viewAvailable: true });
    expect(document.getElementById('stopped')!.hidden).toBe(false);
    expect(text('stopped-title')).toBe('This view is stopped.');
  });
});

describe('messages from the view', () => {
  it('sends the text as written, marked as the view’s own', async () => {
    await withContextHost();
    const pending = deferred();
    bridge.sendMessage.mockReturnValue(pending.promise);
    ready();
    send();
    send();
    await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledOnce());
    const [message, options] = bridge.sendMessage.mock.calls[0];
    expect(message).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'My RGB values are R=1, G=2, B=3.',
          _meta: { 'qwen-code/generated-ui-message': true },
        },
      ],
    });
    expect(options.timeout).toBe(210_000);
    // The message shows in the conversation, so the card says nothing.
    expect(messageState()).toBe('pending');
    expect(document.querySelector('footer')!.hidden).toBe(true);
    pending.resolve({});
    await vi.waitFor(() => expect(messageState()).toBe('accepted'));
    expect(document.querySelector('footer')!.hidden).toBe(true);
    send('Again');
    await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledTimes(2));
  });

  it('sends no characters the user could not see', async () => {
    ready();
    send('R=1\u202e\u200b,\n\u{e0041}G=2 \u{1f468}\u200d\u{1f4bb}');
    await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledOnce());
    expect(bridge.sendMessage.mock.calls[0][0].content[0].text).toBe(
      'R=1,\nG=2 \u{1f468}\u200d\u{1f4bb}',
    );
  });

  it.each(['\u200b \u202e', '\u200d', '\u200c\n\u200d '])(
    'sends nothing when no visible text is left: %j',
    async (invisible) => {
      ready();
      send(invisible);
      expect(text('message-status')).toBe('Not sent.');
      await Promise.resolve();
      expect(bridge.sendMessage).not.toHaveBeenCalled();
      send();
      await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledOnce());
    },
  );

  it.each([
    ['cancelled', undefined, 'Not sent.'],
    ['expired', undefined, 'The review timed out. Nothing was sent.'],
    ['failed', 'The session is busy.', 'Not sent. The session is busy.'],
  ])('says when it was not sent: %s', async (outcome, reason, message) => {
    bridge.sendMessage.mockResolvedValue({
      isError: true,
      _meta: {
        'qwen-code/message-review': outcome,
        'qwen-code/message-error': reason,
      },
    });
    ready();
    send();
    await vi.waitFor(() => expect(text('message-status')).toBe(message));
    expect(hidden('message-status')).toBe(false);
    expect(messageState()).toBe('idle');
  });

  it.each(['result', 'rejection'] as const)(
    'warns after an unconfirmed %s and never retries by itself',
    async (kind) => {
      if (kind === 'result')
        bridge.sendMessage.mockResolvedValueOnce({ isError: true });
      else
        bridge.sendMessage.mockRejectedValueOnce(new Error('connection lost'));
      ready();
      send();
      await vi.waitFor(() =>
        expect(text('message-status')).toContain('Could not confirm'),
      );
      expect(bridge.sendMessage).toHaveBeenCalledOnce();
      bridge.sendMessage.mockResolvedValueOnce({
        isError: true,
        _meta: { 'qwen-code/message-review': 'cancelled' },
      });
      send();
      await vi.waitFor(() =>
        expect(text('message-status')).toContain('An earlier message may'),
      );
      expect(messageState()).toBe('unconfirmed');
    },
  );

  it.each(['error', 'toolcancelled', 'pagehide', 'teardown'])(
    'aborts waiting and ignores late success after %s',
    async (reason) => {
      const pending = deferred();
      bridge.sendMessage.mockReturnValue(pending.promise);
      ready();
      send();
      await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledOnce());
      const signal = bridge.sendMessage.mock.calls[0][1].signal;
      if (reason === 'error') failed();
      else if (reason === 'toolcancelled')
        bridge.events.get('toolcancelled')!();
      else if (reason === 'pagehide')
        globalThis.dispatchEvent(new Event('pagehide'));
      else await bridge.onteardown!();
      expect(signal.aborted).toBe(true);
      expect(text('message-status')).toContain('Could not confirm');
      pending.resolve({});
      await pending.promise;
      expect(messageState()).toBe('unconfirmed');
    },
  );

  it.each(['connecting', 'other-host', 'no-text'])(
    'says the action is not supported with %s',
    async (mode) => {
      await bridge.onteardown!();
      vi.resetModules();
      if (mode === 'connecting')
        bridge.connect.mockReturnValue(new Promise(() => {}));
      if (mode === 'other-host')
        bridge.getHostVersion.mockReturnValue({ name: 'other' });
      if (mode === 'no-text')
        bridge.getHostCapabilities.mockReturnValue({ message: {} });
      await import('./main.js');
      ready();
      send();
      await Promise.resolve();
      expect(bridge.sendMessage).not.toHaveBeenCalled();
      expect(text('notice')).toBe('This host does not support this action.');
    },
  );
});

describe('ask the session to fix a failed view', () => {
  const error =
    "Script error: ReferenceError: 'total' is not defined (line 3, column 7).";

  it('offers the error for review and sends it only on explicit activation', async () => {
    const pending = deferred();
    bridge.sendMessage.mockReturnValue(pending.promise);
    ready();
    failed(error);
    expect(fixView().hidden).toBe(false);
    expect(fixView().textContent).toBe('Ask the assistant to fix this view');
    fixView().click();
    fixView().click();
    await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledOnce());
    const [content] = bridge.sendMessage.mock.calls[0][0].content;
    expect(content.text).toContain('"Verified capacity"');
    expect(content.text).toContain(error);
    expect(content.text).toContain('generated_ui_show');
    // Unmarked, so the host reviews it with the user first.
    expect(content._meta).toBeUndefined();
    expect(fixView().disabled).toBe(true);
    expect(text('message-status')).toContain('Review the message');
    pending.resolve({});
    await vi.waitFor(() =>
      expect(text('message-status')).toContain('Follow the reply'),
    );
    expect(fixView().disabled).toBe(true);
  });

  it('stays available when the view had sent a message before it failed', async () => {
    ready();
    send();
    await vi.waitFor(() => expect(messageState()).toBe('accepted'));
    failed(error);
    expect(fixView().disabled).toBe(false);
  });

  it('lets the user ask again after an unconfirmed request', async () => {
    bridge.sendMessage.mockResolvedValue({ isError: true });
    ready();
    failed(error);
    fixView().click();
    await vi.waitFor(() =>
      expect(fixView().textContent).toBe(
        'Ask again after checking the conversation',
      ),
    );
    expect(fixView().disabled).toBe(false);
  });

  it.each([
    'The interactive host is unavailable. Use the summary.',
    'This browser cannot run the view. Use the summary.',
  ])('does not offer host failures: %s', (hostError) => {
    ready();
    failed(hostError);
    expect(fixView().hidden).toBe(true);
  });

  it('does not offer a fix without message review', async () => {
    await bridge.onteardown!();
    vi.resetModules();
    bridge.getHostVersion.mockReturnValue({ name: 'other' });
    await import('./main.js');
    ready();
    failed(error);
    expect(fixView().hidden).toBe(true);
  });
});
afterEach(async () => {
  await bridge.onteardown?.();
  globalThis.dispatchEvent(new Event('pagehide'));
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('generated view result presentation', () => {
  it('does not present an identity-mismatched relay title or summary', () => {
    const result = createShowResult(input);
    result.structuredContent = {
      ...result.structuredContent,
      title: 'Unverified',
      summary: 'Unverified summary',
    };
    bridge.events.get('toolresult')!(result);
    expect(text('title')).toBe('Interactive view');
    expect(text('summary')).toBe('');
    expect(text('status')).toContain('does not match its identity');
  });

  it('does not present a raw summary when the snapshot is missing', () => {
    const result = createShowResult(input);
    delete result._meta;
    bridge.events.get('toolresult')!(result);
    expect(text('title')).toBe('Interactive view');
    expect(text('summary')).toBe('');
    expect(text('status')).toContain('Invalid or unsupported');
  });

  it.each(['toolcancelled', 'pagehide', 'teardown'])(
    'ignores late presentation after %s',
    async (reason) => {
      if (reason === 'toolcancelled') bridge.events.get('toolcancelled')!();
      else if (reason === 'teardown') await bridge.onteardown!();
      else globalThis.dispatchEvent(new Event('pagehide'));
      bridge.events.get('toolresult')!(createShowResult(input));
      expect(text('title')).toBe('Interactive view');
      expect(text('summary')).toBe('');
      expect(document.getElementById('status')!.dataset['state']).toBe(
        'stopped',
      );
    },
  );

  it('retains verified text when the browser cannot start the runtime', async () => {
    bridge.events.get('toolresult')!(createShowResult(input));
    expect(text('title')).toBe(input.title);
    expect(text('summary')).toBe(input.summary);
    await vi.waitFor(() =>
      expect(text('status')).toContain('cannot run the view'),
    );
  });
});

describe('generated view interaction feedback', () => {
  it('shows an available view while its queued work is still running', () => {
    present({ phase: 'starting', viewAvailable: false });
    expect(frame().hidden).toBe(true);
    expect(frame().getAttribute('aria-busy')).toBe('true');
    expect(text('status')).toContain('Starting');

    present({ phase: 'running' });
    expect(frame().hidden).toBe(false);
    expect(frame().getAttribute('aria-busy')).toBe('true');

    present({ phase: 'ready', lastUpdate: 'applied' });
    expect(frame().getAttribute('aria-busy')).toBe('false');
  });

  it.each([
    ['superseded', 'An older update was skipped. Your newer inputs were kept.'],
    ['outdated', 'The displayed update may still use earlier parameters.'],
  ] as const)(
    'shows the %s update notice once the view settles',
    (lastUpdate, message) => {
      present({ phase: 'running', lastUpdate });
      expect(hidden('notice')).toBe(true);
      present({ lastUpdate });
      expect(text('notice')).toBe(message);
      expect(hidden('notice')).toBe(false);
    },
  );

  it('keeps rejected-interaction feedback when subsequent work becomes ready', () => {
    present({
      phase: 'running',
      lastUpdate: 'superseded',
      rejectedEvents: 3,
    });
    expect(text('notice')).toContain('queue was full');

    present({ phase: 'ready', lastUpdate: 'applied', rejectedEvents: 3 });
    expect(text('notice')).toContain('queue was full');
    expect(text('notice')).toContain('repeat the intended action');
    expect(text('notice')).not.toContain('An older update was skipped');
    expect(document.getElementById('notice')!.hidden).toBe(false);
  });

  it.each(['stopped', 'error'] as const)(
    'clears old interaction notices on %s',
    (phase) => {
      present({
        phase: 'running',
        lastUpdate: 'outdated',
        rejectedEvents: 2,
      });
      expect(text('notice')).not.toBe('');
      present({
        phase,
        lastUpdate: 'outdated',
        rejectedEvents: 2,
        error: 'The event timed out. Use the summary.',
      });
      expect(text('notice')).toBe('');
      expect(document.getElementById('notice')!.hidden).toBe(true);
      expect(frame().getAttribute('aria-busy')).toBe('false');
      expect(hidden('status')).toBe(phase === 'stopped');
      expect(hidden('stopped')).toBe(phase !== 'stopped');
      if (phase === 'error')
        expect(text('status')).toBe('The event timed out. Use the summary.');
    },
  );

  it('does not rewrite live-region text when the rendered messages are unchanged', () => {
    const state = {
      phase: 'running',
      lastUpdate: 'superseded',
      rejectedEvents: 1,
    } as const;
    present(state);
    const observer = new MutationObserver(() => {});
    for (const id of ['status', 'notice']) {
      const region = document.getElementById(id)!;
      expect(region.getAttribute('aria-live')).toBe('polite');
      observer.observe(region, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    present(state);
    present({ ...state, rejectedEvents: 2 });
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });
});

describe('saved view state', () => {
  const STATE = { experimental: { 'qwen-code/generated-ui-state': {} } };
  const shown = () => parseToolResult(createShowResult(input));
  const methods = () => bridge.request.mock.calls.map(([request]) => request);

  it('restores state when the host responds after 15 seconds', async () => {
    vi.useFakeTimers();
    try {
      bridge.getHostCapabilities.mockReturnValue(STATE);
      bridge.request.mockImplementationOnce(
        (_request, _schema, options: { timeout: number }) =>
          new Promise((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error('Request timed out')),
              options.timeout,
            );
            setTimeout(() => {
              clearTimeout(timeout);
              resolve({ value: [1] });
            }, 16_000);
          }),
      );
      await Promise.all([
        expect(presentation.stateHost!.load(shown())).resolves.toBe('[1]'),
        vi.advanceTimersByTimeAsync(16_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads through the host and then sends each state to it', async () => {
    bridge.getHostCapabilities.mockReturnValue(STATE);
    bridge.request.mockResolvedValueOnce({ value: { items: [1] } });
    bridge.request.mockResolvedValue({});
    await expect(presentation.stateHost!.load(shown())).resolves.toBe(
      '{"items":[1]}',
    );
    presentation.stateHost!.save('{"items":[1,2]}');
    expect(methods()).toEqual([
      { method: 'qwen-code/generated-ui-state/load', params: {} },
      {
        method: 'qwen-code/generated-ui-state/save',
        params: { value: { items: [1, 2] } },
      },
    ]);
  });

  it.each([
    ['the host does not keep state', {}, shown],
    [
      'the result predates card ids',
      STATE,
      () => {
        const { cardId: _cardId, ...recorded } = shown();
        return recorded;
      },
    ],
  ])(
    'starts without state and saves nothing when %s',
    async (_name, capabilities, document) => {
      bridge.getHostCapabilities.mockReturnValue(capabilities);
      await expect(
        presentation.stateHost!.load(document()),
      ).resolves.toBeNull();
      presentation.stateHost!.save('1');
      expect(bridge.request).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'the host fails',
      () => bridge.request.mockRejectedValueOnce(new Error('503')),
    ],
    [
      'the saved value is too large',
      () =>
        bridge.request.mockResolvedValueOnce({ value: 'x'.repeat(16 * 1024) }),
    ],
  ])('does not save after a load where %s', async (_name, arrange) => {
    bridge.getHostCapabilities.mockReturnValue(STATE);
    arrange();
    await expect(presentation.stateHost!.load(shown())).rejects.toThrow();
    presentation.stateHost!.save('1');
    expect(bridge.request).toHaveBeenCalledOnce();
  });
});

describe('copy and download from a click', () => {
  const copy: UiEffect = { kind: 'copy', text: 'Total: 12.30' };
  const download: UiEffect = {
    kind: 'download',
    filename: 'plans 2026',
    mimeType: 'text/csv',
    text: 'plan,payment',
  };
  const notice = () => document.getElementById('notice')!;

  it('asks the host to perform each effect it offers', async () => {
    bridge.getHostCapabilities.mockReturnValue({
      downloadFile: {},
      experimental: { 'qwen-code/generated-ui-copy': {} },
    });
    ready();
    perform(copy);
    perform(download);
    expect(bridge.request).toHaveBeenCalledWith(
      {
        method: 'qwen-code/generated-ui-copy/write',
        params: { text: 'Total: 12.30' },
      },
      expect.anything(),
      expect.anything(),
    );
    expect(bridge.downloadFile).toHaveBeenCalledWith({
      contents: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///plans%202026.csv',
            mimeType: 'text/csv',
            text: 'plan,payment',
          },
        },
      ],
    });
    expect(notice().hidden).toBe(true);
  });

  it('gives every downloaded name the extension of its type', () => {
    bridge.getHostCapabilities.mockReturnValue({ downloadFile: {} });
    ready();
    for (const filename of ['run.bat', 'notes.MD'])
      perform({
        kind: 'download',
        filename,
        mimeType: filename === 'run.bat' ? 'text/plain' : 'text/markdown',
        text: 'a',
      });
    expect(
      bridge.downloadFile.mock.calls.map(
        ([params]) =>
          (params as { contents: Array<{ resource: { uri: string } }> })
            .contents[0].resource.uri,
      ),
    ).toEqual(['file:///run.bat.txt', 'file:///notes.MD']);
  });

  it('encodes a download name containing an unpaired surrogate', () => {
    bridge.getHostCapabilities.mockReturnValue({ downloadFile: {} });
    ready();
    perform({ ...download, filename: '📈report\uD83D' });
    expect(bridge.downloadFile).toHaveBeenCalledWith({
      contents: [
        {
          type: 'resource',
          resource: {
            uri: `file:///${encodeURIComponent('📈report\uFFFD.csv')}`,
            mimeType: download.mimeType,
            text: download.text,
          },
        },
      ],
    });
  });

  it('says so when the host does not support the action', () => {
    bridge.getHostCapabilities.mockReturnValue({ downloadFile: {} });
    ready();
    perform(copy);
    expect(bridge.request).not.toHaveBeenCalled();
    expect(notice().textContent).toBe(
      'This host does not support this action.',
    );
    perform(download);
    expect(notice().hidden).toBe(true);
  });

  it('says a dropped effect needs another click', () => {
    ready();
    present({ effectDropped: true });
    expect(notice().textContent).toBe(
      'Nothing was copied, downloaded or sent because the values changed. Click again.',
    );
  });
});
