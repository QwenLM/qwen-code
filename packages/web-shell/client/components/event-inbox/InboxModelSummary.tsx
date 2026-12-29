/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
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
  const decision =
    modelServiceId && isInboxHttpModelId(modelServiceId)
      ? models?.find(({ id }) => id === modelServiceId)?.label || modelServiceId
      : modelServiceId;
  const noCreation =
    !session.allowCreate || session.strategy === 'existing_only';

  return (
    <dl className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-x-3 gap-y-1 text-xs [overflow-wrap:anywhere]">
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
            {unavailableModels?.modelServiceId ?? decision ?? label('choose')}
          </bdi>
          {unavailableModels?.modelServiceId && ` · ${label('unavailable')}`}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">
          {label('executionModelServiceId')}
        </dt>
        <dd>
          <bdi>
            {unavailableModels?.executionModelServiceId ??
              executionModelServiceId ??
              copy.defaultModel}
          </bdi>
          {unavailableModels?.executionModelServiceId &&
            ` · ${label('unavailable')}`}
          {noCreation && ` · ${copy.inactive}`}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">{label('pools')}</dt>
        <dd className="tabular-nums">
          {settings.modelPools?.length ?? 0} · {copy.configOnly}
        </dd>
      </div>
    </dl>
  );
}
