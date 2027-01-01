/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useState } from 'react';
import type { DaemonChannelDelivery } from '@qwen-code/sdk/daemon';
import {
  useChannels,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '../ui/field';
import { Input } from '../ui/input';
import styles from './ScheduledTasksDialog.module.css';

type Target = DaemonChannelDelivery['target'];
type Suggestion = Target & { label?: string };

const MAX_DELIVERIES = 16;

export function ScheduledTaskDeliveryFields({
  deliveries,
  onChange,
  multiple,
  available,
  observedContactsAvailable,
  workspaceId,
  workspaceCwd,
  workspaceMissing,
  perRun,
  disabled,
}: {
  deliveries: DaemonChannelDelivery[];
  onChange: (deliveries: DaemonChannelDelivery[]) => void;
  multiple: boolean;
  available: boolean;
  observedContactsAvailable: boolean;
  workspaceId?: string;
  workspaceCwd?: string;
  workspaceMissing: boolean;
  perRun: boolean;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const actions = useWorkspaceActions();
  const canDiscover = available && !workspaceMissing && !!workspaceCwd;
  const channels = useChannels({
    workspaceCwd,
    enabled: canDiscover,
    autoLoad: true,
  });
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [contactsLoading, setContactsLoading] = useState(false);
  const [contactsError, setContactsError] = useState(false);
  const singleTarget = deliveries[0]?.target;
  const getChannelType = (channelName: string) =>
    canDiscover && Object.hasOwn(channels.channels, channelName)
      ? channels.channels[channelName]?.config.type
      : undefined;
  const getConfiguredTarget = (channelName: string) =>
    channels.catalog.find((entry) => entry.type === getChannelType(channelName))
      ?.defaultDeliveryTarget;
  const canSuggestContacts =
    deliveries.some(({ target }) => !getConfiguredTarget(target.channelName)) &&
    (channels.data !== undefined || !!channels.error);
  useEffect(() => {
    let cancelled = false;
    setSuggestions([]);
    setContactsError(false);
    setContactsLoading(false);
    if (!canDiscover || !observedContactsAvailable || !canSuggestContacts)
      return;
    setContactsLoading(true);
    void actions.listChannelObservedContacts(workspaceId).then(
      (contacts) => {
        if (cancelled) return;
        setSuggestions([
          ...contacts.users.map((contact) => ({
            ...contact,
            type: 'user' as const,
          })),
          ...contacts.groups.map((contact) => ({
            ...contact,
            type: 'chat' as const,
          })),
        ]);
        setContactsLoading(false);
      },
      () => {
        if (cancelled) return;
        setContactsError(true);
        setContactsLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    actions,
    canDiscover,
    observedContactsAvailable,
    workspaceId,
    canSuggestContacts,
  ]);

  const names = canDiscover ? Object.keys(channels.channels) : [];
  const channelsReady =
    canDiscover &&
    channels.data !== undefined &&
    !channels.loading &&
    !channels.error;
  const namesAvailableToAdd = names.filter(
    (name) => !deliveries.some(({ target }) => target.channelName === name),
  );
  const atDeliveryLimit = deliveries.length >= MAX_DELIVERIES;
  return (
    <FieldGroup>
      <Field>
        <FieldLabel
          className={styles.fieldLabel}
          htmlFor="scheduled-task-delivery-channel"
        >
          {t(
            multiple
              ? 'scheduledTasks.delivery.addChannel'
              : 'scheduledTasks.delivery.channel',
          )}
        </FieldLabel>
        <select
          id="scheduled-task-delivery-channel"
          className={styles.select}
          value={multiple ? '' : (singleTarget?.channelName ?? '')}
          disabled={
            disabled ||
            !available ||
            (multiple && (atDeliveryLimit || namesAvailableToAdd.length === 0))
          }
          onChange={(event) => {
            const channelName = event.target.value;
            if (!channelName) {
              if (!multiple) onChange([]);
              return;
            }
            const destination = getConfiguredTarget(channelName);
            const delivery: DaemonChannelDelivery = {
              kind: 'channel',
              target: {
                channelName,
                type: destination?.type ?? 'chat',
                id: destination?.id ?? '',
              },
            };
            onChange(multiple ? [...deliveries, delivery] : [delivery]);
          }}
        >
          <option value="">
            {t(
              multiple
                ? 'scheduledTasks.delivery.chooseChannel'
                : 'scheduledTasks.delivery.off',
            )}
          </option>
          {!multiple &&
            singleTarget &&
            !names.includes(singleTarget.channelName) && (
              <option value={singleTarget.channelName}>
                {singleTarget.channelName}
              </option>
            )}
          {(multiple ? namesAvailableToAdd : names).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <FieldDescription className={styles.fieldHint}>
          {t(
            multiple
              ? 'scheduledTasks.delivery.multiHint'
              : 'scheduledTasks.delivery.hint',
          )}
        </FieldDescription>
        {multiple && atDeliveryLimit && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.limit', { count: MAX_DELIVERIES })}
          </FieldDescription>
        )}
        {!available && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.unavailable')}
          </FieldDescription>
        )}
        {available && perRun && deliveries.length > 0 && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.perRun')}
          </FieldDescription>
        )}
        {available && !canDiscover && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.error.workspaceUnavailable')}
          </FieldDescription>
        )}
        {canDiscover && channels.loading && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.loading')}
          </FieldDescription>
        )}
        {canDiscover && channels.error && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.channelsFailed')}
          </FieldDescription>
        )}
        {channelsReady && names.length === 0 && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.noChannels')}
          </FieldDescription>
        )}
      </Field>
      {deliveries.map(({ target }, index) => {
        const configuredTarget = getConfiguredTarget(target.channelName);
        return (
          <ScheduledTaskDeliveryTargetFields
            key={target.channelName}
            target={target}
            multiple={multiple}
            configuredTarget={configuredTarget}
            isGenericWebhook={
              getChannelType(target.channelName) === 'generic-webhook'
            }
            unavailable={channelsReady && !names.includes(target.channelName)}
            suggestions={suggestions}
            contactsLoading={contactsLoading}
            contactsError={contactsError}
            showObserved={
              !configuredTarget &&
              canDiscover &&
              observedContactsAvailable &&
              canSuggestContacts
            }
            disabled={disabled || !available}
            onChange={(next) => {
              onChange(
                deliveries.map((item, i) =>
                  i === index ? { ...item, target: next } : item,
                ),
              );
            }}
            onRemove={() => onChange(deliveries.filter((_, i) => i !== index))}
          />
        );
      })}
    </FieldGroup>
  );
}

function ScheduledTaskDeliveryTargetFields({
  target,
  multiple,
  configuredTarget,
  isGenericWebhook,
  unavailable,
  suggestions,
  contactsLoading,
  contactsError,
  showObserved,
  disabled,
  onChange,
  onRemove,
}: {
  target: Target;
  multiple: boolean;
  configuredTarget?: Pick<Target, 'type' | 'id'>;
  isGenericWebhook: boolean;
  unavailable: boolean;
  suggestions: Suggestion[];
  contactsLoading: boolean;
  contactsError: boolean;
  showObserved: boolean;
  disabled: boolean;
  onChange: (target: Target) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const [editingTarget, setEditingTarget] = useState(false);
  const fieldId = useId();
  const idPrefix = multiple ? fieldId : 'scheduled-task-delivery';
  const usesConfiguredTarget =
    target.type === configuredTarget?.type && target.id === configuredTarget.id;
  const hasSurroundingWhitespace = target.id !== target.id.trim();
  const matchingSuggestions = suggestions.filter(
    (suggestion) => suggestion.channelName === target.channelName,
  );
  const identity = (value: Target) =>
    `${value.channelName} · ${t(`scheduledTasks.delivery.${isGenericWebhook && value.type === 'chat' ? 'endpoint' : value.type}`)} · ${value.id}`;
  const suggestionKey = (value: Target) =>
    JSON.stringify({
      channelName: value.channelName,
      type: value.type,
      id: value.id,
    });
  const selectedSuggestion = matchingSuggestions.some(
    (suggestion) =>
      suggestion.type === target.type && suggestion.id === target.id,
  )
    ? suggestionKey(target)
    : '';
  const updateTarget = (patch: Partial<Target>) => {
    onChange({ ...target, ...patch });
  };

  const fields = (
    <>
      {!multiple && !usesConfiguredTarget && (
        <FieldDescription className={`${styles.fieldHint} min-w-0 break-all`}>
          {identity(target)}
        </FieldDescription>
      )}
      {unavailable && (
        <FieldDescription className={styles.fieldHint}>
          {t('scheduledTasks.delivery.targetUnavailable')}
        </FieldDescription>
      )}
      {configuredTarget && (
        <Field>
          {usesConfiguredTarget && (
            <FieldDescription className={styles.fieldHint}>
              {t(
                isGenericWebhook
                  ? 'scheduledTasks.delivery.configuredEndpointHint'
                  : configuredTarget.type === 'chat'
                    ? 'scheduledTasks.delivery.configuredGroupHint'
                    : 'scheduledTasks.delivery.configuredHint',
              )}
            </FieldDescription>
          )}
          {!usesConfiguredTarget && (
            <>
              <FieldDescription className={styles.fieldHint}>
                {t('scheduledTasks.delivery.differentConfiguredDestination')}
              </FieldDescription>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || unavailable}
                onClick={() => {
                  setEditingTarget(false);
                  updateTarget({
                    type: configuredTarget.type,
                    id: configuredTarget.id,
                  });
                }}
              >
                {t('scheduledTasks.delivery.useConfiguredDestination')}
              </Button>
            </>
          )}
        </Field>
      )}
      {!configuredTarget && (
        <Field>
          <FieldLabel
            className={styles.fieldLabel}
            htmlFor={`${idPrefix}-suggestion`}
          >
            {t('scheduledTasks.delivery.suggestion')}
          </FieldLabel>
          <select
            id={`${idPrefix}-suggestion`}
            className={styles.select}
            value={selectedSuggestion}
            disabled={disabled || unavailable || contactsLoading}
            onChange={(event) => {
              const selected = matchingSuggestions.find(
                (suggestion) =>
                  suggestionKey(suggestion) === event.target.value,
              );
              if (selected)
                updateTarget({ type: selected.type, id: selected.id });
            }}
          >
            <option value="">{t('scheduledTasks.delivery.manual')}</option>
            {matchingSuggestions.map((suggestion) => (
              <option
                key={suggestionKey(suggestion)}
                value={suggestionKey(suggestion)}
              >
                {suggestion.label ? `${suggestion.label} · ` : ''}
                {identity(suggestion)}
              </option>
            ))}
          </select>
          {showObserved &&
            !contactsLoading &&
            !contactsError &&
            target.id &&
            !selectedSuggestion && (
              <FieldDescription className={styles.fieldHint}>
                {t('scheduledTasks.delivery.notObserved')}
              </FieldDescription>
            )}
          {contactsLoading && (
            <FieldDescription className={styles.fieldHint}>
              {t('scheduledTasks.delivery.loadingContacts')}
            </FieldDescription>
          )}
          <FieldDescription className={styles.fieldHint}>
            {t(
              contactsError
                ? 'scheduledTasks.delivery.contactsFailed'
                : 'scheduledTasks.delivery.suggestionsHint',
            )}
          </FieldDescription>
        </Field>
      )}
      {(!usesConfiguredTarget || editingTarget) && (
        <>
          <Field>
            <FieldLabel
              className={styles.fieldLabel}
              htmlFor={`${idPrefix}-type`}
            >
              {t('scheduledTasks.delivery.type')}
            </FieldLabel>
            <select
              id={`${idPrefix}-type`}
              className={styles.select}
              value={target.type}
              disabled={disabled || unavailable}
              onChange={(event) => {
                setEditingTarget(true);
                updateTarget({
                  type: event.target.value === 'user' ? 'user' : 'chat',
                  id: '',
                });
              }}
            >
              <option value="user">{t('scheduledTasks.delivery.user')}</option>
              <option value="chat">
                {t(
                  isGenericWebhook
                    ? 'scheduledTasks.delivery.endpoint'
                    : 'scheduledTasks.delivery.chat',
                )}
              </option>
            </select>
          </Field>
          <Field>
            <FieldLabel
              className={styles.fieldLabel}
              htmlFor={`${idPrefix}-id`}
            >
              {t('scheduledTasks.delivery.id')}
            </FieldLabel>
            <Input
              id={`${idPrefix}-id`}
              value={target.id}
              disabled={disabled || unavailable}
              aria-describedby={
                hasSurroundingWhitespace
                  ? `${idPrefix}-id-whitespace`
                  : undefined
              }
              onChange={(event) => {
                setEditingTarget(true);
                updateTarget({ id: event.target.value });
              }}
            />
            {hasSurroundingWhitespace && (
              <>
                <FieldDescription
                  className={styles.fieldHint}
                  id={`${idPrefix}-id-whitespace`}
                >
                  {t('scheduledTasks.delivery.whitespace')}
                </FieldDescription>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled || unavailable}
                  onClick={() => updateTarget({ id: target.id.trim() })}
                >
                  {t('scheduledTasks.delivery.trimWhitespace')}
                </Button>
              </>
            )}
          </Field>
        </>
      )}
    </>
  );

  if (!multiple) return fields;

  return (
    <FieldSet className="min-w-0 rounded-md border border-border p-3">
      <FieldLegend
        className="max-w-full truncate px-1"
        variant="label"
        title={target.channelName}
      >
        {target.channelName}
      </FieldLegend>
      {fields}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-w-full self-start"
        disabled={disabled}
        onClick={onRemove}
      >
        <span className="truncate">
          {t('scheduledTasks.delivery.removeChannel', {
            channel: target.channelName,
          })}
        </span>
      </Button>
    </FieldSet>
  );
}
