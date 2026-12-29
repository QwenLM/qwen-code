import { expect, test } from './utils/test';
import {
  createTranscriptToolCallResultUpdate,
  createTranscriptToolCallStartUpdate,
} from '@qwen-code/acp-bridge/transcriptReplay';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test('completed questions stay visible outside Processed after reload', async ({
  page,
}, testInfo) => {
  const answer = 'const greeting = "hello";\nconsole.log(greeting);';
  const resultText = `User has provided the following answers:\n\n**Destination**: Staging\n**Example**: ${answer}`;
  const legacyText =
    'User has provided the following answers:\n\n**Legacy**: Legacy answer';
  const partialAnswer = 'first\n**B**: embedded';
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Please confirm the destination and example code.', {
        id: 1,
      }),
      toolCallEvent(
        'before',
        'grep_search',
        { pattern: 'before-question' },
        { id: 2 },
      ),
      {
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: createTranscriptToolCallStartUpdate({
            toolName: 'ask_user_question',
            callId: 'ask',
            status: 'in_progress',
            metadata: {
              title: 'Ask user 2 questions',
              kind: 'think',
              locations: [],
            },
            args: {
              questions: [
                {
                  header: 'Destination',
                  question: 'Where should this deploy?',
                  options: [{ label: 'Staging' }, { label: 'Production' }],
                },
                {
                  header: 'Example',
                  question: 'What code should we use?',
                  options: [{ label: 'Example' }, { label: 'Other' }],
                },
              ],
            },
          }),
        },
      },
      {
        id: 4,
        v: 1,
        type: 'session_update',
        data: {
          update: createTranscriptToolCallResultUpdate({
            toolName: 'ask_user_question',
            callId: 'ask',
            success: true,
            resultDisplay: {
              type: 'ask_user_question_answers',
              text: resultText,
              answers: [
                { question: 'Where should this deploy?', answer: 'Staging' },
                { question: 'What code should we use?', answer },
              ],
            },
            message: [
              {
                functionResponse: {
                  name: 'ask_user_question',
                  response: { output: resultText },
                },
              },
            ],
          }),
        },
      },
      {
        id: 5,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            ...createTranscriptToolCallStartUpdate({
              toolName: 'ask_user_question',
              callId: 'legacy-ask',
              status: 'completed',
              metadata: {
                title: 'Ask user 1 question',
                kind: 'think',
                locations: [],
              },
              args: {
                questions: [
                  {
                    header: 'Legacy',
                    question: 'Legacy question?',
                    options: [{ label: 'Legacy answer' }, { label: 'Other' }],
                  },
                ],
              },
            }),
            rawOutput: legacyText,
          },
        },
      },
      toolCallEvent(
        'partial-ask',
        'ask_user_question',
        {
          questions: [
            { header: 'A', question: 'Question A?' },
            { header: 'B', question: 'Question B?' },
          ],
        },
        {
          id: 6,
          rawOutput: {
            type: 'ask_user_question_answers',
            text: `User has provided the following answers:\n\n**A**: ${partialAnswer}`,
            answers: [{ question: 'Question A?', answer: partialAnswer }],
          },
        },
      ),
      toolCallEvent(
        'after',
        'grep_search',
        { pattern: 'after-question' },
        { id: 7 },
      ),
      assistantTextEvent('Confirmed. I will use those answers.', { id: 8 }),
      turnCompleteEvent('prompt-question', { id: 9 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);

  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(page.locator('[data-web-shell-root]')).toBeVisible();
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    await expect(page.getByText('Loading...')).toHaveCount(0);
    const list = page.locator('[data-web-shell-message-list]');
    const question = list.getByText('Where should this deploy?', {
      exact: true,
    });
    await expect(question).toBeVisible();
    await expect(
      list.getByText('What code should we use?', { exact: true }),
    ).toBeVisible();
    await expect(list.getByText('Staging', { exact: true })).toBeVisible();
    const questionRow = list.locator('[data-transcript-tool-call-id="ask"]');
    const codeAnswer = questionRow.locator('dd').nth(1);
    await expect(codeAnswer).toHaveText(answer);
    await expect(codeAnswer).toHaveCSS('white-space', 'pre-wrap');
    const questionBox = await question.boundingBox();
    const answerBox = await questionRow.locator('dd').first().boundingBox();
    expect(answerBox!.y).toBeGreaterThanOrEqual(
      questionBox!.y + questionBox!.height,
    );
    const userBubble = await list
      .locator('[data-web-shell-user-bubble]')
      .boundingBox();
    const answerBubble = await questionRow
      .locator('dl')
      .locator('..')
      .boundingBox();
    expect(
      Math.abs(
        userBubble!.x +
          userBubble!.width -
          answerBubble!.x -
          answerBubble!.width,
      ),
    ).toBeLessThanOrEqual(1);
    await expect(
      list.getByRole('button', { name: 'Expand steps', exact: true }),
    ).toBeVisible();
    await expect(list).not.toContainText(
      'User has provided the following answers:',
    );
    const execution = list
      .getByRole('button', { name: 'Expand steps', exact: true })
      .locator('[data-turn-execution]');
    await expect(execution).toHaveAttribute(
      'data-turn-execution-mode',
      'labeled',
    );
    await expect(
      execution.locator('[data-turn-stat="searched"]'),
    ).toHaveAttribute('aria-label', '2 searches');
    await expect(execution.locator('[data-turn-stat="searched"]')).toHaveText(
      '2 searches',
    );
    await execution.hover();
    await page.waitForTimeout(300);
    await expect(page.locator('[data-turn-summary-tooltip]')).toHaveCount(0);
    await expect(
      list.getByRole('button', { name: 'Expand steps', exact: true }),
    ).toHaveAttribute('aria-description', /2 searches.*2 tool calls/);
    await page.mouse.move(0, 0);
    const partialRow = list.locator(
      '[data-transcript-tool-call-id="partial-ask"]',
    );
    await expect(partialRow.locator('dt')).toHaveText(['Question A?']);
    await expect(partialRow.locator('dd')).toHaveText([partialAnswer]);
    await expect(partialRow).not.toContainText('Question B?');
    const legacySummary = list
      .getByRole('button')
      .filter({ hasText: '1 question' });
    await expect(legacySummary).toHaveAttribute('aria-expanded', 'false');
    const legacyBox = await legacySummary.boundingBox();
    expect(legacyBox!.x).toBeLessThan(answerBubble!.x);
    await legacySummary.click();
    const legacyRow = list.locator(
      '[data-transcript-tool-call-id="legacy-ask"]',
    );
    await expect(legacyRow).toContainText(
      'User has provided the following answers:',
    );
    await expect(legacyRow).toContainText('Legacy answer');
    await expect(legacyRow.locator('dt')).toHaveCount(0);
    await legacySummary.click();
    await expect(legacySummary).toHaveAttribute('aria-expanded', 'false');
    await expect(list).not.toContainText('before-question');
    await expect(list).not.toContainText('after-question');
    await list
      .getByRole('button', { name: 'Expand steps', exact: true })
      .click();
    await expect(question).toBeVisible();
    await expect(question).toHaveCount(1);
    await list
      .getByRole('button', { name: 'Collapse steps', exact: true })
      .click();
    await expect(question).toBeVisible();
    await expect(question).toHaveCount(1);
  }
  const liveQuestion = {
    sessionUpdate: 'tool_call',
    toolCallId: 'live-ask',
    toolName: 'ask_user_question',
    title: 'Ask user 1 question',
    kind: 'think',
    status: 'in_progress',
    rawInput: {
      questions: [
        {
          header: 'Confirm',
          question: 'Should I continue?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
    },
  };
  await daemon.sendEvent(userTextEvent('One more confirmation.', { id: 10 }));
  await daemon.sendEvent({
    id: 11,
    v: 1,
    type: 'session_update',
    data: { update: liveQuestion },
  });
  const liveRow = page.locator('[data-transcript-tool-call-id="live-ask"]');
  await expect(liveRow.locator('dt')).toHaveCount(0);
  await daemon.sendEvent({
    id: 12,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        ...liveQuestion,
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        rawOutput: {
          type: 'ask_user_question_answers',
          text: 'User has provided the following answers:\n\n**Confirm**: Yes',
          answers: [{ question: 'Should I continue?', answer: 'Yes' }],
        },
      },
    },
  });
  await expect(
    liveRow.getByText('Should I continue?', { exact: true }),
  ).toBeVisible();
  await expect(liveRow.getByText('Yes', { exact: true })).toBeVisible();
  await daemon.sendEvent(turnCompleteEvent('prompt-live-question', { id: 13 }));
  await expect(
    liveRow.getByText('Should I continue?', { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('question-message.png'),
    fullPage: true,
  });
  await daemon.sendEvent({
    id: 14,
    v: 1,
    type: 'session_update',
    data: {
      update: createTranscriptToolCallStartUpdate({
        toolName: 'ask_user_question',
        callId: 'pending-question',
        args: {},
        status: 'pending',
        metadata: {
          title: 'Ask user 1 question',
          kind: 'think',
          locations: [],
        },
        extra: { phase: 'preparing' },
      }),
    },
  });
  await daemon.sendEvent({
    id: 15,
    v: 1,
    type: 'permission_request',
    data: {
      requestId: 'pending-question',
      sessionId: scenario.sessionId,
      toolCall: {
        toolCallId: 'pending-question',
        title: 'Ask user 1 question',
        kind: 'think',
        rawInput: liveQuestion.rawInput,
        _meta: { toolName: 'ask_user_question' },
      },
      options: [{ optionId: 'submit', label: 'Submit', kind: 'allow_once' }],
    },
  });
  const panel = page.locator('[data-web-shell-ask-panel]');
  const collapse = panel.getByRole('button', { name: 'Collapse', exact: true });
  await expect(collapse).toHaveText('Collapse');
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await collapse.click();
  const expand = panel.getByRole('button', { name: 'Expand', exact: true });
  await expect(expand).toHaveText('Expand');
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expand.click();
  await expect(
    panel.getByText('Should I continue?', { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('question-toggle.png'),
    fullPage: true,
  });
  await daemon.sendEvent({
    id: 16,
    v: 1,
    type: 'permission_resolved',
    data: {
      requestId: 'pending-question',
      outcome: { outcome: 'selected', optionId: 'submit' },
    },
  });
  const pendingResult =
    'User has provided the following answers:\n\n**Confirm**: Yes';
  await daemon.sendEvent({
    id: 17,
    v: 1,
    type: 'session_update',
    data: {
      update: createTranscriptToolCallResultUpdate({
        toolName: 'ask_user_question',
        callId: 'pending-question',
        success: true,
        resultDisplay: {
          type: 'ask_user_question_answers',
          text: pendingResult,
          answers: [{ question: 'Should I continue?', answer: 'Yes' }],
        },
        message: [
          {
            functionResponse: {
              name: 'ask_user_question',
              response: { output: pendingResult },
            },
          },
        ],
      }),
    },
  });
  const submittedRow = page.locator(
    '[data-transcript-tool-call-id="pending-question"]',
  );
  await expect(submittedRow.locator('dt')).toHaveText('Should I continue?');
  await expect(submittedRow.locator('dd')).toHaveText('Yes');
  await expect(submittedRow).not.toContainText(
    'User has provided the following answers:',
  );
});

test.describe('narrow sidebar multi-question footer', () => {
  test.use({ viewport: { width: 360, height: 720 } });

  test('keeps footer compact on one row, styles Previous as secondary, and omits Next on the final step', async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      events: [
        permissionRequestEvent('narrow-multi-question', {
          id: 1,
          toolCall: {
            toolCallId: 'narrow-multi-question',
            title: 'Ask user 3 questions',
            kind: 'think',
            _meta: { toolName: 'ask_user_question' },
            rawInput: {
              questions: [
                {
                  header: '存储',
                  question: '缓存用哪种存储后端？',
                  options: [
                    { label: 'SQLite', description: '本地文件数据库' },
                    { label: 'Redis', description: '内存键值存储' },
                  ],
                },
                {
                  header: '过期',
                  question: '缓存条目保留多久？',
                  options: [
                    { label: '5 分钟', description: '短周期' },
                    { label: '1 小时', description: '长周期' },
                  ],
                },
                {
                  header: '同步',
                  question: '是否开启启动预热？',
                  options: [
                    { label: '开启', description: '启动时加载热数据' },
                    { label: '关闭', description: '按需懒加载' },
                  ],
                },
              ],
            },
          },
        }),
      ],
    });
    scenario.capabilities.features.push('session_side_task');
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.goto(
      `/session/${encodeURIComponent(scenario.sessionId)}?lang=zh-CN`,
    );
    await expect(page.locator('[data-web-shell-root]')).toBeVisible();
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: scenario.events.length,
      }),
    );

    const panel = page.locator('[data-web-shell-ask-panel]');
    await expect(panel).toBeVisible();

    const inspectFooter = () =>
      panel.evaluate((el) => {
        const panelRect = el.getBoundingClientRect();
        const actions = el.querySelector('div[class*="actions"]')!;
        const shortcuts = el.querySelector('p[class*="shortcuts"]');
        const shortcutsDisplay = shortcuts
          ? getComputedStyle(shortcuts).display
          : null;
        const buttons = Array.from(actions.querySelectorAll('button')).map(
          (b) => {
            const rect = b.getBoundingClientRect();
            const cs = getComputedStyle(b);
            return {
              text: (b.textContent || '').trim(),
              disabled: b.disabled,
              top: Math.round(rect.top),
              bottom: Math.round(rect.bottom),
              left: Math.round(rect.left),
              right: Math.round(rect.right),
              insidePanel:
                rect.left >= panelRect.left - 1 &&
                rect.right <= panelRect.right + 1 &&
                rect.bottom <= panelRect.bottom + 1,
              backgroundColor: cs.backgroundColor,
              color: cs.color,
              borderColor: cs.borderColor,
            };
          },
        );
        return { shortcutsDisplay, buttons };
      });

    // Step 1/3: shortcut hint hidden, all buttons on one row inside card, Next is primary.
    const step1 = await inspectFooter();
    expect(step1.shortcutsDisplay).toBe('none');
    expect(step1.buttons.every((b) => b.insidePanel)).toBe(true);
    const step1Tops = step1.buttons.map((b) => b.top);
    expect(Math.max(...step1Tops) - Math.min(...step1Tops)).toBeLessThanOrEqual(
      2,
    );
    const step1Next = step1.buttons.find((b) => b.text === '下一步')!;
    const step1Prev = step1.buttons.find((b) => b.text === '上一步')!;
    expect(step1Prev.disabled).toBe(true);
    expect(step1Next.disabled).toBe(false);

    // Advance to step 2/3: enabled Previous uses secondary outline styling distinct from Next.
    await panel.getByRole('button', { name: '下一步', exact: true }).click();
    await expect(panel.getByText('缓存条目保留多久？')).toBeVisible();
    const step2 = await inspectFooter();
    expect(step2.buttons.every((b) => b.insidePanel)).toBe(true);
    const step2Tops = step2.buttons.map((b) => b.top);
    expect(Math.max(...step2Tops) - Math.min(...step2Tops)).toBeLessThanOrEqual(
      2,
    );
    const step2Prev = step2.buttons.find((b) => b.text === '上一步')!;
    const step2Next = step2.buttons.find((b) => b.text === '下一步')!;
    expect(step2Prev.disabled).toBe(false);
    expect(step2Prev.backgroundColor).not.toBe(step2Next.backgroundColor);

    // Advance to step 3/3: redundant Next is omitted; Previous stays secondary while Submit is primary.
    await panel.getByRole('button', { name: '下一步', exact: true }).click();
    await expect(panel.getByText('是否开启启动预热？')).toBeVisible();
    await expect(
      panel.getByRole('button', { name: '下一步', exact: true }),
    ).toHaveCount(0);
    const step3 = await inspectFooter();
    expect(step3.buttons.every((b) => b.insidePanel)).toBe(true);
    const step3Tops = step3.buttons.map((b) => b.top);
    expect(Math.max(...step3Tops) - Math.min(...step3Tops)).toBeLessThanOrEqual(
      2,
    );
    const step3Prev = step3.buttons.find((b) => b.text === '上一步')!;
    const step3Submit = step3.buttons.find((b) => b.text === '提交')!;
    expect(step3Prev.disabled).toBe(false);
    expect(step3Submit.disabled).toBe(false);
    expect(step3Prev.backgroundColor).not.toBe(step3Submit.backgroundColor);
  });
});
