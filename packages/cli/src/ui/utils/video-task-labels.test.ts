/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it } from 'vitest';
import type { VideoTaskSnapshot } from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import { setLanguageAsync, SUPPORTED_LANGUAGES, t } from '../../i18n/index.js';
import {
  videoDiagnostic,
  videoOperationLabel,
  videoTaskNotice,
} from './video-task-labels.js';

const task: VideoTaskSnapshot = {
  taskId: 'vid_123',
  sessionId: 'session',
  toolCallId: 'call',
  createdAt: 1,
  operation: 'text',
  phase: 'completed',
  outputs: [
    { role: 'video', state: 'registered', workspacePath: 'clips/视频 1.mp4' },
  ],
  active: false,
  canRetry: false,
};

afterEach(async () => {
  await setLanguageAsync('en');
});

it.each(SUPPORTED_LANGUAGES.filter(({ code }) => code !== 'en'))(
  'localizes the complete video notice and artifact picker in $code',
  async ({ code }) => {
    await setLanguageAsync(code);
    const notice = videoTaskNotice(
      task,
      'completed',
      'Video task vid_123 completed.',
    );
    expect(notice).toContain('vid_123');
    expect(notice).toContain('`clips/视频 1.mp4`');
    expect(notice).toContain('/artifacts');
    expect(notice).not.toMatch(/Video task|Video file|Browse files|\{\{/);
    expect(t('Loading artifacts…')).not.toBe('Loading artifacts…');
    const hint =
      'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.';
    expect(
      videoDiagnostic(
        'Media upload failed. No video generation request was sent.',
      ),
    ).not.toContain('Media upload failed');
    for (const reason of [
      'Video submission timed out.',
      'Invalid JSON response. Check the Base URL and video protocol.',
    ]) {
      expect(videoDiagnostic(reason + ' ' + hint)).toBe(
        t(reason) + ' ' + t(hint),
      );
      expect(t(reason)).not.toBe(reason);
    }
    expect(videoDiagnostic('provider text ' + hint)).toBe(
      'provider text ' + t(hint),
    );
  },
);

it('labels known video operations and preserves unknown operations', async () => {
  await setLanguageAsync('zh');
  expect(
    ['text', 'frames', 'reference', 'edit', 'extend', 'other'].map(
      videoOperationLabel,
    ),
  ).toEqual([
    '文生视频',
    '首尾帧生视频',
    '参考生视频',
    '视频编辑',
    '视频续写',
    'other',
  ]);
});

it('keeps unregistered paths private and translates partial delivery details', async () => {
  await setLanguageAsync('zh');
  const notice = videoTaskNotice(
    {
      ...task,
      phase: 'partial',
      error: 'Video saved. Last frame unavailable.',
      outputs: [
        ...task.outputs,
        { role: 'lastFrame', state: 'saved', workspacePath: 'pending.png' },
      ],
    },
    'partial',
    'Video task vid_123 partial.',
  );
  expect(notice).toBe(
    [
      '视频任务 vid_123 已部分完成。',
      '视频已保存，尾帧不可用。',
      '视频文件: `clips/视频 1.mp4`',
      '尾帧: 不可用',
      '使用 /artifacts 查看文件。',
    ].join('\n'),
  );
});

it('retains provider errors and omits the browse hint for failed downloads', async () => {
  await setLanguageAsync('zh-TW');
  const notice = videoTaskNotice(
    {
      ...task,
      phase: 'download_failed',
      error: 'Quota exceeded (429)',
      outputs: [{ role: 'video', state: 'download_failed' }],
    },
    'failed',
    'Video task vid_123 failed.',
  );
  expect(notice).toBe(
    '影片任務 vid_123 失敗。\nQuota exceeded (429)\n影片檔案: 無法使用',
  );
});

it('localizes quota and recovery guidance without rewriting provider details', async () => {
  await setLanguageAsync('zh');
  expect(
    videoDiagnostic(
      'Video service quota or balance exhausted. Check your credits and billing. Reopen this session to resume downloading.',
    ),
  ).toBe(
    '视频服务额度已用完或余额不足，请检查剩余额度和账单。 请重新打开此会话以继续下载。',
  );
  expect(
    videoDiagnostic('429 (ref #42) Reopen this session to resume tracking.'),
  ).toBe('429 (ref #42) 请重新打开此会话以继续跟踪任务。');
});
