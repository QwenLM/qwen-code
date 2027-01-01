/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  INBOX_AGENT_EVENT_KINDS,
  INBOX_AGENT_PR_SIGNALS,
  INBOX_AGENT_PLAYBOOK_IDS,
} from '@qwen-code/qwen-code-core/utils/inbox-policy-vocabulary.js';
import {
  INBOX_POLICY_TEMPLATES,
  createPolicyFromTemplate,
  summarizeInboxPolicy,
  type InboxPolicyTemplate,
} from './inbox-policy-templates';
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
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { workspaceLabel, sshWorkspaceLabel } from '../../utils/workspace';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

type Ref = { id: string; version: string; workspaceId?: string };
type Props = {
  view: DaemonInboxAgentSettingsView;
  saveUnconfirmed?: boolean;
  models?: DaemonInboxAgentState['models'];
  workspaces?: readonly DaemonWorkspaceCapability[];
  currentCwd?: string;
  busy: boolean;
  refs: Ref[];
  onReveal?: (target: HTMLElement) => void;
  onSave: (settings: Settings) => void;
  onPreview: (
    settings: Settings,
    eventRefs: Array<{ id: string; version: string }>,
  ) => void;
  onEdit: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onRefreshModels?: () => void;
  onOpenModelSettings?: () => void;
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
const actionIds = new Set<string>(actions);
const eventKindIds = new Set<string>(INBOX_AGENT_EVENT_KINDS);
const prSignalIds = new Set<string>(INBOX_AGENT_PR_SIGNALS);
const playbookIds = new Set<string>(INBOX_AGENT_PLAYBOOK_IDS);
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
  saveUnconfirmed,
  models,
  workspaces = [],
  currentCwd,
  busy,
  refs,
  onReveal,
  onEdit,
  onDirtyChange,
  onRefreshModels,
  onOpenModelSettings,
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
  useLayoutEffect(() => {
    // Validation, policy summaries and the sticky actions can resize after focus.
    const focused = form.current?.querySelector<HTMLElement>(
      '[role="radio"]:focus, [role="checkbox"]:focus',
    );
    if (focused) onReveal?.(focused);
  }, [draft, onReveal]);
  const setSection = onSectionChange;
  const prefill = useRef<HTMLFieldSetElement>(null);
  const discardFocus = useRef(false);
  const policyKeys = useRef(new WeakMap<Policy, number>());
  const policySeq = useRef(0);
  const expandedPolicies = useRef(new WeakSet<Policy>());
  const initializedPolicyPanels = useRef(false);
  function policyKey(policy: Policy) {
    let id = policyKeys.current.get(policy);
    if (id === undefined) {
      id = ++policySeq.current;
      policyKeys.current.set(policy, id);
    }
    return id;
  }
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
  const [projectSearch, setProjectSearch] = useState('');
  const projects = new Map(
    workspaces
      .filter((project) => project.trusted)
      .map((project) => [project.id, project]),
  );
  const names = new Map(
    Array.from(
      projects,
      ([id, project]) => [id, workspaceLabel(project)] as const,
    ),
  );
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names.values()) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  for (const project of projects.values()) {
    const name = names.get(project.id)!;
    const location = project.ssh ? sshWorkspaceLabel(project.ssh) : project.cwd;
    names.set(
      project.id,
      [
        name,
        duplicates.has(name) && location,
        project.cwd === currentCwd && schedulerLabel('currentProject'),
      ]
        .filter(Boolean)
        .join(' · '),
    );
  }
  function projectName(id: string) {
    return names.get(id) ?? id;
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
              {key === 'workspaceId' ? projectName(value) : value} —{' '}
              {label('unavailable')}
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
  function check(
    text: string,
    checked: boolean,
    set: (v: boolean) => void,
    id = text,
  ) {
    return (
      <label key={id} className="flex min-w-0 items-center gap-2">
        <Checkbox checked={checked} onCheckedChange={(v) => set(v === true)} />
        <span className="min-w-0 break-all">{text}</span>
      </label>
    );
  }
  function multi<T extends string>(
    key: string,
    choices: readonly T[],
    selected: T[],
    set: (v: T[]) => void,
    field: string,
    display: (id: T) => string,
  ) {
    return (
      <fieldset
        className="min-w-0"
        data-policy-field={field}
        tabIndex={-1}
        {...invalid(field)}
      >
        <legend className="mb-1">{label(key)}</legend>
        {error(field)}
        <div className={row}>
          {Array.from(new Set([...choices, ...selected])).map((id) => {
            return check(
              choices.includes(id)
                ? display(id)
                : `${key === 'workspaceIds' ? projectName(id) : id} — ${label('unavailable')}`,
              selected.includes(id),
              (v) =>
                set(v ? [...selected, id] : selected.filter((x) => x !== id)),
              id,
            );
          })}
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
  if (!initializedPolicyPanels.current) {
    initializedPolicyPanels.current = true;
    draft.policies.forEach((p, i) => {
      if (
        draftPolicy?.policy.id === p.id ||
        ['id', 'eventKinds', 'prSignals', 'allowedPlaybooks'].some((field) =>
          errors.has(`policy:${i}:${field}`),
        )
      ) {
        expandedPolicies.current.add(p);
      }
    });
  }
  const valid = errors.size === 0;
  const poolErrors = [...errors.keys()].filter((key) =>
    key.startsWith('pool:'),
  ).length;
  const advancedErrors =
    poolErrors + Number(errors.has('executionModelServiceId'));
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
  function focusControl(target: HTMLElement | null | undefined) {
    if (!target) return;
    target.focus({ preventScroll: true });
    onReveal?.(target);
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
    focusControl(target);
  }
  function normalized() {
    if (!valid || busy) return;
    return normalizeForCompare(draft);
  }
  const creationDisabled =
    !session.allowCreate || session.strategy === 'existing_only';
  const refreshModels = onRefreshModels && (
    <Button type="button" size="sm" variant="outline" onClick={onRefreshModels}>
      {label('refreshModels')}
    </Button>
  );
  const modelPanel = (
    <>
      <section className={panel}>
        <h3 className="text-sm font-medium">
          {schedulerLabel('modelSettings')}
        </h3>
        {!saveUnconfirmed && <InboxModelSummary view={view} models={models} />}
        <div className="min-w-0 space-y-1">
          {model('modelServiceId')}
          <p className="text-muted-foreground">{label('decisionHint')}</p>
        </div>
        {!workspaceIds.length && view.workspaceIds.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span>{schedulerLabel('noAccess')}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                flushSync(() => {
                  setProjectSearch('');
                  setSection('projects');
                });
                focusControl(
                  form.current?.querySelector<HTMLElement>(
                    '[data-settings-section="projects"] [role="checkbox"]',
                  ),
                );
              }}
            >
              {schedulerLabel('chooseProjects')}
            </Button>
          </div>
        )}
        <RadioGroup
          aria-label={label('mode')}
          className="grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))]"
          value={draft.mode}
          disabled={busy}
          onValueChange={(mode) => edit({ mode: mode as Settings['mode'] })}
        >
          {modes.map((mode) => (
            <label
              key={mode}
              className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md border p-2 has-[[aria-checked=true]]:border-primary has-[[aria-checked=true]]:bg-muted"
            >
              <RadioGroupItem
                value={mode}
                aria-label={label(mode)}
                aria-describedby={`${errorPrefix}-${mode}`}
              />
              <span>
                <span className="block font-medium">{label(mode)}</span>
                <span
                  id={`${errorPrefix}-${mode}`}
                  className="text-muted-foreground"
                >
                  {schedulerLabel(`${mode}Hint`)}
                </span>
              </span>
            </label>
          ))}
        </RadioGroup>
        {!view.modelServiceIds.length && (
          <div className="flex flex-wrap items-center gap-2">
            <p role="status">{schedulerLabel('noDecisionModels')}</p>
            {onOpenModelSettings && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-auto min-h-11 whitespace-normal"
                onClick={onOpenModelSettings}
              >
                {t('model.manage')}
              </Button>
            )}
            {refreshModels}
          </div>
        )}
        <details className="min-w-0">
          <summary className="cursor-pointer">{label('missingModel')}</summary>
          <p className="my-1 text-muted-foreground">{label('modelHelp')}</p>
          {!!view.modelServiceIds.length && refreshModels}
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
      <details className="min-w-0 rounded-md border p-2">
        <summary className="cursor-pointer font-medium">
          {schedulerLabel('advancedModels')}
          {advancedErrors > 0 && (
            <span className="ms-2 text-destructive">
              {schedulerLabel('advancedErrors')} ({advancedErrors})
            </span>
          )}
          {!advancedErrors &&
            (draft.mode === 'assist' || draft.mode === 'automatic') && (
              <span className="block font-normal text-muted-foreground">
                {label('executionModelServiceId')}:{' '}
                <bdi>
                  {creationDisabled
                    ? label('executionInactive')
                    : models
                        ?.find((m) => m.id === draft.executionModelServiceId)
                        ?.label?.trim() ||
                      draft.executionModelServiceId ||
                      label('inherit')}
                </bdi>
              </span>
            )}
        </summary>
        <div className="my-3 min-w-0 space-y-1">
          {model('executionModelServiceId')}
          <p className="text-muted-foreground">{label('executionHint')}</p>
          {creationDisabled ? (
            <p>{label('executionInactive')}</p>
          ) : draft.executionModelServiceId ? (
            <p>{schedulerLabel('restrictedSessionHint')}</p>
          ) : null}
        </div>
        <InboxModelPools
          pools={pools}
          sessionModels={sessionModels}
          models={models}
          busy={busy}
          errors={errors}
          onChange={(modelPools) => edit({ modelPools })}
        />
      </details>
    </>
  );
  function toggleProject(id: string, checked: boolean) {
    if (!checked) {
      const count = knowledge.filter(
        (entry) => entry.workspaceId === id,
      ).length;
      const affected = policies.filter((policy) =>
        policy.workspaceIds.includes(id),
      );
      if (count || affected.length) {
        const message = [
          projectName(id),
          schedulerLabel('revokeProject'),
          ...(count ? [`${label('knowledge')}: ${count}`] : []),
          ...affected.map(
            (p) =>
              `${label('policy')}: ${p.name.trim() || p.id || label('requiredField')}`,
          ),
        ].join('\n');
        if (!window.confirm(message)) return;
      }
    }
    edit({
      workspaceIds: checked
        ? [...workspaceIds, id]
        : workspaceIds.filter((value) => value !== id),
    });
  }
  const candidates = new Set(view.workspaceIds);
  const grants = [...new Set([...candidates, ...workspaceIds])];
  const query = grants.length > 1 ? projectSearch.trim().toLowerCase() : '';
  const matches = query
    ? grants.filter((id) => {
        if (!candidates.has(id)) return true;
        const project = projects.get(id);
        return [
          id,
          projectName(id),
          project?.cwd,
          project?.ssh && sshWorkspaceLabel(project.ssh),
        ].some((value) => value?.toLowerCase().includes(query));
      })
    : grants;
  const projectPanel = (
    <>
      <fieldset className="min-w-0" tabIndex={-1} {...invalid('workspaceIds')}>
        <legend className="mb-1">{label('workspaceIds')}</legend>
        {error('workspaceIds')}
        <div className="mb-2 flex flex-wrap items-center gap-2">
          {grants.length > 1 && (
            <Input
              type="search"
              aria-label={schedulerLabel('searchProjects')}
              placeholder={schedulerLabel('searchProjects')}
              value={projectSearch}
              onChange={(event) => setProjectSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                if (
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                ) {
                  event.stopPropagation();
                  return;
                }
                if (!projectSearch) return;
                event.stopPropagation();
                event.preventDefault();
                setProjectSearch('');
              }}
              className="h-8 min-w-0 max-w-sm"
            />
          )}
          <span
            className="text-muted-foreground tabular-nums"
            aria-live="polite"
          >
            {schedulerLabel('selectedProjects')}: {workspaceIds.length}
          </span>
        </div>
        <div className={row}>
          {matches.map((id) =>
            check(
              candidates.has(id)
                ? projectName(id)
                : `${projectName(id)} — ${label('unavailable')}`,
              workspaceIds.includes(id),
              (checked) => toggleProject(id, checked),
              id,
            ),
          )}
          {!matches.length && query && (
            <span role="status">{schedulerLabel('noProjectMatches')}</span>
          )}
        </div>
      </fieldset>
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
                projectName,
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
  const eventLabel = (id: string) =>
    eventKindIds.has(id) ? t(`eventInbox.preference.event.${id}`) : id;
  const signalLabel = (id: string) =>
    prSignalIds.has(id) ? t(`eventInbox.preference.signal.${id}`) : id;
  const playbookLabel = (id: string) =>
    playbookIds.has(id) ? schedulerLabel(id) : id;
  const actionLabel = (id: Policy['allowedActions'][number]) =>
    !actionIds.has(id)
      ? id
      : id === 'complete_case' || id === 'resume_session'
        ? schedulerLabel(id)
        : id === 'dismiss_event' || id === 'create_session'
          ? t(`eventInbox.preference.action.${id}`)
          : t(`eventInbox.agent.kind.${id}`);
  const summaryLabels = {
    enabled: label('enabled'),
    disabled: schedulerLabel('policyDisabled'),
    noProjects: schedulerLabel('noPolicyProjects'),
    noEvents: schedulerLabel('noPolicyEvents'),
    noActions: schedulerLabel('noPolicyActions'),
    mode: (mode: Policy['mode']) => label(mode),
    project: projectName,
    eventKind: eventLabel,
    prSignal: signalLabel,
    action: actionLabel,
    playbook: playbookLabel,
  };
  function addPolicyTemplate(template: InboxPolicyTemplate) {
    const created = createPolicyFromTemplate(
      template,
      policies,
      schedulerLabel(template.labelKey),
    );
    const nextIndex = policies.length;
    flushSync(() => edit({ policies: [...policies, created] }));
    const group = form.current?.querySelector<HTMLElement>(
      `[data-policy-field="policy:${nextIndex}:workspaceIds"]`,
    );
    focusControl(
      group?.querySelector<HTMLElement>('[role="checkbox"]') ?? group,
    );
  }
  const policyPanel = (
    <>
      {!workspaceIds.length && (
        <p className="text-muted-foreground">{label('none')}</p>
      )}
      {policies.map((p, i) => {
        const change = (patch: Partial<Policy>) => {
          const next = { ...p, ...patch };
          policyKeys.current.set(next, policyKey(p));
          if (expandedPolicies.current.has(p)) {
            expandedPolicies.current.add(next);
          }
          edit({ policies: replace(policies, i, next) });
        };
        const detailErrors = [
          `policy:${i}:id`,
          `policy:${i}:eventKinds`,
          `policy:${i}:prSignals`,
          `policy:${i}:allowedPlaybooks`,
        ].filter((field) => errors.has(field)).length;
        return (
          <fieldset
            className={panel}
            key={policyKey(p)}
            tabIndex={-1}
            ref={draftPolicy?.policy.id === p.id ? prefill : undefined}
          >
            <legend>
              {label('policy')} {i + 1}
            </legend>
            <p className="text-muted-foreground">
              {summarizeInboxPolicy(p, summaryLabels)}
            </p>
            {check(label('enabled'), p.enabled, (enabled) =>
              change({ enabled }),
            )}
            <div className={grid}>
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
              projectName,
            )}
            <details
              className="min-w-0 rounded-md border p-2"
              open={expandedPolicies.current.has(p) || undefined}
            >
              <summary className="cursor-pointer font-medium">
                {schedulerLabel('policyConditions')}
                {detailErrors > 0 && (
                  <span className="ms-2 text-destructive">
                    {schedulerLabel('advancedErrors')} ({detailErrors})
                  </span>
                )}
              </summary>
              <div className="mt-2 grid min-w-0 gap-2">
                {text(
                  'id',
                  p.id,
                  (id) => change({ id }),
                  false,
                  `policy:${i}:id`,
                )}
                {multi(
                  'eventKinds',
                  INBOX_AGENT_EVENT_KINDS,
                  p.eventKinds,
                  (eventKinds) => change({ eventKinds }),
                  `policy:${i}:eventKinds`,
                  eventLabel,
                )}
                {(p.eventKinds.includes('pr_attention') ||
                  !!p.prSignals?.length) && (
                  <>
                    {multi(
                      'prSignals',
                      INBOX_AGENT_PR_SIGNALS,
                      p.prSignals ?? [],
                      (prSignals) => {
                        if (
                          !prSignals.length &&
                          !p.eventKinds.includes('pr_attention')
                        ) {
                          form.current
                            ?.querySelector<HTMLElement>(
                              `[data-policy-field="policy:${i}:eventKinds"]`,
                            )
                            ?.focus();
                        }
                        change({ prSignals });
                      },
                      `policy:${i}:prSignals`,
                      signalLabel,
                    )}
                    <p className="text-muted-foreground">
                      {schedulerLabel(
                        p.eventKinds.includes('pr_attention')
                          ? 'signalFilter'
                          : 'signalRequiresEvent',
                      )}
                    </p>
                  </>
                )}
                {multi(
                  'allowedActions',
                  actions,
                  p.allowedActions,
                  (allowedActions) => change({ allowedActions }),
                  `policy:${i}:allowedActions`,
                  actionLabel,
                )}
                {multi(
                  'allowedPlaybooks',
                  INBOX_AGENT_PLAYBOOK_IDS,
                  p.allowedPlaybooks,
                  (allowedPlaybooks) => change({ allowedPlaybooks }),
                  `policy:${i}:allowedPlaybooks`,
                  playbookLabel,
                )}
                {text(
                  'instructions',
                  p.instructions,
                  (instructions) => change({ instructions }),
                  true,
                )}
              </div>
            </details>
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
      <div className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">
            {schedulerLabel('policyTemplates')}
          </span>
          {INBOX_POLICY_TEMPLATES.map((template) => (
            <Button
              key={template.id}
              type="button"
              size="sm"
              variant="outline"
              disabled={!workspaceIds.length}
              onClick={() => addPolicyTemplate(template)}
            >
              {schedulerLabel(template.labelKey)}
            </Button>
          ))}
        </div>
        <div className={row}>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!workspaceIds.length}
            onClick={() => {
              const created: Policy = {
                id: '',
                name: '',
                enabled: false,
                workspaceIds: [],
                eventKinds: [],
                instructions: '',
                mode: 'observe',
                allowedActions: [],
                allowedPlaybooks: [],
              };
              expandedPolicies.current.add(created);
              edit({ policies: [...policies, created] });
            }}
          >
            {label('addPolicy')}
          </Button>
        </div>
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
      {valid && dirty && (
        <p aria-live="polite">
          {schedulerLabel('afterSave')}:{' '}
          {draft.mode !== 'off' && !workspaceIds.length
            ? schedulerLabel('noAccess')
            : schedulerLabel(`${draft.mode}Hint`)}
          {draft.mode !== 'off' &&
            workspaceIds.length > 0 &&
            ` ${label('workspaceIds')}: ${workspaceIds.length}`}
        </p>
      )}
      {!valid && (
        <p role="alert" className="text-destructive">
          {label(poolErrors ? 'invalidPool' : 'invalid')}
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
