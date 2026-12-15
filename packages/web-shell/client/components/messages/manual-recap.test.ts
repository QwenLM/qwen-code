import { describe, expect, it, vi } from 'vitest';
import { getTranslator, loadLanguage } from '../../i18n';
import {
  fillRecapDraft,
  hasRecapSource,
  recapEvidence,
  recapFailureKey,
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
  it.each([
    ['insufficient_context', 'recap.empty'],
    ['model_unavailable', 'recap.modelUnavailable'],
    ['generation_failed', 'recap.failed'],
    ['cancelled', 'recap.cancelled'],
    [undefined, 'recap.unavailable'],
    ['future', 'recap.unavailable'],
  ])('maps %s without guessing', (outcome, key) => {
    expect(recapFailureKey(outcome)).toBe(key);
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
      ).toEqual({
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
        'unknown',
        'request',
        'answer',
        'draft',
        'sourceMissing',
        'draftBlocked',
        'modelUnavailable',
        'cancelled',
        'unavailable',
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
