/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxAgentSettingsView,
  DaemonInboxAgentState,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { inboxModelSummaryMessages } from './inbox-model-summary-messages';

type Props = {
  view: DaemonInboxAgentSettingsView;
  models?: DaemonInboxAgentState['models'];
};

export function InboxModelSummary({ view, models }: Props) {
  const { language, t } = useI18n();
  const copy = inboxModelSummaryMessages[language];
  const label = (key: string) => t(`eventInbox.schedulerSettings.${key}`);
  const { settings, unavailableModels } = view;
  const mode = unavailableModels?.mode ?? settings.mode;
  const { session, modelServiceId, executionModelServiceId } = settings;
  const modelLabel = (id?: string) => {
    if (!id) return undefined;
    const name = models
      ?.find(({ id: modelId }) => modelId === id)
      ?.label?.trim();
    return name || id;
  };
  const noCreation =
    !session.allowCreate || session.strategy === 'existing_only';

  return (
    <dl className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 text-xs [overflow-wrap:anywhere] @2xl:grid-cols-4">
      <div>
        <dt className="text-muted-foreground">{copy.savedMode}</dt>
        <dd>
          {label(mode)}
          {unavailableModels && mode !== 'off' && ` · ${copy.paused}`}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">{label('modelServiceId')}</dt>
        <dd>
          <bdi>
            {modelLabel(unavailableModels?.modelServiceId ?? modelServiceId) ??
              label('choose')}
          </bdi>
          {unavailableModels?.modelServiceId && ` · ${label('unavailable')}`}
        </dd>
      </div>
      {(unavailableModels?.executionModelServiceId ||
        ((mode === 'assist' || mode === 'automatic') &&
          (!noCreation || executionModelServiceId))) && (
        <div>
          <dt className="text-muted-foreground">
            {label('executionModelServiceId')}
          </dt>
          <dd>
            <bdi>
              {modelLabel(
                unavailableModels?.executionModelServiceId ??
                  executionModelServiceId,
              ) ?? copy.defaultModel}
            </bdi>
            {unavailableModels?.executionModelServiceId &&
              ` · ${label('unavailable')}`}
            {noCreation && ` · ${copy.inactive}`}
          </dd>
        </div>
      )}
      {!!settings.modelPools?.length && (
        <div>
          <dt className="text-muted-foreground">{label('pools')}</dt>
          <dd className="tabular-nums">{settings.modelPools.length}</dd>
        </div>
      )}
    </dl>
  );
}
