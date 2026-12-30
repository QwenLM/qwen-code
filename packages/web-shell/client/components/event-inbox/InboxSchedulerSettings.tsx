/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { InboxSettingsNavigation } from './InboxSettingsNavigation';
import { InboxModelSummary } from './InboxModelSummary';
import { inboxSettingsErrors } from './inbox-settings-errors';
import { InboxModelPicker } from './InboxModelPicker';
import { InboxModelPools } from './InboxModelPools';
import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import type {
  DaemonInboxAgentSettings as Settings,
  DaemonInboxAgentSettingsView,
  DaemonInboxAgentState,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

type Ref = { id: string; version: string; workspaceId?: string };
type Props = {
  view: DaemonInboxAgentSettingsView;
  models?: DaemonInboxAgentState['models'];
  busy: boolean;
  refs: Ref[];
  onSave: (settings: Settings) => void;
  onPreview: (
    settings: Settings,
    eventRefs: Array<{ id: string; version: string }>,
  ) => void;
  onEdit: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onRefreshModels?: () => void;
  onDiscard?: () => void;
  resetKey?: number;
  draftPolicy?: { key: number; revision: number; policy: Policy };
};
type EditorProps = Props & {
  section: string;
  onSectionChange: (section: string) => void;
};
type Policy = Settings['policies'][number];
const actions: Policy['allowedActions'] = [
  'defer',
  'escalate_human',
  'dismiss_event',
  'complete_case',
  'dispatch_playbook',
  'resume_session',
  'archive_session',
  'create_session',
];
const modes = ['off', 'observe', 'assist', 'automatic'] as const;
const grid =
  'grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2';
const row = 'flex flex-wrap items-center gap-x-4 gap-y-2';
const panel = 'grid min-w-0 gap-2 rounded-md border p-2';

function replace<T>(items: T[], index: number, value: T) {
  return items.map((item, i) => (i === index ? value : item));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

function normalizeForCompare(settings: Settings): Settings {
  const ids = (values: string[]) =>
    values.map((id) => id.trim()).filter(Boolean);
  const next = { ...settings };
  if (!next.modelPools?.length) delete next.modelPools;
  return {
    ...next,
    policies: settings.policies.map((policy) => {
      const signals = ids(policy.prSignals ?? []);
      return {
        ...policy,
        eventKinds: ids(policy.eventKinds),
        allowedPlaybooks: ids(policy.allowedPlaybooks),
        prSignals: signals.length ? signals : undefined,
      };
    }),
  };
}

export function InboxSchedulerSettings(props: Props) {
  const draftPolicy =
    props.draftPolicy && props.draftPolicy.revision === props.view.revision
      ? props.draftPolicy
      : undefined;
  const prefillKey = useRef(draftPolicy?.key ?? 0);
  if (draftPolicy && draftPolicy.key !== prefillKey.current) {
    prefillKey.current = draftPolicy.key;
  }
  const [section, setSection] = useState(draftPolicy ? 'policies' : 'models');
  useEffect(() => {
    if (draftPolicy) setSection('policies');
  }, [draftPolicy]);
  return (
    <Editor
      key={`${props.view.revision}:${props.resetKey ?? 0}:${prefillKey.current}`}
      {...props}
      draftPolicy={draftPolicy}
      section={section}
      onSectionChange={setSection}
    />
  );
}

function Editor({
  view,
  models,
  busy,
  refs,
  onEdit,
  onDirtyChange,
  onRefreshModels,
  onDiscard,
  onSave,
  onPreview,
  draftPolicy,
  section,
  onSectionChange,
}: EditorProps) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.schedulerSettings.${key}`);
  const schedulerLabel = (key: string) => t(`eventInbox.scheduler.${key}`);
  const [draft, setDraft] = useState<Settings>(() => {
    const settings = { ...view.settings, ...view.unavailableModels };
    if (
      draftPolicy &&
      !settings.policies.some((entry) => entry.id === draftPolicy.policy.id)
    ) {
      settings.policies = [...settings.policies, draftPolicy.policy];
    }
    return settings;
  });
  const form = useRef<HTMLFieldSetElement>(null);
  const setSection = onSectionChange;
  const prefill = useRef<HTMLFieldSetElement>(null);
  const discardFocus = useRef(false);
  useEffect(() => {
    const target = prefill.current;
    if (!target) return;
    // The scheduler resets its scroll container when opening settings.
    const frame = requestAnimationFrame(() => {
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const saved = { ...view.settings, ...view.unavailableModels };
  const normalizedDraft = normalizeForCompare(draft);
  const normalizedSaved = normalizeForCompare(saved);
  const changed = [
    ...new Set([
      ...Object.keys(normalizedDraft),
      ...Object.keys(normalizedSaved),
    ]),
  ].filter((key) => {
    const field = key as keyof Settings;
    return (
      JSON.stringify(canonical(normalizedDraft[field])) !==
      JSON.stringify(canonical(normalizedSaved[field]))
    );
  }).length;
  const dirty = changed > 0;
  useEffect(() => {
    if (dirty || !discardFocus.current) return;
    discardFocus.current = false;
    form.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.focus();
  }, [dirty]);
  useEffect(() => {
    onDirtyChange?.(dirty);
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
    }
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      onDirtyChange?.(false);
    };
  }, [dirty, onDirtyChange]);
  const { workspaceIds, session, limits, knowledge, policies, learning } =
    draft;
  const previewRefs = refs.filter(
    ({ workspaceId }) =>
      workspaceId &&
      view.workspaceIds.includes(workspaceId) &&
      workspaceIds.includes(workspaceId),
  );
  const scopeExpanded = workspaceIds.some(
    (id) => !view.settings.workspaceIds.includes(id),
  );
  function edit(patch: Partial<Settings>) {
    setDraft({ ...draft, ...patch });
    onEdit();
  }
  function select<T extends string>(
    key: string,
    value: T,
    choices: readonly T[],
    set: (v: T) => void,
    display: (v: T) => string = label,
    field = key,
  ) {
    return (
      <label className="grid min-w-0 gap-1">
        {label(key)}
        <select
          {...invalid(field)}
          aria-label={label(key)}
          className="h-8 w-full min-w-0 overflow-clip rounded-md border bg-background px-1"
          value={value}
          onChange={(e) => set(e.target.value as T)}
        >
          {!choices.includes(value) && (
            <option disabled value={value}>
              {value} — {label('unavailable')}
            </option>
          )}
          {choices.map((v) => (
            <option key={v} value={v}>
              {display(v)}
            </option>
          ))}
        </select>
        {error(field)}
      </label>
    );
  }
  function check(text: string, checked: boolean, set: (v: boolean) => void) {
    return (
      <label key={text} className="flex min-w-0 items-center gap-2">
        <Checkbox checked={checked} onCheckedChange={(v) => set(v === true)} />
        <span className="min-w-0 break-all">{text}</span>
      </label>
    );
  }
  function multi<T extends string>(
    key: string,
    choices: T[],
    selected: T[],
    set: (v: T[]) => void,
    field = key,
  ) {
    return (
      <fieldset className="min-w-0" tabIndex={-1} {...invalid(field)}>
        <legend className="mb-1">{label(key)}</legend>
        {error(field)}
        <div className={row}>
          {Array.from(new Set([...choices, ...selected])).map((id) =>
            check(
              choices.includes(id) ? id : `${id} — ${label('unavailable')}`,
              selected.includes(id),
              (v) =>
                set(v ? [...selected, id] : selected.filter((x) => x !== id)),
            ),
          )}
        </div>
      </fieldset>
    );
  }
  function number(key: string, value: number, set: (n: number) => void) {
    return (
      <label key={key}>
        {label(key)}
        <Input
          aria-label={label(key)}
          {...invalid(key)}
          className="h-8"
          type="number"
          min={key === 'archiveDelayMinutes' ? 0 : 1}
          value={Number.isNaN(value) ? '' : value}
          onChange={(e) => set(e.target.valueAsNumber)}
        />
        {error(key)}
      </label>
    );
  }
  function text(
    key: string,
    value: string,
    set: (s: string) => void,
    multiline = false,
    field = key,
  ) {
    return (
      <label className="grid min-w-0 gap-1">
        {label(key)}
        {multiline ? (
          <Textarea
            aria-label={label(key)}
            {...invalid(field)}
            className="min-h-12"
            value={value}
            onChange={(e) => set(e.target.value)}
          />
        ) : (
          <Input
            aria-label={label(key)}
            {...invalid(field)}
            className="h-8"
            value={value}
            onChange={(e) => set(e.target.value)}
          />
        )}
        {error(field)}
      </label>
    );
  }
  const sessionModels = view.modelServiceIds.filter(
    (id) => !isInboxHttpModelId(id),
  );
  function model(key: 'modelServiceId' | 'executionModelServiceId') {
    const ids = key === 'modelServiceId' ? view.modelServiceIds : sessionModels;
    return (
      <>
        <InboxModelPicker
          label={label(key)}
          value={draft[key] ?? ''}
          ids={ids}
          models={models}
          emptyLabel={label(key === 'modelServiceId' ? 'choose' : 'inherit')}
          disabled={busy}
          {...invalid(key)}
          onChange={(id) => edit({ [key]: id || undefined })}
        />
        {error(key)}
      </>
    );
  }
  const pools = draft.modelPools ?? [];
  const errors = inboxSettingsErrors(draft, view, sessionModels);
  const valid = errors.size === 0;
  const errorPrefix = useId();
  function invalid(key: string) {
    return errors.has(key)
      ? ({
          'aria-invalid': true,
          'aria-describedby': `${errorPrefix}-${key}`,
        } as const)
      : {};
  }
  function error(key: string) {
    const message = errors.get(key);
    return (
      message && (
        <span id={`${errorPrefix}-${key}`} className="block text-destructive">
          {label(message)}
        </span>
      )
    );
  }
  function focusError() {
    const target = form.current?.querySelector<HTMLElement>(
      '[aria-invalid="true"]',
    );
    if (!target) return;
    const owner = target.closest<HTMLElement>('[data-settings-section]')
      ?.dataset.settingsSection;
    if (owner && owner !== section) flushSync(() => setSection(owner));
    for (
      let details = target.closest('details');
      details;
      details = details.parentElement?.closest('details') ?? null
    ) {
      details.open = true;
    }
    target.focus();
    target.scrollIntoView?.({ block: 'center' });
  }
  function normalized() {
    if (!valid || busy) return;
    return normalizeForCompare(draft);
  }
  const modelPanel = (
    <>
      <section className={panel}>
        <h3 className="text-sm font-medium">
          {schedulerLabel('modelSettings')}
        </h3>
        <InboxModelSummary view={view} models={models} />
        {select('mode', draft.mode, modes, (mode) => edit({ mode }))}
        <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-2">
          <div className="min-w-0 space-y-1">
            {model('modelServiceId')}
            <p className="text-muted-foreground">{label('decisionHint')}</p>
          </div>
          <div className="min-w-0 space-y-1">
            {model('executionModelServiceId')}
            <p className="text-muted-foreground">{label('executionHint')}</p>
            {(!session.allowCreate || session.strategy === 'existing_only') && (
              <p>{label('executionInactive')}</p>
            )}
          </div>
        </div>
        {!view.modelServiceIds.length && (
          <p role="status">{schedulerLabel('noDecisionModels')}</p>
        )}
        <details className="min-w-0">
          <summary className="cursor-pointer">{label('missingModel')}</summary>
          <p className="my-1 text-muted-foreground">{label('modelHelp')}</p>
          {onRefreshModels && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onRefreshModels}
            >
              {label('refreshModels')}
            </Button>
          )}
          <details className="mt-2">
            <summary className="cursor-pointer">
              {label('transportTitle')}
            </summary>
            <p className="mt-1 text-muted-foreground">
              {label('modelTransport')}
            </p>
          </details>
        </details>
      </section>
      <InboxModelPools
        pools={pools}
        sessionModels={sessionModels}
        models={models}
        busy={busy}
        errors={errors}
        onChange={(modelPools) => edit({ modelPools })}
      />
    </>
  );
  const projectPanel = (
    <>
      {multi('workspaceIds', view.workspaceIds, workspaceIds, (workspaceIds) =>
        edit({ workspaceIds }),
      )}
      {!workspaceIds.length && (
        <p className="text-muted-foreground">{label('none')}</p>
      )}
      {text(
        'instructions',
        draft.instructions,
        (instructions) => edit({ instructions }),
        true,
      )}
    </>
  );
  const sessionPanel = (
    <>
      <details open>
        <summary className="cursor-pointer">{label('session')}</summary>
        <div className="mt-2 grid gap-2">
          <div className={row}>
            {check(label('allowCreate'), session.allowCreate, (allowCreate) =>
              edit({ session: { ...session, allowCreate } }),
            )}
            {check(label('useWorktree'), session.useWorktree, (useWorktree) =>
              edit({ session: { ...session, useWorktree } }),
            )}
          </div>
          <div className={grid}>
            {select(
              'strategy',
              session.strategy,
              ['prefer_existing', 'existing_only', 'new_per_case'] as const,
              (strategy) => edit({ session: { ...session, strategy } }),
            )}
            {select(
              'archive',
              session.archive,
              ['never', 'on_completion'] as const,
              (archive) => edit({ session: { ...session, archive } }),
            )}
            {number(
              'archiveDelayMinutes',
              session.archiveDelayMinutes,
              (archiveDelayMinutes) =>
                edit({ session: { ...session, archiveDelayMinutes } }),
            )}
            {(Object.keys(limits) as Array<keyof typeof limits>).map((key) =>
              number(key, limits[key], (n) =>
                edit({ limits: { ...limits, [key]: n } }),
              ),
            )}
          </div>
        </div>
      </details>
      {learning && (
        <details>
          <summary className="cursor-pointer">{label('learning')}</summary>
          <div className="mt-2 grid gap-2">
            <div className={row}>
              {check(label('learningEnabled'), learning.enabled, (enabled) =>
                edit({ learning: { ...learning, enabled } }),
              )}
            </div>
            <div className={grid}>
              <label>
                {label('maxEpisodes')}
                {error('maxEpisodes')}
                <Input
                  aria-label={label('maxEpisodes')}
                  {...invalid('maxEpisodes')}
                  className="h-8"
                  type="number"
                  min={1}
                  max={10000}
                  value={
                    Number.isNaN(learning.maxEpisodes)
                      ? ''
                      : learning.maxEpisodes
                  }
                  onChange={(e) =>
                    edit({
                      learning: {
                        ...learning,
                        maxEpisodes: e.target.valueAsNumber,
                      },
                    })
                  }
                />
              </label>
              <label>
                {label('retentionDays')}
                {error('retentionDays')}
                <Input
                  aria-label={label('retentionDays')}
                  {...invalid('retentionDays')}
                  className="h-8"
                  type="number"
                  min={1}
                  max={365}
                  value={
                    Number.isNaN(learning.retentionDays)
                      ? ''
                      : learning.retentionDays
                  }
                  onChange={(e) =>
                    edit({
                      learning: {
                        ...learning,
                        retentionDays: e.target.valueAsNumber,
                      },
                    })
                  }
                />
              </label>
              <label>
                {label('minPatternSupport')}
                {error('minPatternSupport')}
                <Input
                  aria-label={label('minPatternSupport')}
                  {...invalid('minPatternSupport')}
                  className="h-8"
                  type="number"
                  min={3}
                  value={
                    Number.isNaN(learning.minPatternSupport)
                      ? ''
                      : learning.minPatternSupport
                  }
                  onChange={(e) =>
                    edit({
                      learning: {
                        ...learning,
                        minPatternSupport: e.target.valueAsNumber,
                      },
                    })
                  }
                />
              </label>
              <label>
                {label('minAgreementRate')}
                {error('minAgreementRate')}
                <Input
                  aria-label={label('minAgreementRate')}
                  {...invalid('minAgreementRate')}
                  className="h-8"
                  type="number"
                  min={0.5}
                  max={1}
                  step={0.05}
                  value={
                    Number.isNaN(learning.minAgreementRate)
                      ? ''
                      : learning.minAgreementRate
                  }
                  onChange={(e) =>
                    edit({
                      learning: {
                        ...learning,
                        minAgreementRate: e.target.valueAsNumber,
                      },
                    })
                  }
                />
              </label>
            </div>
          </div>
        </details>
      )}
    </>
  );
  const knowledgePanel = (
    <>
      {!workspaceIds.length && (
        <p className="text-muted-foreground">{label('none')}</p>
      )}
      {knowledge.map((entry, i) => {
        const change = (v: typeof entry) =>
          edit({ knowledge: replace(knowledge, i, v) });
        const { workspaceId } = entry;
        return (
          <fieldset key={i} className={panel}>
            <legend>
              {label('knowledge')} {i + 1}
            </legend>
            <div className={grid}>
              {select(
                'workspaceId',
                workspaceId,
                workspaceIds,
                (id) => change({ ...entry, workspaceId: id }),
                (id) => id,
                `knowledge:${i}:workspaceId`,
              )}
              {select(
                'source',
                'text' in entry ? 'text' : 'path',
                ['text', 'path'] as const,
                (kind) =>
                  change(
                    kind === 'text'
                      ? { workspaceId, text: '' }
                      : { workspaceId, path: '' },
                  ),
              )}
            </div>
            {'text' in entry
              ? text(
                  'text',
                  entry.text,
                  (text) => change({ workspaceId, text }),
                  true,
                  `knowledge:${i}:text`,
                )
              : text(
                  'path',
                  entry.path,
                  (path) => change({ workspaceId, path }),
                  false,
                  `knowledge:${i}:path`,
                )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                edit({ knowledge: knowledge.filter((_, j) => j !== i) })
              }
            >
              {label('remove')}
            </Button>
          </fieldset>
        );
      })}
      <div className={row}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!workspaceIds.length}
          onClick={() =>
            edit({
              knowledge: [
                ...knowledge,
                { workspaceId: workspaceIds[0], text: '' },
              ],
            })
          }
        >
          {label('addKnowledge')}
        </Button>
      </div>
    </>
  );
  const policyPanel = (
    <>
      {!workspaceIds.length && (
        <p className="text-muted-foreground">{label('none')}</p>
      )}
      {policies.map((p, i) => {
        const change = (patch: Partial<Policy>) =>
          edit({ policies: replace(policies, i, { ...p, ...patch }) });
        return (
          <fieldset
            className={panel}
            key={i}
            tabIndex={-1}
            ref={draftPolicy?.policy.id === p.id ? prefill : undefined}
          >
            <legend>
              {label('policy')} {i + 1}
            </legend>
            {check(label('enabled'), p.enabled, (enabled) =>
              change({ enabled }),
            )}
            <div className={grid}>
              {text(
                'id',
                p.id,
                (id) => change({ id }),
                false,
                `policy:${i}:id`,
              )}
              {text(
                'name',
                p.name,
                (name) => change({ name }),
                false,
                `policy:${i}:name`,
              )}
              {select('mode', p.mode, modes, (mode) => change({ mode }))}
            </div>
            {multi(
              'workspaceIds',
              workspaceIds,
              p.workspaceIds,
              (workspaceIds) => change({ workspaceIds }),
              `policy:${i}:workspaceIds`,
            )}
            {multi(
              'allowedActions',
              actions,
              p.allowedActions,
              (allowedActions) => change({ allowedActions }),
            )}
            <p className="text-muted-foreground">{label('lines')}</p>
            <div className={grid}>
              {(['eventKinds', 'prSignals', 'allowedPlaybooks'] as const).map(
                (key) => (
                  <div key={key}>
                    {text(
                      key,
                      (p[key] ?? []).join('\n'),
                      (value) => change({ [key]: value.split('\n') }),
                      true,
                      `policy:${i}:${key}`,
                    )}
                  </div>
                ),
              )}
            </div>
            {text(
              'instructions',
              p.instructions,
              (instructions) => change({ instructions }),
              true,
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                edit({ policies: policies.filter((_, j) => i !== j) })
              }
            >
              {label('remove')}
            </Button>
          </fieldset>
        );
      })}
      <div className={row}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!workspaceIds.length}
          onClick={() =>
            edit({
              policies: [
                ...policies,
                {
                  id: '',
                  name: '',
                  enabled: false,
                  workspaceIds: [],
                  eventKinds: [],
                  instructions: '',
                  mode: 'observe',
                  allowedActions: [],
                  allowedPlaybooks: [],
                },
              ],
            })
          }
        >
          {label('addPolicy')}
        </Button>
      </div>
    </>
  );
  return (
    <fieldset
      ref={form}
      disabled={busy}
      className="grid min-w-0 gap-3 text-xs [overflow-wrap:anywhere]"
    >
      <InboxSettingsNavigation
        section={section}
        onChange={setSection}
        panels={{
          models: modelPanel,
          projects: projectPanel,
          sessions: sessionPanel,
          knowledge: knowledgePanel,
          policies: policyPanel,
        }}
      />
      <p className="text-muted-foreground">
        {schedulerLabel('evidence')}:{' '}
        {previewRefs.length
          ? previewRefs.map((r) => `${r.id} @ ${r.version}`).join(', ')
          : schedulerLabel('select')}
      </p>
      {!valid && (
        <p role="alert" className="text-destructive">
          {label(
            [...errors.keys()].some((key) => key.startsWith('pool:'))
              ? 'invalidPool'
              : 'invalid',
          )}
        </p>
      )}
      {scopeExpanded && (
        <p role="status" className="text-destructive">
          {label('previewScope')}
        </p>
      )}
      <div
        data-inbox-settings-actions=""
        className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t bg-background py-2"
      >
        {!valid && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="text-destructive"
            onClick={focusError}
          >
            {label('firstError')} ({errors.size})
          </Button>
        )}
        {dirty && (
          <>
            <span className="me-auto">
              {label('unsaved')} ({changed})
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                if (!window.confirm(label('confirmDiscard'))) return;
                discardFocus.current = true;
                setDraft(saved);
                onEdit();
                onDiscard?.();
              }}
            >
              {label('discard')}
            </Button>
          </>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!valid || scopeExpanded || !previewRefs.length}
          onClick={() => {
            const settings = normalized();
            if (settings)
              onPreview(
                settings,
                previewRefs.map(({ id, version }) => ({ id, version })),
              );
          }}
        >
          {label('preview')}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!valid || !dirty}
          onClick={() => {
            const settings = normalized();
            if (settings) onSave(settings);
          }}
        >
          {label('save')}
        </Button>
      </div>
    </fieldset>
  );
}
