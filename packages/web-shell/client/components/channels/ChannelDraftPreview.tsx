/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonChannelTypeDescriptor } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  hasDescriptorPrivatePolicy,
  type ChannelEditorDraft,
} from './channel-editor-state';
import {
  isPrivateOnlyChannelType,
  isRepositoryOnlyChannelType,
} from './channel-platform';

const policies = ['open', 'disabled', 'pairing', 'allowlist'];
const scopes = ['user', 'single', 'chat_thread', 'thread'];
const directOnlyChannelTypes = new Set(['wecom-callback', 'weixin']);

export function ChannelDraftPreview({
  descriptor,
  draft,
}: {
  descriptor: DaemonChannelTypeDescriptor;
  draft: Pick<ChannelEditorDraft, 'values' | 'privatePolicy'>;
}) {
  const { t } = useI18n();
  const parts: string[] = [];
  for (const key of ['privatePolicy', 'groupPolicy', 'sessionScope'] as const) {
    if (key === 'privatePolicy' && isRepositoryOnlyChannelType(descriptor.type))
      continue;
    if (
      key === 'groupPolicy' &&
      (isPrivateOnlyChannelType(descriptor.type) ||
        directOnlyChannelTypes.has(descriptor.type))
    )
      continue;
    const fallback =
      key === 'privatePolicy' && !hasDescriptorPrivatePolicy(descriptor);
    const value = fallback ? draft.privatePolicy : draft.values[key];
    const scope = key === 'sessionScope';
    if (
      typeof value !== 'string' ||
      !(scope ? scopes : policies).includes(value)
    )
      continue;
    if (
      !fallback &&
      !descriptor.fields.some(
        (field) =>
          field.key === key &&
          field.kind === 'enum' &&
          field.options?.some((option) => option.value === value),
      )
    )
      continue;
    const label = `channels.editor.field.shared.${key}`;
    const conflictsWithNamedTasks =
      scope && draft.values['multiSession'] === true && value !== 'user';
    parts.push(
      `${t(label)}: ${t(`${label}.option.${value}`)}${
        conflictsWithNamedTasks
          ? ` (${t('channels.editor.draftPreview.incompatibleWithNamedTasks')})`
          : ''
      }`,
    );
  }
  return parts.length ? (
    <output className="mt-2 text-xs text-muted-foreground wrap-anywhere">
      <strong className="text-foreground">
        {t('channels.editor.draftPreview')}
      </strong>
      {' · '}
      {parts.join(' · ')}
    </output>
  ) : null;
}
