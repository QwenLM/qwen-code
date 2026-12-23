import { describe, expect, it, vi } from 'vitest';
import { getTranslator, loadLanguage } from '../../i18n';
import {
  captureManualRecap,
  fillRecapDraft,
  hasRecapSource,
  recapEvidence,
} from './manual-recap';

const request = {
  id: 'u',
  role: 'user',
  content: 'Review',
  promptId: 'p',
} as const;
const answer = {
  id: 'a',
  role: 'assistant',
  content: 'Done: built\nNext: test',
} as const;

describe('manual recap', () => {
  const backgroundTurn = {
    kind: 'shell',
    taskId: 't',
    turnId: 'b',
    startedAt: 1,
  } as const;
  const agentMessage = { kind: 'agent_message' } as const;

  it('keeps explicit labels outside matching fences', () => {
    const content =
      'Done: built\n````ts\n```\nNext: bad\n~~~\n````\nNext: test';
    expect(recapEvidence([request, { ...answer, content }])).toMatchObject({
      done: 'built',
      next: 'test',
      answerId: 'a',
    });
  });

  it('recognizes emphasized values and plural next steps', () => {
    const content = 'Done: **built**\nNext steps: **review the sample file**';
    expect(recapEvidence([request, { ...answer, content }])).toMatchObject({
      done: 'built',
      next: 'review the sample file',
    });
  });

  it('captures and revalidates a turn with many intermediate rows', () => {
    const messages = [
      request,
      ...Array.from({ length: 100 }, (_, i) => ({
        role: 'thinking' as const,
        id: `t${i}`,
        content: '...',
      })),
      answer,
    ];
    const evidence = recapEvidence(messages);
    expect(evidence?.next).toBe('test');
    expect(hasRecapSource(messages, evidence!, 'a')).toBe(true);
  });

  it.each([
    { source: 'local_command' },
    { content: ' /stats' },
    { content: '!pwd' },
    { agentMessage: { kind: 'agent_mention' } as const },
    {
      sentFrom: {
        type: 'source',
        sessionId: 's',
        workspaceCwd: '/tmp',
      } as const,
    },
    { backgroundTurn },
  ])('ignores non-prompt rows %o', (override) => {
    const echo = { ...request, id: 'echo', ...override };
    expect(recapEvidence([echo])).toBeUndefined();
    expect(recapEvidence([request, answer, echo])?.answerId).toBe('a');
  });

  it.each([
    { backgroundTurn },
    { agentMessage },
    { source: 'slash_command' },
    { parentToolCallId: 'tool' },
    { promptId: 'other' },
    { isStreaming: true },
  ])('skips ineligible assistant rows %o', (override) => {
    const other = {
      ...answer,
      id: 'b',
      content: 'Next: unrelated',
      ...override,
    };
    expect(recapEvidence([request, other])?.answerId).toBeUndefined();
    expect(recapEvidence([request, answer, other])?.next).toBe('test');
  });

  it('checks write access and live source text at click time', () => {
    const messages = [request, { ...answer, content: 'Next: test\nOriginal' }];
    let writable = false;
    const editor = {
      getText: () => '',
      hasInput: () => false,
      isShellMode: () => false,
      setText: vi.fn(),
    };
    const dismiss = vi.fn();
    let current = true;
    const card = captureManualRecap({
      messages: () => messages,
      current: () => current,
      dismiss,
      locate: () => true,
      canWrite: () => writable,
      editor: () => editor,
    })!;
    expect(card.evidence).not.toHaveProperty('requestText');
    expect(card.evidence).not.toHaveProperty('answerText');
    expect(card.draft()).toBe(false);
    expect(editor.setText).not.toHaveBeenCalled();
    writable = true;
    expect(card.draft()).toBe(true);
    messages[1] = { ...answer, content: 'Next: test\nReplaced' };
    expect(card.draft()).toBe(false);
    expect(editor.setText).toHaveBeenCalledExactlyOnceWith('test');
    current = false;
    card.dismiss();
    expect(dismiss).not.toHaveBeenCalled();
    current = true;
    card.dismiss();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('does not pair an untagged reply to another sender with the previous prompt', () => {
    const peer = {
      ...request,
      id: 'peer',
      sentFrom: {
        type: 'source' as const,
        sessionId: 'other',
        workspaceCwd: '/tmp',
      },
    };
    const other = { ...answer, id: 'foreign', content: 'Next: wrong' };
    expect(recapEvidence([request, answer, peer, other])?.next).toBe('test');
    expect(recapEvidence([request, peer, other])?.next).toBeUndefined();
  });

  it('ignores fenced examples in list items', () => {
    const content = '- ```ts\n  Next: decoy\n  ```\nNext: test';
    expect(recapEvidence([request, { ...answer, content }])?.next).toBe('test');
  });

  it('rejects edits beyond the display limit', () => {
    const content = 'x'.repeat(201);
    const evidence = recapEvidence([{ ...request, content }, answer])!;
    const changed = [{ ...request, content: content + '!' }, answer];
    expect(hasRecapSource(changed, evidence, 'u')).toBe(false);
    expect(hasRecapSource(changed, evidence, 'a')).toBe(false);
  });

  it.each([
    ['en', 'Completed', 'Blockers', 'Next step', 'Draft next step'],
    ['zh-CN', '已完成', '阻塞', '下一步', '将下一步填入草稿'],
    ['zh-TW', '已完成', '阻礙', '下一步', '將下一步填入草稿'],
    [
      'ru',
      'Выполнено',
      'Препятствия',
      'Следующий шаг',
      'Следующий шаг в черновик',
    ],
    [
      'ar',
      'تم إنجازه',
      'العوائق',
      'الخطوة التالية',
      'إضافة الخطوة التالية إلى المسودة',
    ],
  ] as const)(
    'extracts localized lines and has localized actions in %s',
    async (language, done, blocked, next, draft) => {
      await loadLanguage(language);
      const t = getTranslator(language);
      expect(t('recap.draft')).toBe(draft);
      expect(
        recapEvidence([
          request,
          {
            ...answer,
            content: `- **${done}:** built\r\n${blocked}： approval\n**${next}**: test`,
          },
        ]),
      ).toMatchObject({
        requestId: 'u',
        answerId: 'a',
        goal: 'Review',
        done: 'built',
        blocked: 'approval',
        next: 'test',
      });
      for (const key of [
        'goal',
        'done',
        'blocked',
        'next',
        'request',
        'answer',
        'draft',
        'sourceMissing',
        'draftBlocked',
        'unavailable',
        'dismiss',
      ]) {
        const name = `recap.${key}`;
        expect(t(name)).not.toBe(name);
        if (language !== 'en')
          expect(t(name)).not.toBe(getTranslator('en')(name));
      }
    },
  );

  it('does not carry an old step across turns or infer completion', () => {
    expect(recapEvidence([answer])).toBeUndefined();
    expect(recapEvidence([answer, request])?.next).toBeUndefined();
    expect(
      recapEvidence([request, { ...answer, content: 'I might have finished' }])
        ?.done,
    ).toBeUndefined();
    expect(
      recapEvidence([request, { ...answer, content: 'Next: A\nNext: B' }])
        ?.next,
    ).toBeUndefined();
    expect(recapEvidence([{ ...request, content: '/recap' }])).toBeUndefined();
  });

  it.each([
    { isStreaming: true },
    { source: 'slash_command' },
    { promptId: 'other' },
    { parentToolCallId: 'tool' },
    { content: '```\nNext: test\n```' },
    { content: '    Next: test' },
    { content: `Next: ${'x'.repeat(301)}` },
    { content: `Done: ok\n${'x'.repeat(32000)}` },
    { content: '~~~ts\nNext: ignored' },
    { content: '```\n```not a closer\nNext: ignored' },
    { content: '  \tNext: ignored' },
  ])('ignores unsafe or unrelated evidence %o', (override) => {
    expect(
      recapEvidence([request, { ...answer, ...override }])?.answerId,
    ).toBeUndefined();
  });

  it('binds both source IDs and quotations even when IDs are reused', () => {
    const evidence = recapEvidence([request, answer])!;
    expect(
      hasRecapSource(
        [request, answer, { ...request, id: 'new' }],
        evidence,
        'a',
      ),
    ).toBe(true);
    expect(hasRecapSource([request, answer], evidence, 'u')).toBe(true);
    expect(hasRecapSource([request], evidence, 'a')).toBe(false);
    expect(
      hasRecapSource(
        [request, { ...answer, content: 'Next: skip' }],
        evidence,
        'a',
      ),
    ).toBe(false);
    expect(
      hasRecapSource(
        [{ ...request, content: 'changed' }, answer],
        evidence,
        'a',
      ),
    ).toBe(false);
  });

  it('only fills an empty ordinary editor with an explicit step', () => {
    const editor = {
      getText: () => '',
      hasInput: () => false,
      isShellMode: () => false,
      setText: vi.fn(),
    };
    for (const next of [
      '/clear',
      '!echo hi',
      '@agent',
      'unknown',
      '未知',
      'None.',
      'لا يوجد',
    ])
      expect(fillRecapDraft(editor, next)).toBe(false);
    for (const override of [
      { getText: () => ' ' },
      { hasInput: () => true },
      { isShellMode: () => true },
    ])
      expect(fillRecapDraft({ ...editor, ...override }, 'test')).toBe(false);
    expect(editor.setText).not.toHaveBeenCalled();
    expect(fillRecapDraft(editor, 'test')).toBe(true);
    expect(editor.setText).toHaveBeenCalledExactlyOnceWith('test');
  });
});
