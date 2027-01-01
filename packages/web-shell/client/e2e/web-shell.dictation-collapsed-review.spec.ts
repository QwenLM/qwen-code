/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

const draft = '尚未写完的另一条指令。';
const spoken = '请评估这个改动。';
const combined = `${draft} ${spoken}`;

async function openSession(page: Page, baseURL: string | undefined) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: async () =>
          new AudioContext({ sampleRate: 16000 }).createMediaStreamDestination()
            .stream,
      },
    });
  });
  const scenario = createWebShellDaemonScenario({
    voice: { enabled: true, mode: 'tap' },
    events: [
      userTextEvent('Prior prompt', { id: 1 }),
      assistantTextEvent('Ready', { id: 2 }),
      turnCompleteEvent('prior', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('voice_transcribe');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const submissions: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.method() === 'POST' &&
      /\/(?:prompt|shell|mid-turn-message)\/?$/.test(path)
    ) {
      submissions.push(path);
    }
  });
  await page.route('**/session/*/shell', (route) => route.abort());
  let interimText: string | null = null;
  let finish: ((text: string) => void) | undefined;
  await page.routeWebSocket(/\/voice\/stream(?:\?|$)/, (ws) => {
    ws.send(JSON.stringify({ type: 'ready' }));
    if (interimText) {
      ws.send(JSON.stringify({ type: 'interim', text: interimText }));
    }
    ws.onMessage((message) => {
      if (typeof message !== 'string' || JSON.parse(message).type !== 'stop')
        return;
      finish = (text) => {
        ws.send(JSON.stringify({ type: 'final', text }));
        ws.close();
      };
    });
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 3 }),
  );
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await expect(editor).toBeVisible();
  const voice = (action: string) =>
    page.locator(`[data-web-shell-collapsed-voice-${action}]`);
  const start = async (streaming: boolean, text = '请评估') => {
    interimText = streaming ? text : null;
    finish = undefined;
    if (await editor.isVisible()) {
      await editor.blur();
      await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
    }
    await voice('trigger').tap();
    await expect(voice('pill')).toBeVisible();
    if (streaming)
      await expect(voice('interim')).toHaveJSProperty('textContent', text);
  };
  const finalize = async (text = spoken) => {
    await expect.poll(() => Boolean(finish)).toBe(true);
    finish!(text);
  };
  const changeDraft = async () => {
    // Simulate a draft arriving from outside the hidden controlled textarea.
    await editor.evaluate((node: HTMLTextAreaElement, value) => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(node, value);
      node.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }, draft);
    await expect(
      page.locator('[data-web-shell-collapsed-composer-draft-dot]'),
    ).toBeVisible();
  };
  const expectEditing = async (text: string) => {
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue(`${text} `);
    await expect(editor).not.toBeFocused();
    await expect(voice('review')).toHaveCount(0);
    await expect(
      page.locator(
        '[data-web-shell-queued-prompts], [data-web-shell-queued-shell-command]',
      ),
    ).toHaveCount(0);
    expect(submissions).toEqual([]);
  };
  const expectSent = async (text: string) => {
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    expect(daemon.promptRequests()[0].body).toMatchObject({
      prompt: [{ type: 'text', text }],
    });
    expect(submissions).toHaveLength(1);
  };
  return {
    daemon,
    editor,
    voice,
    start,
    finalize,
    changeDraft,
    expectEditing,
    expectSent,
    submissions,
  };
}

for (const streaming of [true, false]) {
  test(`collapsed ${streaming ? 'streaming' : 'batch'} dictation preserves a selected draft until explicit submit`, async ({
    page,
    baseURL,
  }) => {
    const { editor, start, voice, finalize, expectEditing, expectSent } =
      await openSession(page, baseURL);
    await editor.fill(draft);
    await editor.evaluate((node: HTMLTextAreaElement) =>
      node.setSelectionRange(1, 5),
    );
    await start(streaming);
    await expect(voice('send')).toHaveCount(0);
    await voice('pill').tap();
    await finalize();
    await expectEditing(combined);
    await page.screenshot({
      path: test.info().outputPath('expanded-draft.png'),
    });
    await page.locator('[data-web-shell-composer-submit]').tap();
    await expectSent(combined);
  });
}

test('a draft arriving during recording removes direct send @smoke', async ({
  page,
  baseURL,
}) => {
  const { start, voice, finalize, changeDraft, expectEditing } =
    await openSession(page, baseURL);
  await start(true);
  await expect(voice('send')).toBeVisible();
  await changeDraft();
  await expect(voice('send')).toHaveCount(0);
  await voice('pill').tap();
  await finalize();
  await expectEditing(combined);
});

test('a selected file tag alone requires editing before send', async ({
  page,
  baseURL,
}) => {
  const { editor, start, voice, finalize, expectEditing } = await openSession(
    page,
    baseURL,
  );
  await page.route('**/list?*', (route) =>
    route.fulfill({
      json: {
        kind: 'list',
        path: '.',
        entries: [{ name: 'notes.md', kind: 'file', ignored: false }],
        truncated: false,
      },
    }),
  );
  await editor.tap();
  await page
    .locator('[data-web-shell-mobile-editing-actions]')
    .getByRole('button', { name: 'Insert @', exact: true })
    .tap();
  const menu = page.locator('[data-web-shell-mobile-at-mention-panel]');
  await menu.getByRole('option', { name: /^Files\b/ }).tap();
  await menu.getByRole('option', { name: /notes\.md/ }).tap();
  const tag = page.locator('[data-web-shell-composer-tag]');
  await expect(tag).toContainText('notes.md');
  await expect(editor).toHaveValue('');
  await start(true);
  await expect(voice('send')).toHaveCount(0);
  await voice('pill').tap();
  await finalize();
  await expectEditing(spoken);
  await expect(tag).toContainText('notes.md');
});

for (const { command, label } of [
  { command: '!pwd', label: 'ascii-plain' },
  { command: '！pwd', label: 'fullwidth-plain' },
  { command: '　！pwd', label: 'fullwidth-ideographic-space' },
]) {
  test(`a stopped ${label} command final requires review without Send`, async ({
    page,
    baseURL,
  }) => {
    const { start, voice, finalize, submissions } = await openSession(
      page,
      baseURL,
    );
    await start(true);
    await voice('pill').tap();
    await finalize(command);
    await expect(voice('review-text')).toHaveJSProperty(
      'textContent',
      command.trimStart(),
    );
    await expect(voice('review-send')).toHaveCount(0);
    await expect(voice('edit')).toBeVisible();
    await expect(voice('discard')).toBeVisible();
    expect(submissions).toEqual([]);
  });
}

test('a reviewed full-width command submits through the shell path', async ({
  page,
  baseURL,
}) => {
  const { start, voice, finalize, editor, submissions } = await openSession(
    page,
    baseURL,
  );
  await start(true);
  await voice('pill').tap();
  await finalize('！pwd');
  await expect(voice('review-text')).toHaveJSProperty('textContent', '！pwd');
  await voice('edit').tap();
  await expect(editor).toHaveValue('！pwd ');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0]).toMatch(/\/shell$/);
});

for (const stage of ['finalization', 'review']) {
  test(`a session switch during collapsed ${stage} isolates the transcript`, async ({
    page,
    baseURL,
  }) => {
    const { editor, start, voice, finalize, submissions } = await openSession(
      page,
      baseURL,
    );
    await start(stage === 'finalization');
    if (stage === 'review') {
      await voice('pill').tap();
      await finalize();
      await expect(voice('review-text')).toHaveText(spoken);
    } else {
      await voice('send').tap();
    }
    await page.getByRole('button', { name: 'Toggle menu' }).tap();
    await page
      .getByRole('complementary', { name: 'Workspace sidebar' })
      .getByText('Previous Session')
      .first()
      .tap();
    await expect(page).toHaveURL(/\/session\/previous-session/);
    await expect(editor).toBeVisible();
    if (stage === 'finalization') await finalize();
    await expect(
      page.getByRole('button', { name: 'Start voice dictation' }),
    ).toBeVisible();
    await expect(editor).toHaveValue('');
    await expect(voice('review')).toHaveCount(0);
    expect(submissions).toEqual([]);
  });
}

test('expanding after Stop preserves the selection made before final', async ({
  page,
  baseURL,
}) => {
  const { start, voice, editor, finalize, submissions } = await openSession(
    page,
    baseURL,
  );
  await editor.fill(draft);
  await start(false);
  await voice('pill').tap();
  await page.locator('[data-web-shell-collapsed-composer-expand]').tap();
  await expect(editor).toBeVisible();
  await editor.evaluate((node: HTMLTextAreaElement) =>
    node.setSelectionRange(1, 4),
  );
  await finalize();
  await expect(editor).toHaveValue(`${combined} `);
  await expect(editor).not.toBeFocused();
  expect(submissions).toEqual([]);
});

test('a draft arriving during collapsed review leaves Edit and Discard but no Send', async ({
  page,
  baseURL,
}) => {
  const { start, voice, finalize, changeDraft, expectEditing } =
    await openSession(page, baseURL);
  await start(false);
  await voice('pill').tap();
  await finalize();
  await expect(voice('review-send')).toBeVisible();
  await changeDraft();
  await expect(voice('review-send')).toHaveCount(0);
  await expect(voice('review-text')).toHaveText(spoken);
  await expect(voice('discard')).toBeVisible();
  await voice('edit').tap();
  await expectEditing(combined);
});

test('an empty shell draft cannot send or queue collapsed dictation', async ({
  page,
  baseURL,
}) => {
  const { editor, start, voice, finalize, expectEditing } = await openSession(
    page,
    baseURL,
  );
  await page.getByRole('button', { name: 'Add to message', exact: true }).tap();
  await page.getByRole('button', { name: 'Run command', exact: true }).tap();
  await expect(editor).toHaveAttribute('placeholder', 'Enter terminal command');
  await start(true);
  await expect(voice('send')).toHaveCount(0);
  await voice('pill').tap();
  await finalize();
  await expectEditing(spoken);
  await expect(editor).toHaveAttribute('placeholder', 'Enter terminal command');
});

test('an image alone prevents collapsed dictation from sending unseen attachments', async ({
  page,
  baseURL,
}) => {
  const { editor, start, voice, finalize, expectEditing } = await openSession(
    page,
    baseURL,
  );
  await editor.tap();
  await editor.evaluate(async (node) => {
    const canvas = document.createElement('canvas');
    const png = await new Promise<Blob>((resolve) =>
      canvas.toBlob((blob) => resolve(blob!), 'image/png'),
    );
    const data = new DataTransfer();
    data.items.add(new File([png], 'draft.png', { type: 'image/png' }));
    node.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  const image = page.locator('[data-web-shell-composer-images] img');
  await expect(image).toBeVisible();
  await expect(editor).toHaveValue('');
  await start(false);
  await voice('pill').tap();
  await finalize();
  await expectEditing(spoken);
  await expect(image).toBeVisible();
});

test('an empty ordinary draft keeps direct send and submits the final transcript', async ({
  page,
  baseURL,
}) => {
  const { editor, start, voice, finalize, expectSent } = await openSession(
    page,
    baseURL,
  );
  await start(true);
  await voice('send').tap();
  await finalize();
  await expectSent(spoken);
  await expect(editor).toBeHidden();
});

test('an empty ordinary draft can discard then send a batch transcript in place', async ({
  page,
  baseURL,
}) => {
  const { daemon, editor, start, voice, finalize, expectSent } =
    await openSession(page, baseURL);
  for (const action of ['discard', 'review-send']) {
    await start(false);
    await expect(voice('send')).toHaveCount(0);
    await voice('pill').tap();
    await finalize();
    await expect(voice('review-text')).toHaveText(spoken);
    expect(daemon.promptRequests()).toHaveLength(0);
    await voice(action).tap();
    await expect(voice('review')).toHaveCount(0);
    await expect(editor).toBeHidden();
    await expect(editor).toHaveValue('');
  }
  await expectSent(spoken);
});

for (const { command, label } of [
  { command: '!pwd', label: 'ascii-plain' },
  { command: ' !pwd', label: 'ascii-space' },
  { command: '！pwd', label: 'fullwidth-plain' },
  { command: '　！pwd', label: 'fullwidth-ideographic-space' },
]) {
  test(`a ${label} command final requires review after direct Send`, async ({
    page,
    baseURL,
  }) => {
    const { start, voice, finalize, expectEditing } = await openSession(
      page,
      baseURL,
    );
    await start(true);
    await voice('send').tap();
    await finalize(command);
    await expectEditing(command.trimStart());
  });
}

test('a hidden draft arriving during direct Send is retained for review', async ({
  page,
  baseURL,
}) => {
  const { start, voice, finalize, changeDraft, expectEditing } =
    await openSession(page, baseURL);
  await start(true);
  await voice('send').tap();
  await changeDraft();
  await finalize();
  await expectEditing(combined);
});

for (const { command, label } of [
  { command: '!pwd', label: 'ascii-plain' },
  { command: '！pwd', label: 'fullwidth-plain' },
  { command: ' ！pwd', label: 'fullwidth-ascii-space' },
  { command: '　！pwd', label: 'fullwidth-ideographic-space' },
]) {
  test(`a ${label} command preview hides direct Send during recording`, async ({
    page,
    baseURL,
  }) => {
    const { start, voice } = await openSession(page, baseURL);
    await start(true, command);
    await expect(voice('send')).toHaveCount(0);
  });
}
