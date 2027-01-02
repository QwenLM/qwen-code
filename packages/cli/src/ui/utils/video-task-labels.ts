/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  VideoTaskHost,
  VideoTaskSnapshot,
} from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import { getCurrentLanguage, t } from '../../i18n/index.js';

export function videoOperationLabel(operation: string) {
  switch (operation) {
    case 'text':
      return t('text to video');
    case 'frames':
      return t('frames to video');
    case 'reference':
      return t('reference to video');
    case 'edit':
      return t('video editing');
    case 'extend':
      return t('video extension');
    default:
      return operation;
  }
}

export function videoOutputLabel(
  role: VideoTaskSnapshot['outputs'][number]['role'],
) {
  return role === 'video' ? t('Video file') : t('Last frame');
}

const submissionUnconfirmed =
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.';

// Only translate known local diagnostics. Never interpret arbitrary provider
// messages as translation keys.
const videoDiagnostics = new Set([
  'Video service quota or balance exhausted. Check your credits and billing.',
  'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.',
  'Video generation failed or was canceled.',
  'Remote video task is no longer available.',
  'Video saved. Last frame unavailable.',
  'Last frame saved. Video unavailable.',
  'Some generated files could not be downloaded.',
  'Video task tracking paused. Reopen this session to retry.',
  'Restore the original video route and credentials to resume.',
  'Restore video service authorization to resume.',
  'Status temporarily unavailable. Retrying.',
  'File saved. Reopen this session to retry artifact registration.',
  'Saved output is missing or has changed.',
  'File saved. Retrying artifact registration.',
  submissionUnconfirmed,
  'Media upload failed. No video generation request was sent.',
  'Video submission timed out.',
  'Invalid JSON response. Check the Base URL and video protocol.',
]);

export function videoDiagnostic(message: string) {
  for (const hint of [
    submissionUnconfirmed,
    'Reopen this session to resume tracking.',
    'Reopen this session to resume downloading.',
  ]) {
    if (message.endsWith(' ' + hint)) {
      const reason = message.slice(0, -hint.length - 1);
      return (
        (videoDiagnostics.has(reason) ? t(reason) : reason) + ' ' + t(hint)
      );
    }
  }
  return videoDiagnostics.has(message) ? t(message) : message;
}

export function videoTaskNotice(
  task: VideoTaskSnapshot,
  event: Parameters<VideoTaskHost['notify']>[1],
  message: string,
) {
  if (getCurrentLanguage() !== 'en') {
    const { taskId } = task;
    const title =
      event === 'completed'
        ? t('Video task {{taskId}} completed.', { taskId })
        : event === 'partial'
          ? t('Video task {{taskId}} partially completed.', { taskId })
          : t('Video task {{taskId}} failed.', { taskId });
    message = [
      title,
      task.error && videoDiagnostic(task.error),
      ...task.outputs.map((output) => {
        const value =
          output.state === 'registered' && output.workspacePath
            ? `\`${output.workspacePath}\``
            : t('unavailable');
        return `${videoOutputLabel(output.role)}: ${value}`;
      }),
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (
    task.outputs.some((o) => o.role === 'video' && o.state === 'registered')
  ) {
    message += '\n' + t('Browse files with /artifacts.');
  }
  return message;
}
