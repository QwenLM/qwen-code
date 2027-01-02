/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';

type Environment = NonNullable<ManagedAgentSessionSummary['workerEnvironment']>;

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

export function validWorkerEnvironment(value: Environment | undefined) {
  return text(value?.platform) && text(value?.arch) ? value : undefined;
}

export function ManagedWorkerEnvironment({
  environment,
}: {
  environment: Environment;
}) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();
  const {
    platform,
    arch,
    osVersion,
    shell,
    executionEnvironment,
    capabilities,
  } = environment;
  const state = (enabled: unknown) =>
    typeof enabled === 'boolean'
      ? t(enabled ? 'common.enabled' : 'common.disabled')
      : '';
  const policy = capabilities?.shell;
  const rows = [
    [
      t('about.platform'),
      [platform, text(osVersion), arch].filter(Boolean).join(' · '),
    ],
    [copy.executionEnvironment, text(executionEnvironment)],
    ['Shell', text(shell)],
    [
      copy.modelShell,
      policy === 'approval_required'
        ? copy.approvalRequired
        : policy === 'enabled' || policy === 'disabled'
          ? state(policy === 'enabled')
          : '',
    ],
    [t('at.category.files'), state(capabilities?.files)],
    ['Git', state(capabilities?.git)],
  ];
  return (
    <section
      aria-label={copy.workerEnvironment}
      className="space-y-2 rounded-md border p-3 text-sm [overflow-wrap:anywhere]"
    >
      <h3 className="font-medium">{copy.workerEnvironment}</h3>
      <dl className="space-y-1">
        {rows.map(
          ([label, value]) =>
            value && (
              <div key={label} className="grid grid-cols-2 gap-2">
                <dt className="text-muted-foreground">{label}</dt>
                <dd>
                  <bdi>{value}</bdi>
                </dd>
              </div>
            ),
        )}
      </dl>
    </section>
  );
}
