/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonTranscriptBlock,
  DaemonTextTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { expect, it } from 'vitest';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages.js';

it('keeps display-only recovery notices without an awaiting marker', () => {
  const backgroundTask = {
    taskId: 'bg_aaaa0001',
    kind: 'shell',
    status: 'cancelled',
    displayOnly: true,
  };
  const live: DaemonTextTranscriptBlock = {
    id: 'recovery-live',
    kind: 'assistant',
    text: 'Background shell bg_aaaa0001 was interrupted by daemon shutdown.',
    streaming: false,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    meta: {
      source: 'background_task_completed',
      qwenDiscreteMessage: true,
      backgroundTask,
    },
  };
  expect(transcriptBlocksToDaemonMessages([live])).toMatchObject([
    {
      role: 'system',
      source: 'background_task_completed',
      data: { awaitingProcessing: false, displayOnly: true },
    },
  ]);
  const history = {
    id: 'recovery-history',
    kind: 'status',
    source: 'background_task_completed',
    text: 'Background shell bg_aaaa0001 was interrupted by session close.',
    data: backgroundTask,
    clientReceivedAt: 2,
    createdAt: 2,
    updatedAt: 2,
  } as unknown as DaemonTranscriptBlock;
  expect(transcriptBlocksToDaemonMessages([history])).toMatchObject([
    {
      role: 'system',
      source: 'background_task_completed',
      data: { awaitingProcessing: false, displayOnly: true },
    },
  ]);
});
