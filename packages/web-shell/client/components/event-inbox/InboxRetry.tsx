/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
  useTranscriptStore,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonTranscriptBlock,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { isRetryableTurnErrorKind } from '../../adapters/transcriptToMessages';
import { useI18n } from '../../i18n';
import { getRetryableTurnError } from '../../utils/promptAdmission';
import {
  idleRecoverySession,
  isModelTurnError,
  TurnModelSwitch,
  type RecoveryModels,
} from '../TurnModelSwitch';
import type { SessionCard } from '../overview/overview-model';
import { Button } from '../ui/button';

export function inboxRetryTarget(blocks: readonly DaemonTranscriptBlock[]) {
  const error = getRetryableTurnError(blocks);
  if (
    error?.kind !== 'error' ||
    !error.promptId ||
    error.backgroundTurn ||
    !isRetryableTurnErrorKind(error.errorKind, error.code)
  )
    return;
  const user = blocks[blocks.lastIndexOf(error) - 1];
  if (
    user?.kind !== 'user' ||
    user.promptId !== error.promptId ||
    user.backgroundTurn ||
    user.parentToolCallId ||
    user.agent ||
    user.meta?.source ||
    user.meta?.inputAnnotations?.length ||
    user.meta?.sourceAnnotation ||
    user.images?.length ||
    user.files?.length ||
    user.resourceLinks?.length ||
    !user.text.trim() ||
    /^[!/]/.test(user.text.trimStart())
  )
    return;
  return { error, user };
}

export function InboxRetry({
  card,
  models,
  blocks,
}: {
  card: SessionCard;
  models: RecoveryModels;
  blocks: readonly DaemonTranscriptBlock[];
}) {
  const { t } = useI18n();
  const connection = useConnection();
  const actions = useActions();
  const store = useTranscriptStore();
  const guard = useDaemonSessionOwnerGuard();
  const [failed, setFailed] = useState(false);
  const standalone = card.sourceType === 'standalone';
  const target = inboxRetryTarget(blocks);
  if (
    !target ||
    connection.status !== 'connected' ||
    connection.sessionId !== card.sessionId ||
    connection.context?.sessionId !== card.sessionId ||
    connection.catchingUp ||
    connection.loadingTranscript ||
    standalone !== (connection.sessionContext?.kind === 'standalone') ||
    (!standalone &&
      (connection.workspaceCwd ?? connection.context.workspaceCwd) !==
        card.workspaceCwd)
  )
    return null;
  const { user, error } = target;
  const owner = guard.capture({ includeRecovery: true });
  const current = () => {
    const tail = inboxRetryTarget(store.getSnapshot().blocks);
    return (
      owner.isCurrent() &&
      tail?.error.id === error.id &&
      tail.error.promptId === error.promptId &&
      tail.user.id === user.id &&
      tail.user.text === user.text
    );
  };
  const confirm = () =>
    current() &&
    window.confirm(`${t('common.retry')} · ${card.label}\n\n${user.text}`) &&
    current();
  const busy = t('managed.model.busy');
  const validateStatus = (status: DaemonSessionSummary) =>
    current() &&
    (standalone
      ? status.sourceType === 'standalone'
      : status.sourceType !== 'standalone' &&
        status.workspaceCwd === card.workspaceCwd) &&
    !status.isWaitingForPermission &&
    !status.isWaitingForUserQuestion &&
    !status.isArchived &&
    (!status.turnError || status.turnError.message === error.text);
  const retry = async () => {
    if (models.lock.current || !current()) return;
    models.lock.current = true;
    setFailed(false);
    try {
      await actions.sendPrompt(user.text, {
        retry: true,
        optimisticUserMessage: false,
        idempotencyKey: `inbox-retry-${error.promptId}`,
        beforeDispatch: async (clientId) => {
          const status = await models.client.sessionStatus(
            card.sessionId,
            clientId,
          );
          if (
            !idleRecoverySession(status, card.sessionId, 'retry') ||
            !validateStatus(status)
          )
            throw new Error(busy);
        },
      });
    } catch {
      if (current()) setFailed(true);
    } finally {
      models.lock.current = false;
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="inbox-retry"
        onClick={() => {
          if (!models.lock.current && confirm()) void retry();
        }}
      >
        {t('common.retry')}
      </Button>
      {isModelTurnError(error) && (
        <TurnModelSwitch
          key={error.id}
          {...models}
          validateStatus={validateStatus}
          action="retry"
          confirmBeforeSwitch={confirm}
          onRecover={() => void retry()}
        />
      )}
      {failed && <span role="alert">{t('session.recovery.failed')}</span>}
    </div>
  );
}
