/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useState } from 'react';
import { useTranscriptStore } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonTranscriptBlock } from '@qwen-code/web-shell/daemon-react-sdk';
import type { getTranslator } from '../i18n';
import {
  rewindableUserBlockIds,
  rewindPromptIdForMessage,
} from '../utils/userBlocks';

/**
 * The rewind-to-here action on user messages: resolves a message to the
 * daemon prompt the rewind dialog targets and opens the dialog preselected on
 * it. `/rewind` clears the target so the dialog opens without a selection.
 */
export function useRewindToUserMessage(
  blocks: readonly DaemonTranscriptBlock[],
  requireActiveSession: () => boolean,
  pushToast: (tone: 'error', message: string) => void,
  setShowDialog: (show: boolean) => void,
  t: ReturnType<typeof getTranslator>,
) {
  const store = useTranscriptStore();
  const [targetPromptId, setTargetPromptId] = useState<string | undefined>();
  const open = useCallback(
    (messageId: string) => {
      if (!requireActiveSession()) return;
      const promptId = rewindPromptIdForMessage(
        store.getSnapshot().blocks,
        messageId,
      );
      if (!promptId) {
        pushToast('error', t('rewind.targetUnavailable'));
        return;
      }
      setTargetPromptId(promptId);
      setShowDialog(true);
    },
    [pushToast, requireActiveSession, setShowDialog, store, t],
  );
  const rewindableIds = useMemo(() => rewindableUserBlockIds(blocks), [blocks]);
  const canOpen = useCallback(
    (messageId: string) => rewindableIds.has(messageId),
    [rewindableIds],
  );
  const clearTarget = useCallback(() => setTargetPromptId(undefined), []);
  return { targetPromptId, clearTarget, open, canOpen };
}
