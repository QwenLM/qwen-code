/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from 'react';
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
  // Read the transcript when a row asks instead of subscribing here, so the
  // host does not re-render on every transcript change; the rewindable set is
  // rebuilt once per snapshot and each row lookup stays O(1).
  const rewindable = useRef<
    | { blocks: readonly DaemonTranscriptBlock[]; ids: ReadonlySet<string> }
    | undefined
  >(undefined);
  const canOpen = useCallback(
    (messageId: string) => {
      const blocks = store.getSnapshot().blocks;
      if (rewindable.current?.blocks !== blocks) {
        rewindable.current = { blocks, ids: rewindableUserBlockIds(blocks) };
      }
      return rewindable.current.ids.has(messageId);
    },
    [store],
  );
  const clearTarget = useCallback(() => setTargetPromptId(undefined), []);
  return { targetPromptId, clearTarget, open, canOpen };
}
