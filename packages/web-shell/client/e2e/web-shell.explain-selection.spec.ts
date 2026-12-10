import { expect, test, type Locator, type Page } from '@playwright/test';
import type {
  DaemonSessionBtwStreamEvent,
  DaemonSessionGenerationEvent,
  PromptRequest,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  promptIdFor,
  replayCompleteEvent,
  thoughtTextEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
  type MockDaemonController,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1440, height: 960 } });

type SideStreamEvent =
  | DaemonSessionBtwStreamEvent
  | DaemonSessionGenerationEvent;

interface SideStreamRequest {
  path: string;
  method: string;
  accept: string | null;
  body: unknown;
  aborted: boolean;
}

declare global {
  interface Window {
    __explainStream: {
      requests: SideStreamRequest[];
      write: (index: number, event: SideStreamEvent) => void;
    };
  }
}

// Route fulfillment buffers a whole response. Keep this response body open so
// the test can interleave real SDK parsing of both streams and observe aborts.
async function installSideStream(page: Page, endpoint: string) {
  await page.addInitScript((endpoint) => {
    const fetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const requests: SideStreamRequest[] = [];
    const writers: Array<(event: SideStreamEvent) => void> = [];
    window.__explainStream = {
      requests,
      write(index, event) {
        writers[index](event);
      },
    };
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { origin, pathname } = new URL(request.url);
      if (
        origin !== location.origin ||
        request.method !== 'POST' ||
        !pathname.startsWith('/session/') ||
        !pathname.endsWith(`/${endpoint}`)
      ) {
        return fetch(input, init);
      }
      const record = {
        path: pathname,
        method: request.method,
        accept: request.headers.get('accept'),
        body: await request.json(),
        aborted: false,
      };
      requests.push(record);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const abort = () => {
              record.aborted = true;
              controller.error(request.signal.reason);
            };
            request.signal.addEventListener('abort', abort, { once: true });
            writers.push((event) => {
              controller.enqueue(
                encoder.encode(
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                ),
              );
              if (event.type === 'done') {
                request.signal.removeEventListener('abort', abort);
                controller.close();
              }
            });
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    };
  }, endpoint);
  return {
    requests: () => page.evaluate(() => window.__explainStream.requests),
    write: (index: number, event: SideStreamEvent) =>
      page.evaluate(
        ({ index, event }) => window.__explainStream.write(index, event),
        { index, event },
      ),
  };
}

async function dragSelection(
  page: Page,
  first: Locator,
  text: string,
  last = first,
) {
  await first.scrollIntoViewIfNeeded();
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const point = (locator: Locator, trailing: boolean) =>
    locator.evaluate((element, trailing) => {
      const node = (trailing ? element.lastChild : element.firstChild)!;
      const range = document.createRange();
      const offset = trailing ? node.textContent!.length - 1 : 0;
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      return {
        x: trailing ? rect.right - 1 : rect.left + 1,
        y: rect.top + rect.height / 2,
      };
    }, trailing);
  const from = await point(first, false);
  const to = await point(last, true);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
  const selected = await page.evaluate(() => window.getSelection()?.toString());
  // Chromium separates paragraphs with a blank line; the plain-text snapshot
  // keeps a single newline between them.
  expect(selected?.replace(/\n+/g, '\n')).toBe(text);
}

function recordExplanationRequests(page: Page) {
  const paths: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (
      request.method() === 'POST' &&
      /^\/session\/[^/]+\/(?:btw(?:\/stream)?|generate)\/?$/.test(pathname)
    ) {
      paths.push(pathname);
    }
  });
  return paths;
}

async function completeReplay(
  daemon: MockDaemonController,
  sessionId: string,
  replayedCount: number,
) {
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount }));
}

const oldUser = 'Earlier user context sentinel.';
const oldSelection = 'settled selection';
const oldSurrounding = 'Earlier assistant context sentinel.';
const checkpoint = '11111111-1111-4111-8111-111111111111';

const contextual = 'Explain selection';
const independent = 'Explain without conversation context';

function selectionDraft(page: Page, title: string) {
  const dialog = page
    .locator('[data-web-shell-portal-root]')
    .getByRole('dialog', { name: title, exact: true });
  return {
    dialog,
    input: dialog.getByRole('textbox', {
      name: 'Add a question or instructions (optional)',
      exact: true,
    }),
    send: dialog.getByRole('button', { name: 'Send', exact: true }),
    cancel: dialog.getByRole('button', { name: 'cancel', exact: true }),
  };
}

function selectionActions(page: Page) {
  return {
    explain: page.getByRole('button', { name: contextual, exact: true }),
    explainWithoutContext: page.getByRole('button', {
      name: independent,
      exact: true,
    }),
    branch: page.getByRole('button', {
      name: 'Branch conversation from here',
      exact: true,
    }),
  };
}

test('explains a live selection in native BTW without interrupting the main turn', async ({
  page,
}, testInfo) => {
  const firstLine = 'side "/btw this is selected text"';
  const lastLine = '!not a command';
  const liveSurrounding = 'Live reply context sentinel.';
  const liveDelta = 'Main stream delta received while the menu is open.';
  const draftDelta = 'Main stream delta received while the draft is open.';
  const continued = 'Main stream continued after dismissing BTW.';
  const sideAnswer = 'Native BTW answer about the selected passage.';
  const sourceDraft = 'Keep this source draft.';
  const mainPrompt = 'Continue the main task.';
  const cancelArmHint = 'Press Esc again to stop';
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
        branchRecordId: checkpoint,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // Native BTW must be available without session_generation.
  const stream = await installSideStream(page, 'btw/stream');
  const otherExplanationRequests = recordExplanationRequests(page);
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const transcript = page.locator('[data-web-shell-message-list]');
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const mainSubmit = page.locator('[data-web-shell-composer-submit]');
  const bold = (text: string) =>
    transcript.locator('strong').filter({ hasText: text });
  await expect(transcript).toContainText(oldSurrounding);
  await editor.fill(mainPrompt);
  await mainSubmit.click();
  await expect.poll(() => daemon.promptRequests()).toHaveLength(1);
  const promptId = promptIdFor(
    daemon.promptRequests()[0].body as PromptRequest,
  );
  await daemon.sendEvent(
    assistantTextEvent(
      `${liveSurrounding} **${firstLine}**\n\n**${lastLine}** here.`,
      { id: 4 },
    ),
  );
  await expect(bold(lastLine)).toBeVisible();
  await expect(mainSubmit).toHaveAttribute('aria-label', 'esc to cancel');
  await editor.fill(sourceDraft);

  const { explain, explainWithoutContext, branch } = selectionActions(page);
  await dragSelection(page, bold(oldSelection), oldSelection);
  await expect(branch).toBeDisabled();
  await expect(branch).toHaveAccessibleDescription(
    'Wait for the current response to finish.',
  );
  await expect(explain).toBeEnabled();
  await expect(explainWithoutContext).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(explain).toBeHidden();
  await expect(mainSubmit).not.toHaveAttribute('title', cancelArmHint);

  const selection = `${firstLine}\n${lastLine}`;
  const selectLive = () =>
    dragSelection(page, bold(firstLine), selection, bold(lastLine));
  await selectLive();
  await expect(explain).toBeVisible();
  const nativeSelection = () =>
    page.evaluate(() =>
      window.getSelection()?.toString().replace(/\n+/g, '\n'),
    );
  await page.keyboard.down('Shift');
  await page.keyboard.down('ArrowLeft');
  await expect.poll(nativeSelection).toBe(selection.slice(0, -1));
  await expect(explain).toHaveCount(0);
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.up('Shift');
  await expect(explain).toHaveCount(0);
  await expect(selectionDraft(page, contextual).dialog).toHaveCount(0);
  expect(await stream.requests()).toEqual([]);

  await selectLive();
  await expect(explain).toBeVisible();
  await expect(branch).toBeDisabled();
  expect(await stream.requests()).toEqual([]);
  await daemon.sendEvent(assistantTextEvent(` ${liveDelta}`, { id: 5 }));
  await expect(transcript).toContainText(liveDelta);
  // Render churn can clear the DOM range; the menu still owns its snapshot.
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await expect(explain).toBeEnabled();
  // Model an already-open transcript status card: its window handler treats
  // textareas inside a keyboard scope as eligible for its shortcuts.
  await page.evaluate(() => {
    window.addEventListener('keydown', (event) => {
      if (
        !event.defaultPrevented &&
        ['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key) &&
        (!(event.target instanceof HTMLTextAreaElement) ||
          event.target.closest('[data-keyboard-scope]'))
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
  });
  await explain.click();

  const { dialog, input, send } = selectionDraft(page, contextual);
  const quote = dialog.getByText(selection, { exact: true });
  await expect(quote).toBeVisible();
  await expect(input).toBeFocused();
  const expectRequestCounts = async (btwCount: number) => {
    expect(await stream.requests()).toHaveLength(btwCount);
    expect(otherExplanationRequests).toEqual([]);
    expect(daemon.promptRequests()).toHaveLength(1);
  };
  await expectRequestCounts(0);

  const questionLine = 'Use "a concrete failure".';
  const commandLikeLine = '/btw is literal here';
  const supplement = `${questionLine}\n${commandLikeLine}`;
  await input.fill(questionLine);
  await input.press('Enter');
  await page.keyboard.insertText(commandLikeLine);
  await expect(input).toHaveValue(supplement);
  await expect(input).toHaveJSProperty('selectionStart', supplement.length);
  await input.press('ArrowUp');
  expect(
    await input.evaluate((el) => (el as HTMLTextAreaElement).selectionStart),
  ).toBeLessThanOrEqual(questionLine.length);
  await daemon.sendEvent(assistantTextEvent(` ${draftDelta}`, { id: 6 }));
  await expect(transcript).toContainText(draftDelta);
  await expect(quote).toBeVisible();
  await expect(input).toHaveValue(supplement);
  await expectRequestCounts(0);
  await send.click();
  await expect(dialog).toHaveCount(0);

  await expect.poll(stream.requests).toHaveLength(1);
  const [request] = await stream.requests();
  expect(request).toMatchObject({
    path: `/session/${scenario.sessionId}/btw/stream`,
    method: 'POST',
    accept: 'text/event-stream',
    body: { question: expect.any(String), requestId: expect.any(String) },
  });
  const { question, requestId } = request.body as {
    question: string;
    requestId: string;
  };
  expect(question).toMatch(/current conversation.*example/i);
  expect(JSON.parse(question.split('\n').at(-1)!)).toEqual({
    selection,
    question: supplement,
  });
  for (const excluded of [
    mainPrompt,
    oldUser,
    oldSurrounding,
    liveSurrounding,
    liveDelta,
    draftDelta,
    sourceDraft,
  ]) {
    expect(question).not.toContain(excluded);
  }
  await stream.write(0, {
    v: 1,
    type: 'answer',
    requestId,
    answer: sideAnswer,
  });
  const btw = page.locator('[data-web-shell-btw-content]');
  await expect(
    btw.getByText('Explain selection', { exact: true }),
  ).toBeVisible();
  await expect(btw.getByText(sideAnswer, { exact: true })).toBeVisible();
  await expect(transcript).not.toContainText(sideAnswer);
  await expect(editor).toHaveText(sourceDraft);

  await dragSelection(page, bold(oldSelection), oldSelection);
  await expect(branch).toBeDisabled();
  await expect(explain).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(explain).toBeHidden();
  await expect(btw).toBeVisible();
  await expect(mainSubmit).not.toHaveAttribute('title', cancelArmHint);
  expect((await stream.requests())[0].aborted).toBe(false);

  await dragSelection(page, bold(oldSelection), oldSelection);
  await explain.click();
  await expect(dialog.getByText(oldSelection, { exact: true })).toBeVisible();
  await expect(input).toBeFocused();
  await expectRequestCounts(1);
  expect((await stream.requests())[0].aborted).toBe(false);
  await input.fill('Discard this second explanation question.');
  await expectRequestCounts(1);
  await input.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(btw.getByText(sideAnswer, { exact: true })).toBeVisible();
  await expect(mainSubmit).not.toHaveAttribute('title', cancelArmHint);
  await expect(editor).toHaveText(sourceDraft);
  await expectRequestCounts(1);
  expect((await stream.requests())[0].aborted).toBe(false);

  await page.keyboard.press('Escape');
  await expect(btw).toHaveCount(0);
  await expect
    .poll(async () => (await stream.requests())[0].aborted)
    .toBe(true);
  await expect
    .poll(() =>
      daemon.requests.some(
        ({ method, path }) =>
          method === 'DELETE' && path === `${request.path}/${requestId}`,
      ),
    )
    .toBe(true);
  await expect(mainSubmit).not.toHaveAttribute('title', cancelArmHint);
  await daemon.sendEvent(assistantTextEvent(`\n\n${continued}`, { id: 7 }));
  await expect(transcript).toContainText(continued);
  await daemon.sendEvent(turnCompleteEvent(promptId, { id: 8 }));
  await expect(editor).toHaveText(sourceDraft);
  await expect(transcript).not.toContainText(sideAnswer);
  await expectRequestCounts(1);
  expect(daemon.branchRequests()).toHaveLength(0);
  expect(
    daemon.requests.filter(
      ({ method, path }) =>
        method !== 'GET' &&
        /\/(?:cancel|pending-prompts|mid-turn-messages?)(?:\/|$)/.test(path),
    ),
  ).toEqual([]);
});

test('uses legacy JSON BTW without either BTW feature flag', async ({
  page,
}, testInfo) => {
  const answer = 'Explanation returned by the legacy BTW endpoint.';
  // The 3,885-unit quote plus the English framing fills the BTW budget.
  const quote = `${'example '.repeat(485)}short`;
  const scenario = createWebShellDaemonScenario({
    btwAnswer: answer,
    events: [
      assistantTextEvent(`**${quote}**`, { id: 1 }),
      turnCompleteEvent('earlier-prompt', { id: 2 }),
    ],
  });
  scenario.capabilities.features = scenario.capabilities.features.filter(
    (feature) => feature !== 'session_btw_stream' && feature !== 'session_btw',
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const explanationRequests = recordExplanationRequests(page);
  await page.setViewportSize({ width: 1440, height: 2000 });
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const transcript = page.locator('[data-web-shell-message-list]');
  await dragSelection(page, transcript.locator('strong'), quote);
  await selectionActions(page).explain.click();
  const { dialog, input, send } = selectionDraft(page, contextual);
  await expect(dialog.getByText(quote, { exact: true })).toBeVisible();
  expect(explanationRequests).toEqual([]);
  expect(daemon.promptRequests()).toHaveLength(0);
  await input.fill('   ');
  expect(explanationRequests).toEqual([]);
  expect(daemon.promptRequests()).toHaveLength(0);
  await send.click();
  await expect(dialog).toHaveCount(0);
  const btw = page.locator('[data-web-shell-btw-content]');
  await expect(btw.getByText(answer, { exact: true })).toBeVisible();
  const path = `/session/${scenario.sessionId}/btw`;
  expect(explanationRequests).toEqual([path]);
  const request = daemon.requests.find(
    (r) => r.method === 'POST' && r.path === path,
  );
  expect(request?.body).toEqual({ question: expect.any(String) });
  const { question } = request?.body as { question: string };
  expect(question).toHaveLength(4_096);
  expect(JSON.parse(question.split('\n').at(-1)!)).toEqual({
    selection: quote,
  });
  await expect(transcript).not.toContainText(answer);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('disables only contextual Explain when the selected quote cannot fit in BTW', async ({
  page,
}, testInfo) => {
  const quote = 'example '.repeat(500).trimEnd();
  const reason =
    'Select a shorter passage to explain with conversation context.';
  const scenario = createWebShellDaemonScenario({
    events: [
      assistantTextEvent(`**${quote}**`, { id: 1, branchRecordId: checkpoint }),
      turnCompleteEvent('earlier-prompt', { id: 2 }),
    ],
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const explanationRequests = recordExplanationRequests(page);
  await page.setViewportSize({ width: 1440, height: 2000 });
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  await dragSelection(
    page,
    page.locator('[data-web-shell-message-list] strong'),
    quote,
  );
  const { explain, explainWithoutContext, branch } = selectionActions(page);
  await expect(explain).toBeDisabled();
  await expect(explain).toHaveAccessibleDescription(reason);
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
  await expect(branch).toBeEnabled();
  for (const name of ['Copy plain text', 'Copy Markdown']) {
    await expect(page.getByRole('button', { name, exact: true })).toBeEnabled();
  }
  await expect(selectionDraft(page, contextual).dialog).toHaveCount(0);
  await explainWithoutContext.click();
  await expect(selectionDraft(page, independent).dialog).toBeVisible();
  expect(explanationRequests).toEqual([]);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.branchRequests()).toHaveLength(0);
});

for (const { title, repetitions, error } of [
  {
    title: contextual,
    repetitions: 2_048,
    error:
      'Shorten the selection or your additional question to explain with conversation context.',
  },
  {
    title: independent,
    repetitions: 7_680,
    error: 'This selection or question is too long. Shorten it and try again.',
  },
]) {
  test(`${title} keeps an oversized question editable without sending`, async ({
    page,
  }, testInfo) => {
    // The raw question fits exactly (4,096 UTF-16 units or 30 KiB UTF-8),
    // but the quote and prompt framing put the complete request over budget.
    const question = '🙂'.repeat(repetitions);
    const scenario = createWebShellDaemonScenario({
      events: [
        assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
          id: 1,
        }),
        turnCompleteEvent('earlier-prompt', { id: 2 }),
      ],
    });
    scenario.capabilities.features.push('session_generation');
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    const explanationRequests = recordExplanationRequests(page);
    await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
    await completeReplay(daemon, scenario.sessionId, scenario.events.length);

    await dragSelection(
      page,
      page.locator('[data-web-shell-message-list] strong'),
      oldSelection,
    );
    await page.getByRole('button', { name: title, exact: true }).click();
    const { dialog, input, send, cancel } = selectionDraft(page, title);
    await input.fill(question);
    await send.click();
    await expect(dialog.getByText(error, { exact: true })).toBeVisible();
    await expect(dialog.getByText(oldSelection, { exact: true })).toBeVisible();
    await expect(input).toHaveValue(question);
    expect(explanationRequests).toEqual([]);
    expect(daemon.promptRequests()).toHaveLength(0);

    await input.fill('A shorter question');
    await expect(input).toHaveValue('A shorter question');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await cancel.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('[data-web-shell-btw-content]')).toHaveCount(0);
    await expect(
      page.getByRole('tab', { name: 'Explain', exact: true }),
    ).toHaveCount(0);
    expect(explanationRequests).toEqual([]);
    expect(daemon.promptRequests()).toHaveLength(0);
  });
}

test('keeps Explain typing and focus navigation separate from the approval mode', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentMode: 'default',
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const generation = await installSideStream(page, 'generate');
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const selection = page
    .locator('[data-web-shell-message-list] strong')
    .filter({
      hasText: oldSelection,
    });
  await dragSelection(page, selection, oldSelection);
  await selectionActions(page).explainWithoutContext.click();
  await selectionDraft(page, independent).send.click();
  await expect.poll(generation.requests).toHaveLength(1);

  const dock = page.getByRole('complementary', { name: 'Right panel' });
  const input = dock.getByRole('textbox', { name: 'Ask a follow-up' });
  await expect(input).toBeFocused();
  await page.keyboard.press('x');
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect(input).toHaveValue('x \n');

  const modeRequests = () =>
    daemon.requests.filter(({ path }) => path.endsWith('/approval-mode'));
  const modeButton = page.locator('[data-web-shell-mode-button]');
  const initialMode = await modeButton.innerText();
  await page.keyboard.press('Shift+Tab');
  await expect(input).not.toBeFocused();
  await expect(modeButton).toHaveText(initialMode);
  expect(modeRequests()).toEqual([]);

  const composer = page.locator('[data-web-shell-composer-editor] .cm-content');
  await composer.focus();
  await page.keyboard.press('Shift+Tab');
  await expect.poll(modeRequests).toHaveLength(1);
  expect(modeRequests()[0].body).toMatchObject({ mode: 'auto-edit' });

  await composer.fill('MAIN');
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText('MAIN');
  await page.setViewportSize({ width: 740, height: 960 });
  const drawer = page.getByRole('dialog', { name: 'Right panel' });
  const drawerInput = drawer.getByRole('textbox', { name: 'Ask a follow-up' });
  await expect(drawerInput).toBeVisible();
  await page.keyboard.type('X');
  await expect(composer).toHaveText('MAINX');
  await expect(composer).toBeFocused();
  await expect(drawerInput).toHaveValue('x \n');
  await drawerInput.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(drawerInput).not.toBeFocused();
  await expect(drawer.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Tab');
  await expect(drawerInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  expect(modeRequests()).toHaveLength(1);
});

test('explains only the live selection without conversation context', async ({
  page,
}, testInfo) => {
  const mainPrompt = 'Current main prompt sentinel.';
  const liveSelection = 'live selection';
  const liveSurrounding = 'Live assistant context sentinel.';
  const afterClick = 'Visible only after the action click sentinel.';
  const continuation = 'Main stream continues after stopping the explanation.';
  const hidden = 'Private reasoning sentinel.';
  const toolInput = 'Tool input sentinel.';
  const toolOutput = 'Tool output sentinel.';
  const attachment = 'attachment-sentinel.txt';
  const supplement = 'Explain "failure" in plain language.\n!literal text';
  const sideAnswer = '**Literal side answer.**';
  const followUp = 'What is an example?';
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      {
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'resource',
              attachmentId: attachment,
              size: 5,
              mimeType: 'text/plain',
            },
          },
        },
      },
      thoughtTextEvent(hidden, { id: 3 }),
      toolCallEvent(
        'tool-call',
        'read_file',
        { path: toolInput },
        { id: 4, rawOutput: { text: toolOutput } },
      ),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 5,
        branchRecordId: checkpoint,
      }),
      turnCompleteEvent('earlier-prompt', { id: 6 }),
    ],
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const generation = await installSideStream(page, 'generate');
  const otherExplanationRequests = recordExplanationRequests(page);
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const transcript = page.locator('[data-web-shell-message-list]');
  const mainSubmit = page.locator('[data-web-shell-composer-submit]');
  await expect(transcript).toContainText(oldSurrounding);
  await page.locator('[data-web-shell-composer-editor] .cm-content').click();
  await page.keyboard.insertText(mainPrompt);
  await mainSubmit.click();
  await expect.poll(() => daemon.promptRequests()).toHaveLength(1);
  const promptId = promptIdFor(
    daemon.promptRequests()[0].body as PromptRequest,
  );
  await daemon.sendEvent(
    assistantTextEvent(`${liveSurrounding} **${liveSelection}** here.`, {
      id: 7,
    }),
  );
  await expect(transcript).toContainText(mainPrompt);
  await expect(mainSubmit).toHaveAttribute('aria-label', 'esc to cancel');
  await expect(transcript).toContainText(liveSurrounding);

  const { explain, explainWithoutContext, branch } = selectionActions(page);
  const liveText = transcript
    .locator('strong')
    .filter({ hasText: liveSelection });
  await dragSelection(page, liveText, liveSelection);
  const popover = page.locator('[data-slot="popover-content"]').filter({
    has: explain,
  });
  await expect(popover.getByRole('button')).toHaveText([
    'Explain selection',
    'Explain without conversation context',
    'Branch conversation from here',
    'Copy plain text',
    'Copy Markdown',
  ]);
  await expect(branch).toBeDisabled();
  await explainWithoutContext.click();

  const {
    dialog,
    input: draftInput,
    send,
    cancel,
  } = selectionDraft(page, independent);
  const quote = dialog.getByText(liveSelection, { exact: true });
  const expectNoExplanationRequests = async () => {
    expect(await generation.requests()).toEqual([]);
    expect(otherExplanationRequests).toEqual([]);
    expect(daemon.promptRequests()).toHaveLength(1);
  };
  await expect(quote).toBeVisible();
  await expect(draftInput).toBeFocused();
  await expectNoExplanationRequests();
  await draftInput.fill('Discard this unsent question.');
  await expectNoExplanationRequests();
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  await expectNoExplanationRequests();

  const rightPanel = page.getByRole('complementary', { name: 'Right panel' });
  const tab = rightPanel.getByRole('tab', { name: 'Explain', exact: true });
  await expect(tab).toHaveCount(0);
  await dragSelection(page, liveText, liveSelection);
  await explainWithoutContext.click();
  await expect(draftInput).toHaveValue('');
  await draftInput.fill(supplement);
  await daemon.sendEvent(assistantTextEvent(`\n\n${afterClick}`, { id: 8 }));
  await expect(transcript).toContainText(afterClick);
  await expect(quote).toBeVisible();
  await expect(draftInput).toHaveValue(supplement);
  await expectNoExplanationRequests();
  await send.click();
  await expect(dialog).toHaveCount(0);

  const panel = rightPanel.getByRole('region', {
    name: 'Explain',
    exact: true,
  });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const requestPrompt = async (index: number) => {
    await expect.poll(generation.requests).toHaveLength(index + 1);
    const request = (await generation.requests())[index];
    expect(request).toMatchObject({
      path: `/session/${scenario.sessionId}/generate`,
      method: 'POST',
      accept: 'text/event-stream',
      body: { prompt: expect.any(String) },
    });
    const { prompt } = request.body as { prompt: string };
    const fields = JSON.parse(
      prompt.slice(prompt.indexOf('\n\n') + 2),
    ) as Record<string, unknown>;
    for (const excluded of [
      oldUser,
      oldSelection,
      oldSurrounding,
      mainPrompt,
      liveSurrounding,
      hidden,
      toolInput,
      toolOutput,
      attachment,
      afterClick,
    ]) {
      expect(prompt).not.toContain(excluded);
    }
    return fields;
  };
  expect(await requestPrompt(0)).toEqual({
    selection: liveSelection,
    question: supplement,
  });

  await generation.write(0, {
    v: 1,
    type: 'delta',
    requestId: 'explain-0',
    seq: 1,
    text: sideAnswer,
  });
  await expect(panel.getByText(sideAnswer, { exact: true })).toBeVisible();
  await expect(transcript).not.toContainText('Literal side answer.');
  await generation.write(0, {
    v: 1,
    type: 'done',
    requestId: 'explain-0',
    model: 'qwen-test',
    modelSource: 'main',
  });

  const input = panel.getByRole('textbox', { name: 'Ask a follow-up' });
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('placeholder', 'Ask a follow-up');
  await input.fill(followUp);
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  expect(await requestPrompt(1)).toEqual({
    selection: liveSelection,
    previousExplanations: [{ question: supplement, answer: sideAnswer }],
    followUp,
  });
  await generation.write(1, {
    v: 1,
    type: 'delta',
    requestId: 'explain-1',
    seq: 1,
    text: 'Follow-up generation is in progress.',
  });
  await expect(
    panel.getByText('Follow-up generation is in progress.'),
  ).toBeVisible();
  await expect(transcript).not.toContainText(followUp);

  await panel.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(tab).toBeVisible();
  await expect
    .poll(async () => (await generation.requests())[1].aborted)
    .toBe(true);
  await expect(mainSubmit).toHaveAttribute('aria-label', 'esc to cancel');
  await daemon.sendEvent(assistantTextEvent(`\n\n${continuation}`, { id: 9 }));
  await expect(transcript).toContainText(continuation);
  await daemon.sendEvent(turnCompleteEvent(promptId, { id: 10 }));
  await expect(mainSubmit).toHaveAttribute('aria-label', 'Send message');
  await dragSelection(page, liveText, liveSelection);
  await expect(branch).toBeDisabled();
  await expect(branch).toHaveAccessibleDescription(
    'This reply has no branch checkpoint.',
  );
  await expect(
    page.getByText('This reply has no branch checkpoint.', { exact: true }),
  ).toBeVisible();
  await expect(explainWithoutContext).toBeEnabled();
  await explain.click();
  const resizedDraft = selectionDraft(page, contextual);
  await expect(resizedDraft.input).toBeFocused();
  // The open right panel becomes a drawer at this width. It must not take
  // Escape from the draft, nor should Ctrl+B open a competing sidebar drawer.
  await page.setViewportSize({ width: 740, height: 960 });
  await resizedDraft.send.focus();
  await resizedDraft.send.press('Control+b');
  await expect(
    page.getByRole('dialog', { name: 'Workspace sidebar' }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(resizedDraft.dialog).toHaveCount(0);
  const rightPanelDrawer = page.getByRole('dialog', { name: 'Right panel' });
  const drawerTab = rightPanelDrawer.getByRole('tab', {
    name: 'Explain',
    exact: true,
  });
  await expect(drawerTab).toBeVisible();

  const permission = page.locator('[data-web-shell-permission-panel]');
  const allowOnce = permission.getByRole('radio', {
    name: 'Yes, allow once',
    exact: true,
  });
  const outcome = { outcome: 'selected', optionId: 'allow_once' } as const;
  const approve = async (approvalId: string, id: number, click = false) => {
    const previous = daemon.permissionRequests().length;
    await daemon.sendEvent(
      permissionRequestEvent(approvalId, { id, sessionId: scenario.sessionId }),
    );
    await expect(resizedDraft.dialog).toHaveCount(0);
    await expect(
      page.locator('[data-vaul-drawer] [role="tab"]').filter({
        hasText: /^Explain$/,
      }),
    ).toHaveCount(0);
    await expect(allowOnce).toBeVisible();
    // The yield must not park focus on the panel trigger either.
    await expect(
      page.getByRole('button', { name: 'Toggle right panel', exact: true }),
    ).not.toBeFocused();
    // An approval must not retarget a key still meant for the dismissed editor.
    await expect(permission.locator(':focus')).toHaveCount(0);
    await page.keyboard.press('Space');
    await page.keyboard.down('Shift');
    await page.evaluate(() => {
      const dataset = document.documentElement.dataset;
      delete dataset['e2eReverseTabPrevented'];
      window.addEventListener(
        'keydown',
        (event) => {
          window.setTimeout(() => {
            dataset['e2eReverseTabPrevented'] = String(event.defaultPrevented);
          }, 0);
        },
        { capture: true, once: true },
      );
    });
    await page.keyboard.press('Tab');
    await page.keyboard.up('Shift');
    await expect(page.locator('html')).toHaveAttribute(
      'data-e2e-reverse-tab-prevented',
      'false',
    );
    expect(daemon.permissionRequests()).toHaveLength(previous);
    if (click) {
      await allowOnce.click();
    } else {
      await allowOnce.focus();
      await page.keyboard.press('Enter');
    }
    await expect
      .poll(() => daemon.permissionRequests())
      .toHaveLength(previous + 1);
    expect(daemon.permissionRequests().at(-1)).toMatchObject({
      method: 'POST',
      path: `/session/${scenario.sessionId}/permission/${approvalId}`,
      body: { outcome },
    });
    await daemon.sendEvent({
      v: 1,
      id: id + 1,
      type: 'permission_resolved',
      data: { requestId: approvalId, outcome },
    });
    await expect(drawerTab).toBeVisible();
  };

  const drawerInput = rightPanelDrawer.getByRole('textbox', {
    name: 'Ask a follow-up',
  });
  await drawerInput.fill('Keep this unsent follow-up.');
  await expect(drawerInput).toBeFocused();
  await expect(drawerTab).toBeVisible();
  await approve('click-approval-over-open-drawer', 11, true);
  await drawerInput.focus();
  await expect(drawerInput).toBeFocused();
  await approve('keyboard-approval-over-open-drawer', 13);
  await expect(drawerInput).toHaveValue('Keep this unsent follow-up.');
  await expect(
    rightPanelDrawer.getByText(sideAnswer, { exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-web-shell-btw-content]')).toHaveCount(0);
  expect(await generation.requests()).toHaveLength(2);
  expect(otherExplanationRequests).toEqual([]);
  expect(daemon.promptRequests()).toHaveLength(1);
  expect(daemon.branchRequests()).toHaveLength(0);
  expect(
    daemon.requests.filter(
      ({ method, path }) =>
        method !== 'GET' &&
        /\/(?:cancel|approval-mode|pending-prompts|mid-turn-messages?)(?:\/|$)/.test(
          path,
        ),
    ),
  ).toEqual([]);
});

test('approval over an open Explain draft dialog does not take the next keystroke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const selection = page
    .locator('[data-web-shell-message-list] strong')
    .filter({ hasText: oldSelection });
  await dragSelection(page, selection, oldSelection);
  await selectionActions(page).explain.click();
  const draft = selectionDraft(page, contextual);
  await expect(draft.input).toBeFocused();
  await draft.input.fill('Unsent supplement.');

  const permission = page.locator('[data-web-shell-permission-panel]');
  const allowOnce = permission.getByRole('radio', {
    name: 'Yes, allow once',
    exact: true,
  });
  const previous = daemon.permissionRequests().length;
  await daemon.sendEvent(
    permissionRequestEvent('approval-over-open-draft', {
      id: 11,
      sessionId: scenario.sessionId,
    }),
  );
  await expect(draft.dialog).toHaveCount(0);
  await expect(allowOnce).toBeVisible();
  // The dismissed draft must not hand its next keystroke to the approval.
  await expect(permission.locator(':focus')).toHaveCount(0);
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  expect(daemon.permissionRequests()).toHaveLength(previous);
  await allowOnce.click();
  await expect
    .poll(() => daemon.permissionRequests())
    .toHaveLength(previous + 1);
  await daemon.sendEvent({
    v: 1,
    id: 12,
    type: 'permission_resolved',
    data: {
      requestId: 'approval-over-open-draft',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
});

test('ask-user question over an open Explain draft dialog does not take the next keystroke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const selection = page
    .locator('[data-web-shell-message-list] strong')
    .filter({ hasText: oldSelection });
  await dragSelection(page, selection, oldSelection);
  await selectionActions(page).explain.click();
  const draft = selectionDraft(page, contextual);
  await expect(draft.input).toBeFocused();
  await draft.input.fill('Unsent supplement.');

  const question = page.locator('[data-testid="question-overlay"]');
  const previous = daemon.permissionRequests().length;
  await daemon.sendEvent({
    v: 1,
    id: 11,
    type: 'permission_request',
    data: {
      requestId: 'question-over-open-draft',
      sessionId: scenario.sessionId,
      toolCall: {
        name: 'ask_user_question',
        input: {
          questions: [
            {
              question: 'Which target?',
              options: [{ label: 'Red' }, { label: 'Blue' }],
            },
          ],
        },
      },
      options: [
        { optionId: 'allow_once', label: 'Submit', kind: 'allow_once' },
        { optionId: 'cancel', label: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  await expect(draft.dialog).toHaveCount(0);
  await expect(question).toBeVisible();
  // The dismissed draft must not hand its next keystroke to the question.
  await expect(question.locator(':focus')).toHaveCount(0);
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  expect(daemon.permissionRequests()).toHaveLength(previous);
});

test('clears follow-up validation without replacing the explanation to retry', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
        branchRecordId: checkpoint,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const generation = await installSideStream(page, 'generate');
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);
  await dragSelection(
    page,
    page.locator('strong').filter({ hasText: oldSelection }),
    oldSelection,
  );
  await selectionActions(page).explainWithoutContext.click();

  const initialQuestion = 'What does the original passage mean?';
  const draft = selectionDraft(page, independent);
  await draft.input.fill(initialQuestion);
  await draft.send.click();
  await expect.poll(generation.requests).toHaveLength(1);
  await generation.write(0, {
    v: 1,
    type: 'error',
    code: 'busy',
    message: 'Try again',
  });

  const panel = page.getByRole('region', { name: 'Explain', exact: true });
  const input = panel.getByRole('textbox', { name: 'Ask a follow-up' });
  const send = panel.getByRole('button', { name: 'Send', exact: true });
  const retry = panel.getByRole('button', { name: 'Retry', exact: true });
  const alert = panel.getByRole('alert');
  const failure = 'Could not generate an explanation. Try again.';
  const tooLong =
    'This selection or question is too long. Shorten it and try again.';
  const corrected = 'Give me a second example.';
  const oversized = '例'.repeat(11000);
  const rejectAndEdit = async (requestCount: number) => {
    await input.fill(oversized);
    await send.click();
    await expect(alert).toHaveText(tooLong);
    await expect(retry).toHaveCount(0);
    expect(await generation.requests()).toHaveLength(requestCount);
    await input.fill(corrected);
    await expect(input).toHaveValue(corrected);
    expect(await generation.requests()).toHaveLength(requestCount);
  };
  await expect(alert).toHaveText(failure);
  await expect(retry).toBeVisible();
  await rejectAndEdit(1);
  await expect(alert).toHaveText(failure);
  await expect(panel.getByText(initialQuestion, { exact: true })).toBeVisible();
  await expect(retry).toBeVisible();
  await retry.click();
  await expect.poll(generation.requests).toHaveLength(2);
  const [initial, retried] = await generation.requests();
  expect(retried.body).toEqual(initial.body);
  await expect(input).toHaveValue(corrected);

  const answer = 'A concrete example from the retry.';
  await generation.write(1, {
    v: 1,
    type: 'delta',
    requestId: 'retry',
    seq: 1,
    text: answer,
  });
  await generation.write(1, {
    v: 1,
    type: 'done',
    requestId: 'retry',
    model: 'qwen-test',
    modelSource: 'main',
  });
  await expect(panel.getByText(answer, { exact: true })).toBeVisible();
  await expect(send).toBeEnabled();
  await rejectAndEdit(2);
  await expect(alert).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await send.click();
  await expect.poll(generation.requests).toHaveLength(3);
  const { prompt } = (await generation.requests())[2].body as {
    prompt: string;
  };
  expect(JSON.parse(prompt.split('\n\n')[1])).toEqual({
    selection: oldSelection,
    previousExplanations: [{ question: initialQuestion, answer }],
    followUp: corrected,
  });

  const partial = 'This follow-up was interrupted.';
  const status = panel.getByRole('status');
  await expect(status).toHaveText('Explaining…');
  await generation.write(2, {
    v: 1,
    type: 'delta',
    requestId: 'follow-up',
    seq: 1,
    text: partial,
  });
  await expect(panel.getByText(partial, { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect
    .poll(async () => (await generation.requests())[2].aborted)
    .toBe(true);
  await expect(panel.getByText(partial, { exact: true })).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(alert).toHaveCount(0);
  await expect(status).toHaveText('Explanation stopped.');

  await retry.click();
  await expect.poll(generation.requests).toHaveLength(4);
  expect((await generation.requests())[3].body).toEqual({ prompt });
  await expect(status).toHaveText('Explaining…');
  await expect(panel.getByText(partial, { exact: true })).toHaveCount(0);
  const retriedAnswer = 'A complete follow-up after retry.';
  await generation.write(3, {
    v: 1,
    type: 'delta',
    requestId: 'follow-up-retried',
    seq: 1,
    text: retriedAnswer,
  });
  await generation.write(3, {
    v: 1,
    type: 'done',
    requestId: 'follow-up-retried',
    model: 'qwen-test',
    modelSource: 'main',
  });
  await expect(status).toHaveCount(0);
  await expect(panel.getByText(retriedAnswer, { exact: true })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await input.fill('Another example?');
  await send.click();
  await expect.poll(generation.requests).toHaveLength(5);
  const next = (await generation.requests())[4].body as { prompt: string };
  expect(JSON.parse(next.prompt.split('\n\n')[1])).toEqual({
    selection: oldSelection,
    previousExplanations: [
      { question: initialQuestion, answer },
      { question: corrected, answer: retriedAnswer },
    ],
    followUp: 'Another example?',
  });
  expect(daemon.promptRequests()).toHaveLength(0);
});

for (const layout of [
  'Explain only',
  'Explain and Artifacts',
  'legacy Explain',
  'ordinary empty',
] as const) {
  test(`restores only durable right-panel state: ${layout}`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent(oldUser, { id: 1 }),
        assistantTextEvent(`**${oldSelection}**`, { id: 2 }),
        turnCompleteEvent('earlier-prompt', { id: 3 }),
      ],
    });
    scenario.capabilities.features.push(
      'session_generation',
      'session_artifacts',
    );
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    const generation = await installSideStream(page, 'generate');
    const storageKey = 'qwen-code-web-shell-right-panel-state';
    const panelKey = `${scenario.workspaceCwd}\0${scenario.sessionId}`;
    const artifacts = {
      id: `artifacts:${scenario.sessionId}`,
      kind: 'artifacts',
      title: 'Artifacts',
      sessionId: scenario.sessionId,
    };
    const mixed = layout === 'Explain and Artifacts';
    const empty = layout === 'ordinary empty';
    const legacy = layout === 'legacy Explain';
    const expected = {
      open: mixed || empty,
      activeTabId: mixed ? artifacts.id : null,
      tabs: mixed ? [artifacts] : [],
    };
    if (mixed || empty || legacy) {
      await page.addInitScript(
        ({ storageKey, panelKey, state }) => {
          if (!sessionStorage.getItem('seeded-panel')) {
            localStorage.setItem(
              storageKey,
              JSON.stringify({ [panelKey]: state }),
            );
            sessionStorage.setItem('seeded-panel', 'true');
          }
        },
        {
          storageKey,
          panelKey,
          state: {
            ...expected,
            open: !mixed,
            activeTabId: legacy ? 'explainer:legacy' : expected.activeTabId,
          },
        },
      );
    }
    if (layout === 'Explain only')
      await page.setViewportSize({ width: 740, height: 960 });
    const rightPanel = page.getByRole(
      layout === 'Explain only' ? 'dialog' : 'complementary',
      { name: 'Right panel' },
    );
    const quote = page.locator('[data-web-shell-message-list] strong', {
      hasText: oldSelection,
    });
    const artifactsTab = rightPanel.getByRole('tab', {
      name: 'Artifacts',
      exact: true,
    });
    const explainTab = rightPanel.getByRole('tab', {
      name: 'Explain',
      exact: true,
    });
    const replay = () =>
      completeReplay(daemon, scenario.sessionId, scenario.events.length);
    await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
    await replay();
    await expect(quote).toBeVisible();
    const storedState = () =>
      page.evaluate(
        ({ storageKey, panelKey }) =>
          JSON.parse(localStorage.getItem(storageKey) ?? '{}')[panelKey],
        { storageKey, panelKey },
      );
    if (!legacy && !empty) {
      await dragSelection(page, quote, oldSelection);
      await selectionActions(page).explainWithoutContext.click();
      await selectionDraft(page, independent).send.click();
      await expect(explainTab).toHaveAttribute('aria-selected', 'true');
      await expect(
        rightPanel.getByRole('textbox', { name: 'Ask a follow-up' }),
      ).toBeFocused();
      await expect.poll(generation.requests).toHaveLength(1);
      if (mixed) await expect(artifactsTab).toBeVisible();
      await expect.poll(storedState).toEqual(expected);
    }
    if (legacy) {
      await expect.poll(storedState).toEqual(expected);
    }
    const checkRestored = async () => {
      if (mixed) {
        await expect(artifactsTab).toHaveAttribute('aria-selected', 'true');
      } else if (empty) {
        await expect(rightPanel).toBeVisible();
        await expect(rightPanel.getByRole('tab')).toHaveCount(0);
      } else {
        await expect(rightPanel).toHaveCount(0);
      }
      await expect(explainTab).toHaveCount(0);
    };
    if (legacy || empty) await checkRestored();
    await page.reload();
    await replay();
    await expect(quote).toBeVisible();
    await checkRestored();
    expect(await generation.requests()).toEqual([]);
    expect(daemon.promptRequests()).toHaveLength(0);
  });
}

test('keeps a generating Explain tab and its Stop control across a same-session reload', async ({
  page,
}, testInfo) => {
  const sideAnswer = 'Answer that survives the reload.';
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const generation = await installSideStream(page, 'generate');
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const selection = page
    .locator('[data-web-shell-message-list] strong')
    .filter({ hasText: oldSelection });
  await dragSelection(page, selection, oldSelection);
  await selectionActions(page).explainWithoutContext.click();
  await selectionDraft(page, independent).send.click();
  await expect.poll(generation.requests).toHaveLength(1);

  const panel = page.getByRole('complementary', { name: 'Right panel' });
  const explainTab = panel.getByRole('tab', { name: 'Explain', exact: true });
  const stop = panel.getByRole('button', { name: 'Stop', exact: true });
  await expect(explainTab).toBeVisible();
  await expect(stop).toBeVisible();

  await generation.write(0, {
    v: 1,
    type: 'delta',
    requestId: 'explain-0',
    seq: 1,
    text: 'Partial before reload.',
  });
  await expect(
    panel.getByText('Partial before reload.', { exact: true }),
  ).toBeVisible();

  await daemon.sse.error('Simulated transport failure');
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);
  await expect(explainTab).toBeVisible();
  await expect(stop).toBeVisible();
  await expect(
    panel.getByText('Partial before reload.', { exact: true }),
  ).toBeVisible();
  expect(await generation.requests()).toHaveLength(1);
  expect((await generation.requests())[0].aborted).toBe(false);

  await generation.write(0, {
    v: 1,
    type: 'delta',
    requestId: 'explain-0',
    seq: 2,
    text: sideAnswer,
  });
  await expect(panel.getByText(sideAnswer, { exact: true })).toBeVisible();
  await generation.write(0, {
    v: 1,
    type: 'done',
    requestId: 'explain-0',
    model: 'qwen-test',
    modelSource: 'main',
  });
  await expect(stop).toHaveCount(0);
});

test('closing a generating Explain tab aborts its side stream', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const generation = await installSideStream(page, 'generate');
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const selection = page
    .locator('[data-web-shell-message-list] strong')
    .filter({ hasText: oldSelection });
  await dragSelection(page, selection, oldSelection);
  await selectionActions(page).explainWithoutContext.click();
  await selectionDraft(page, independent).send.click();
  await expect.poll(generation.requests).toHaveLength(1);

  const panel = page.getByRole('complementary', { name: 'Right panel' });
  const explainTab = panel.getByRole('tab', { name: 'Explain', exact: true });
  await expect(explainTab).toBeVisible();
  await panel.getByRole('button', { name: 'Close Explain' }).click();
  await expect(explainTab).toHaveCount(0);
  await expect
    .poll(async () => (await generation.requests())[0]?.aborted)
    .toBe(true);
});

test('session switch strips Explain-only panel state and keeps Artifacts active', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent(oldUser, { id: 1 }),
      assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
        id: 2,
      }),
      turnCompleteEvent('earlier-prompt', { id: 3 }),
    ],
    sessions: [
      {
        sessionId: 'other-chat',
        workspaceCwd: '/tmp/qwen-web-shell-e2e',
        displayName: 'other-chat',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
    artifacts: [
      {
        id: 'artifact-0',
        title: 'round-trip.md',
        kind: 'file',
        storage: 'workspace',
        source: 'tool',
        status: 'available',
        workspacePath: 'round-trip.md',
        mimeType: 'text/markdown',
        sizeBytes: 128,
        retention: 'ephemeral',
        clientRetained: false,
        toolCallId: 'make-artifacts',
        toolName: 'Artifact',
        createdAt: '2026-10-22T00:00:00Z',
        updatedAt: '2026-10-22T00:00:00Z',
      },
    ],
  });
  scenario.capabilities.features.push(
    'session_generation',
    'session_artifacts',
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const generation = await installSideStream(page, 'generate');
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const selection = page
    .locator('[data-web-shell-message-list] strong')
    .filter({ hasText: oldSelection });
  await dragSelection(page, selection, oldSelection);
  await selectionActions(page).explainWithoutContext.click();
  await selectionDraft(page, independent).send.click();
  await expect.poll(generation.requests).toHaveLength(1);
  await generation.write(0, {
    v: 1,
    type: 'delta',
    requestId: 'explain-0',
    seq: 1,
    text: 'Settled answer.',
  });
  await generation.write(0, {
    v: 1,
    type: 'done',
    requestId: 'explain-0',
    model: 'qwen-test',
    modelSource: 'main',
  });

  const panel = page.getByRole('complementary', { name: 'Right panel' });
  const explainTab = panel.getByRole('tab', { name: 'Explain', exact: true });
  await expect(explainTab).toBeVisible();
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });

  // Explain-only round trip: returning must not reopen an empty panel.
  await sidebar.getByText('other-chat').first().click();
  await completeReplay(daemon, 'other-chat', 0);
  await expect(explainTab).toHaveCount(0);
  await sidebar.getByText('E2E Harness Session').first().click();
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);
  await expect(panel).toHaveCount(0);

  // Mixed round trip: Artifacts survives the switch and stays active.
  await page.locator('[data-web-shell-artifacts-entry]').click();
  const artifactsTab = panel.getByRole('tab', {
    name: 'Artifacts',
    exact: true,
  });
  await expect(artifactsTab).toBeVisible();
  await dragSelection(page, selection, oldSelection);
  await selectionActions(page).explainWithoutContext.click();
  await selectionDraft(page, independent).send.click();
  await expect.poll(generation.requests).toHaveLength(2);
  await expect(explainTab).toBeVisible();
  await sidebar.getByText('other-chat').first().click();
  await completeReplay(daemon, 'other-chat', 0);
  await sidebar.getByText('E2E Harness Session').first().click();
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);
  await expect(artifactsTab).toBeVisible();
  await expect(artifactsTab).toHaveAttribute('aria-selected', 'true');
  await expect(explainTab).toHaveCount(0);
  // The stripped Explain tab must abort its in-flight side stream, and the
  // restored Artifacts pane must still show the session's artifact.
  expect((await generation.requests())[1].aborted).toBe(true);
  await expect(panel.getByText('round-trip.md')).toBeVisible();
});

test('branches at the selected historical checkpoint with an unsent child draft', async ({
  page,
}, testInfo) => {
  const laterAnswer = 'Later answer that must stay in the source session.';
  const sourceDraft = 'Source note';
  const branchSessionId = 'web-shell-e2e-selection-branch';
  const branchName = 'Selection checkpoint branch';
  const firstTurn = [
    userTextEvent(oldUser, { id: 1 }),
    assistantTextEvent(`${oldSurrounding} **${oldSelection}** here.`, {
      id: 2,
      branchRecordId: checkpoint,
    }),
    turnCompleteEvent('earlier-prompt', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    events: [
      ...firstTurn,
      userTextEvent('Later question', { id: 4 }),
      assistantTextEvent(laterAnswer, {
        id: 5,
        branchRecordId: '22222222-2222-4222-8222-222222222222',
      }),
      turnCompleteEvent('later-prompt', { id: 6 }),
    ],
    branch: {
      sessionId: branchSessionId,
      clientId: 'web-shell-e2e-selection-branch-client',
      displayName: branchName,
      events: firstTurn,
    },
  });
  scenario.capabilities.features.push('session_generation');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const explanationRequests = recordExplanationRequests(page);
  await page.clock.install();
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);

  const transcript = page.locator('[data-web-shell-message-list]');
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  let releaseBranch!: () => void;
  const holdBranch = new Promise<void>((resolve) => {
    releaseBranch = resolve;
  });
  const branchPath = `**/session/${scenario.sessionId}/branch`;
  await page.route(
    branchPath,
    async (route) => {
      await holdBranch;
      await route.fallback();
    },
    { times: 1 },
  );
  await expect(transcript).toContainText(laterAnswer);
  await editor.fill(sourceDraft);
  await expect(editor).toHaveText(sourceDraft);

  await dragSelection(
    page,
    transcript.locator('strong').filter({ hasText: oldSelection }),
    oldSelection,
  );
  const { explain, branch } = selectionActions(page);
  const draft = selectionDraft(page, contextual);
  await expect(explain).toBeEnabled();
  await branch.click();
  try {
    await dragSelection(
      page,
      transcript.locator('strong').filter({ hasText: oldSelection }),
      oldSelection,
    );
    await expect(branch).toBeDisabled();
    await expect(branch).toHaveAccessibleDescription(
      'A conversation branch is already being created.',
    );
    await explain.click();
    await expect(
      draft.dialog.getByText(oldSelection, { exact: true }),
    ).toBeVisible();
    await draft.input.fill('Keep this question out of the new session.');
    expect(explanationRequests).toEqual([]);
  } finally {
    releaseBranch();
  }

  await expect.poll(() => daemon.branchRequests()).toHaveLength(1);
  expect(daemon.branchRequests()[0]).toMatchObject({
    method: 'POST',
    path: `/session/${scenario.sessionId}/branch`,
  });
  expect(daemon.branchRequests()[0].body).toEqual({ atRecordId: checkpoint });
  await expect(page).toHaveURL(
    new RegExp(`/session/${branchSessionId}(?:\\?|$)`),
  );
  await completeReplay(daemon, branchSessionId, firstTurn.length);
  await expect(draft.dialog).toHaveCount(0);
  expect(daemon.requests).toContainEqual(
    expect.objectContaining({
      method: 'POST',
      path: `/session/${branchSessionId}/load`,
    }),
  );
  await expect(
    page.getByRole('banner').getByText(branchName, { exact: true }),
  ).toBeVisible();
  await expect(transcript).toContainText(oldUser);
  await expect(transcript).toContainText(oldSurrounding);
  await expect(transcript).not.toContainText(laterAnswer);
  await expect(editor).toContainText(oldSelection);
  await expect(editor).not.toContainText(oldSurrounding);
  await expect(editor).not.toContainText(sourceDraft);
  await expect(page.locator('[data-web-shell-composer-submit]')).toBeEnabled();
  // Do not let editing the draft cancel an already scheduled suggestion request.
  await page.clock.runFor(1_000);
  expect(explanationRequests).toEqual([]);
  const editedDraft = 'Edited note';
  await editor.fill(editedDraft);
  await expect(editor).toHaveText(editedDraft);
  await expect(transcript).not.toContainText(editedDraft);

  await page
    .getByRole('complementary', { name: 'Workspace sidebar' })
    .getByText(scenario.displayName, { exact: true })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/session/${scenario.sessionId}(?:\\?|$)`),
  );
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);
  await expect(transcript).toContainText(laterAnswer);
  await expect(editor).toHaveText(sourceDraft);
  await expect(draft.dialog).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(explanationRequests).toEqual([]);
});

test('keeps the captured quote after settlement but yields to a pending approval', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const explanationRequests = recordExplanationRequests(page);
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await completeReplay(daemon, scenario.sessionId, scenario.events.length);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const submit = page.locator('[data-web-shell-composer-submit]');
  await editor.fill('Start the main reply');
  await submit.click();
  await expect.poll(() => daemon.promptRequests()).toHaveLength(1);
  const promptId = promptIdFor(
    daemon.promptRequests()[0].body as PromptRequest,
  );
  await expect(submit).toHaveAttribute('aria-label', 'esc to cancel');
  await daemon.sendEvent(assistantTextEvent(`**${oldSelection}**`, { id: 10 }));
  await dragSelection(
    page,
    page.locator('[data-web-shell-message-list] strong', {
      hasText: oldSelection,
    }),
    oldSelection,
  );
  await selectionActions(page).explain.click();
  const { dialog, input } = selectionDraft(page, contextual);
  await input.fill('Keep my question through settlement');
  await daemon.sendEvent(turnCompleteEvent(promptId, { id: 11 }));
  await expect(submit).toHaveAttribute('aria-label', 'Send message');
  await expect(dialog.getByText(oldSelection, { exact: true })).toBeVisible();
  await expect(input).toHaveValue('Keep my question through settlement');
  expect(explanationRequests).toEqual([]);

  await daemon.sendEvent(
    permissionRequestEvent('approval-over-draft', {
      id: 12,
      sessionId: scenario.sessionId,
    }),
  );
  const approval = page.locator('[data-web-shell-permission-panel]');
  await expect(dialog).toHaveCount(0);
  await expect(approval).toBeVisible();
  await approval.locator('[data-option-id="cancel"]').click();
  await expect.poll(() => daemon.permissionRequests()).toHaveLength(1);
  const outcome = { outcome: 'selected', optionId: 'cancel' } as const;
  expect(daemon.permissionRequests()[0]).toMatchObject({
    method: 'POST',
    path: `/session/${scenario.sessionId}/permission/approval-over-draft`,
    body: { outcome },
  });
  await daemon.sendEvent({
    v: 1,
    id: 13,
    type: 'permission_resolved',
    data: { requestId: 'approval-over-draft', outcome },
  });
  await expect(approval).toHaveCount(0);
  await expect(dialog.getByText(oldSelection, { exact: true })).toBeVisible();
  await expect(input).toHaveValue('Keep my question through settlement');
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await dragSelection(
    page,
    page.locator('[data-web-shell-message-list] strong', {
      hasText: oldSelection,
    }),
    oldSelection,
  );
  await selectionActions(page).explain.click();
  await expect(input).toHaveValue('');
  await selectionDraft(page, contextual).cancel.click();
  await expect(dialog).toHaveCount(0);
  expect(explanationRequests).toEqual([]);
  expect(daemon.promptRequests()).toHaveLength(1);
});
