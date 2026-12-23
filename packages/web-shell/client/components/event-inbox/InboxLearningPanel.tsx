/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createInboxLearningClient,
  type DaemonClient,
  type DaemonInboxAgentMode,
  type DaemonInboxAgentPolicy,
  type DaemonInboxAgentSettings,
  type DaemonInboxAgentSettingsView,
  type DaemonInboxBackfillResult,
  type DaemonInboxEpisode,
  type DaemonInboxEpisodePage,
  type DaemonInboxExperienceEntry,
  type DaemonInboxExperienceStatus,
  type DaemonInboxPolicyProposal,
  type DaemonInboxProposalStatus,
  type DaemonInboxReplayReport,
  type DaemonInboxReplaySummary,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

const PROPOSAL_STATUSES: ReadonlyArray<DaemonInboxProposalStatus | ''> = [
  'pending',
  '',
  'accepted',
  'dismissed',
  'snoozed',
  'superseded',
  'rolled_back',
];
const EXPERIENCE_STATUSES: ReadonlyArray<DaemonInboxExperienceStatus | ''> = [
  '',
  'active',
  'stale',
  'disabled',
];
const MODES: readonly DaemonInboxAgentMode[] = [
  'off',
  'observe',
  'assist',
  'automatic',
];
const SAFE_ACTIONS: DaemonInboxAgentPolicy['allowedActions'] = [
  'defer',
  'escalate_human',
  'dismiss_event',
  'archive_session',
  'dispatch_playbook',
  'create_session',
];

const row = 'flex min-w-0 flex-wrap items-center gap-1.5';
const card = 'min-w-0 max-w-full space-y-2 rounded-md border p-2.5 text-xs';

function errorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
}

function buildCandidateSettings(
  settings: DaemonInboxAgentSettings,
  proposal: DaemonInboxPolicyProposal,
  policy: DaemonInboxAgentPolicy,
): DaemonInboxAgentSettings {
  const targetId = proposal.targetPolicyId ?? policy.id;
  const exists = settings.policies.some((item) => item.id === targetId);
  return {
    ...settings,
    policies: exists
      ? settings.policies.map((item) => (item.id === targetId ? policy : item))
      : [...settings.policies, policy],
  };
}

function splitLines(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function ReplaySummaryBlock({
  summary,
  detailedReport,
}: {
  summary: DaemonInboxReplaySummary;
  detailedReport?: DaemonInboxReplayReport;
}) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.learning.${key}`);
  const active = detailedReport ?? summary;
  const pct = Math.round(active.agreementRate * 100);
  const shifts = active.modeShiftCounts;
  return (
    <div
      className="min-w-0 max-w-full space-y-1.5 rounded-md bg-muted/60 p-2 text-xs"
      data-testid="inbox-learning-replay-summary"
    >
      <div className={row}>
        <strong className="font-medium">{label('replaySummary')}</strong>
        {active.falsePositiveCount > 0 && (
          <Badge variant="destructive" data-testid="inbox-learning-fp-badge">
            {label('falsePositiveWarning')}: {active.falsePositiveCount}
          </Badge>
        )}
      </div>
      <div className={`${row} text-muted-foreground`}>
        <span>
          {label('samplesLabel')}: {active.sampleCount}
        </span>
        <span>·</span>
        <span>
          {label('matchedLabel')}: {active.matchedCount}
        </span>
        <span>·</span>
        <span>
          {label('agreement')}: {pct}%
        </span>
        <span>·</span>
        <span>
          {label('humanDelta')}: {active.estimatedHumanDelta}
        </span>
        <span>·</span>
        <span>
          {label('callsSaved')}: {active.estimatedCallsSaved}
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {label('modeShifts')}: {t('eventInbox.schedulerSettings.observe')}{' '}
        {shifts.toObserve} / {t('eventInbox.schedulerSettings.assist')}{' '}
        {shifts.toAssist} / {t('eventInbox.schedulerSettings.automatic')}{' '}
        {shifts.toAutomatic} / = {shifts.unchanged}
      </p>
      <p className="break-all font-mono text-[11px] text-muted-foreground">
        {label('corpusDigest')}: {active.corpusDigest.slice(0, 16)}…
      </p>
      {detailedReport && detailedReport.samples.length > 0 && (
        <div
          className="max-w-full space-y-1 overflow-x-auto border-t pt-1.5"
          data-testid="inbox-learning-replay-samples"
        >
          {detailedReport.samples.map((sample) => (
            <div
              key={sample.episodeId}
              className="flex min-w-0 flex-wrap items-center gap-1.5 rounded border bg-background px-1.5 py-1 text-[11px]"
            >
              <Badge
                variant={
                  sample.verdict === 'false_positive'
                    ? 'destructive'
                    : sample.verdict === 'agree'
                      ? 'secondary'
                      : 'outline'
                }
              >
                {label(`verdict_${sample.verdict}`)}
              </Badge>
              <span className="font-mono break-all">{sample.episodeId}</span>
              <span>{sample.eventKind}</span>
              <span className="text-muted-foreground">
                {sample.baselineMode} → {sample.candidateMode} (
                {sample.humanAction})
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface ExperienceFormState {
  id?: string;
  workspaceId: string;
  title: string;
  guidance: string;
  eventKindsText: string;
  prSignalsText: string;
  evidenceEpisodeIds: string[];
  status: DaemonInboxExperienceStatus;
}

export function InboxLearningPanel({
  client,
  view,
  onSettingsUpdated,
  onRefreshSettings,
  onUnavailable,
  onPendingCountChange,
  refreshToken = 0,
}: {
  client: DaemonClient;
  view: DaemonInboxAgentSettingsView;
  onSettingsUpdated: (view: DaemonInboxAgentSettingsView) => void;
  onRefreshSettings: (
    signal?: AbortSignal,
  ) => Promise<DaemonInboxAgentSettingsView | undefined>;
  onUnavailable: () => void;
  onPendingCountChange?: (count: number) => void;
  refreshToken?: number;
}) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.learning.${key}`);
  const learning = useMemo(() => createInboxLearningClient(client), [client]);
  const authorizedWorkspaces = view.settings.workspaceIds;

  const [workspaceFilter, setWorkspaceFilter] = useState('');
  const [proposalStatus, setProposalStatus] = useState<
    DaemonInboxProposalStatus | ''
  >('pending');
  const [experienceStatus, setExperienceStatus] = useState<
    DaemonInboxExperienceStatus | ''
  >('');
  const [proposals, setProposals] = useState<DaemonInboxPolicyProposal[]>([]);
  const [experiences, setExperiences] = useState<DaemonInboxExperienceEntry[]>(
    [],
  );
  const [episodePage, setEpisodePage] = useState<DaemonInboxEpisodePage>({
    items: [],
  });
  const [replays, setReplays] = useState<
    Record<string, DaemonInboxReplayReport>
  >({});
  const [editingProposalId, setEditingProposalId] = useState<string | null>(
    null,
  );
  const [editedPolicy, setEditedPolicy] =
    useState<DaemonInboxAgentPolicy | null>(null);
  const [snoozeDaysById, setSnoozeDaysById] = useState<Record<string, number>>(
    {},
  );
  const [experienceForm, setExperienceForm] =
    useState<ExperienceFormState | null>(null);
  const [backfillWorkspaces, setBackfillWorkspaces] = useState<string[]>(() => [
    ...authorizedWorkspaces,
  ]);
  const [backfillDays, setBackfillDays] = useState(30);
  const [backfillMaxSessions, setBackfillMaxSessions] = useState(50);
  const [backfillResult, setBackfillResult] =
    useState<DaemonInboxBackfillResult | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [notice, setNotice] = useState<{
    kind: 'status' | 'alert';
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setBackfillWorkspaces((prev) => {
      const kept = prev.filter((id) => authorizedWorkspaces.includes(id));
      return kept.length ? kept : [...authorizedWorkspaces];
    });
    setWorkspaceFilter((prev) =>
      prev && !authorizedWorkspaces.includes(prev) ? '' : prev,
    );
  }, [authorizedWorkspaces]);

  const episodesById = useMemo(
    () => new Map(episodePage.items.map((ep) => [ep.id, ep])),
    [episodePage.items],
  );

  const loadAll = useCallback(
    async (
      signal: AbortSignal,
      ws: string,
      pStatus: DaemonInboxProposalStatus | '',
      eStatus: DaemonInboxExperienceStatus | '',
    ) => {
      const [propRes, expRes, epRes] = await Promise.all([
        learning.listInboxProposals(
          {
            ...(ws ? { workspaceId: ws } : {}),
            ...(pStatus ? { status: pStatus } : {}),
          },
          signal,
        ),
        learning.listInboxExperience(
          {
            ...(ws ? { workspaceId: ws } : {}),
            ...(eStatus ? { status: eStatus } : {}),
          },
          signal,
        ),
        learning.listInboxEpisodes(
          { ...(ws ? { workspaceId: ws } : {}), limit: 25 },
          signal,
        ),
      ]);
      if (signal.aborted) return;
      setProposals(propRes.items);
      if (pStatus === 'pending' && !ws) {
        onPendingCountChange?.(propRes.items.length);
      }
      setExperiences(expRes.items);
      setEpisodePage(epRes);
    },
    [learning, onPendingCountChange],
  );

  useEffect(() => {
    controllerRef.current?.abort();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    setBusy(true);
    void loadAll(ctrl.signal, workspaceFilter, proposalStatus, experienceStatus)
      .catch((error) => {
        if (ctrl.signal.aborted) return;
        if (errorStatus(error) === 404) {
          onUnavailable();
          return;
        }
        setNotice({ kind: 'alert', text: label('failed') });
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setBusy(false);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    loadAll,
    workspaceFilter,
    proposalStatus,
    experienceStatus,
    refreshToken,
  ]);

  async function runAction(
    fn: (signal: AbortSignal) => Promise<void>,
    { refreshOnConflict = false } = {},
  ) {
    if (busy) return;
    controllerRef.current?.abort();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    setBusy(true);
    setNotice(null);
    try {
      await fn(ctrl.signal);
    } catch (error) {
      if (ctrl.signal.aborted) return;
      const status = errorStatus(error);
      if (status === 404) {
        onUnavailable();
        return;
      }
      if (status === 409) {
        setNotice({ kind: 'alert', text: label('conflict') });
        if (refreshOnConflict) {
          setEditingProposalId(null);
          setEditedPolicy(null);
          try {
            await onRefreshSettings(ctrl.signal);
            if (!ctrl.signal.aborted) {
              await loadAll(
                ctrl.signal,
                workspaceFilter,
                proposalStatus,
                experienceStatus,
              );
            }
          } catch {
            // Keep conflict notice visible.
          }
        }
        return;
      }
      if (status === 403) {
        setNotice({ kind: 'alert', text: label('forbidden') });
        return;
      }
      setNotice({ kind: 'alert', text: label('failed') });
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }

  function startEditProposal(proposal: DaemonInboxPolicyProposal) {
    if (!proposal.draftPolicy) return;
    setEditingProposalId(proposal.id);
    setEditedPolicy({
      ...proposal.draftPolicy,
      workspaceIds: [...proposal.draftPolicy.workspaceIds],
      eventKinds: [...proposal.draftPolicy.eventKinds],
      prSignals: proposal.draftPolicy.prSignals
        ? [...proposal.draftPolicy.prSignals]
        : undefined,
      allowedActions: [...proposal.draftPolicy.allowedActions],
      allowedPlaybooks: [...proposal.draftPolicy.allowedPlaybooks],
    });
  }

  function openNewExperience() {
    setExperienceForm({
      workspaceId: workspaceFilter || authorizedWorkspaces[0] || '',
      title: '',
      guidance: '',
      eventKindsText: 'pr_attention',
      prSignalsText: '',
      evidenceEpisodeIds: [],
      status: 'active',
    });
  }

  function openEditExperience(entry: DaemonInboxExperienceEntry) {
    setExperienceForm({
      id: entry.id,
      workspaceId: entry.workspaceId,
      title: entry.title,
      guidance: entry.guidance,
      eventKindsText: entry.eventKinds.join('\n'),
      prSignalsText: (entry.prSignals ?? []).join('\n'),
      evidenceEpisodeIds: [...entry.evidenceEpisodeIds],
      status: entry.status,
    });
  }

  const backfillValid =
    backfillWorkspaces.length > 0 &&
    backfillWorkspaces.every((id) => authorizedWorkspaces.includes(id)) &&
    Number.isSafeInteger(backfillDays) &&
    backfillDays >= 1 &&
    backfillDays <= 90 &&
    Number.isSafeInteger(backfillMaxSessions) &&
    backfillMaxSessions >= 1 &&
    backfillMaxSessions <= 200;

  const experienceFormValid = Boolean(
    experienceForm &&
      experienceForm.workspaceId &&
      authorizedWorkspaces.includes(experienceForm.workspaceId) &&
      experienceForm.title.trim() &&
      experienceForm.guidance.trim() &&
      splitLines(experienceForm.eventKindsText).length > 0,
  );

  const learningEnabled = view.settings.learning?.enabled === true;

  return (
    <div
      className="min-w-0 max-w-full space-y-3 text-xs [overflow-wrap:anywhere]"
      data-testid="inbox-learning-panel"
    >
      {/* Top status & global controls */}
      <div className={row}>
        <Badge variant={learningEnabled ? 'secondary' : 'outline'}>
          {label(learningEnabled ? 'enabledBadge' : 'disabledBadge')}
        </Badge>
        <select
          aria-label={label('workspaceFilter')}
          className="h-8 min-w-0 max-w-full rounded-md border bg-background px-2"
          value={workspaceFilter}
          disabled={busy}
          onChange={(e) => setWorkspaceFilter(e.target.value)}
        >
          <option value="">{label('allWorkspaces')}</option>
          {authorizedWorkspaces.map((ws) => (
            <option key={ws} value={ws}>
              {ws}
            </option>
          ))}
        </select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || authorizedWorkspaces.length === 0}
          onClick={() =>
            void runAction(async (signal) => {
              const res = await learning.mineInboxProposals(
                workspaceFilter ? { workspaceIds: [workspaceFilter] } : {},
                signal,
              );
              if (signal.aborted) return;
              await loadAll(
                signal,
                workspaceFilter,
                proposalStatus,
                experienceStatus,
              );
              if (!signal.aborted) {
                setNotice({
                  kind: 'status',
                  text: `${label('minedNotice')} (+${res.created.length}, =${res.skippedExisting})`,
                });
              }
            })
          }
        >
          {label('mine')}
        </Button>
      </div>

      {!learningEnabled && (
        <p className="text-muted-foreground">{label('disabledHint')}</p>
      )}

      {notice && (
        <p
          role={notice.kind === 'alert' ? 'alert' : 'status'}
          className={
            notice.kind === 'alert'
              ? 'rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive'
              : 'rounded-md bg-muted p-2'
          }
          data-testid="inbox-learning-notice"
        >
          {notice.text}
        </p>
      )}

      {/* Proposals section */}
      <section className="min-w-0 space-y-2">
        <div className={row}>
          <h3 className="font-semibold">{label('proposalsTitle')}</h3>
          <select
            aria-label={label('proposalStatusFilter')}
            className="h-8 min-w-0 max-w-full rounded-md border bg-background px-2"
            value={proposalStatus}
            disabled={busy}
            onChange={(e) =>
              setProposalStatus(
                e.target.value as DaemonInboxProposalStatus | '',
              )
            }
          >
            {PROPOSAL_STATUSES.map((status) => (
              <option key={status || 'all'} value={status}>
                {label(status ? `status_${status}` : 'status_all')}
              </option>
            ))}
          </select>
        </div>

        {proposals.length === 0 && (
          <p className="text-muted-foreground">{label('emptyProposals')}</p>
        )}

        {proposals.map((proposal) => {
          const isEditing =
            editingProposalId === proposal.id && editedPolicy !== null;
          const snoozeDays = snoozeDaysById[proposal.id] ?? 7;
          const canDecide =
            proposal.status === 'pending' || proposal.status === 'snoozed';
          const canRollback =
            proposal.status === 'accepted' &&
            proposal.kind !== 'experience_candidate';
          const activePolicy = isEditing ? editedPolicy : proposal.draftPolicy;
          return (
            <article
              key={proposal.id}
              className={card}
              data-testid={`inbox-proposal-card-${proposal.id}`}
            >
              <div className={row}>
                <Badge variant="secondary">
                  {label(`kind_${proposal.kind}`)}
                </Badge>
                <Badge variant="outline">
                  {label(`status_${proposal.status}`)}
                </Badge>
                <span className="font-mono">{proposal.workspaceId}</span>
                {proposal.targetPolicyId && (
                  <span className="text-muted-foreground">
                    → {proposal.targetPolicyId}
                  </span>
                )}
              </div>
              <div className={`${row} text-muted-foreground`}>
                <span>
                  {label('support')}: {proposal.supportCount}
                </span>
                <span>·</span>
                <span>
                  {label('agreement')}:{' '}
                  {Math.round(proposal.agreementRate * 100)}%
                </span>
                {proposal.contradictionCount > 0 && (
                  <>
                    <span>·</span>
                    <span>
                      {label('contradictions')}: {proposal.contradictionCount}
                    </span>
                  </>
                )}
              </div>
              <p className="whitespace-pre-wrap">{proposal.rationale}</p>

              <ReplaySummaryBlock
                summary={proposal.replaySummary}
                detailedReport={replays[proposal.id]}
              />

              <details className="min-w-0">
                <summary className="cursor-pointer text-muted-foreground">
                  {label('evidenceEpisodes')} (
                  {proposal.evidenceEpisodeIds.length})
                </summary>
                <ul className="mt-1 space-y-1 pl-3">
                  {proposal.evidenceEpisodeIds.map((epId) => {
                    const ep: DaemonInboxEpisode | undefined =
                      episodesById.get(epId);
                    return (
                      <li key={epId} className="break-all">
                        <span className="font-mono">{epId}</span>
                        {ep && (
                          <span className="text-muted-foreground">
                            {' '}
                            · {ep.eventKind} · {ep.humanAction} · {ep.summary}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </details>

              {isEditing && editedPolicy && (
                <div
                  className="min-w-0 space-y-2 rounded-md border bg-muted/40 p-2"
                  data-testid={`inbox-proposal-editor-${proposal.id}`}
                >
                  <label className="grid min-w-0 gap-1">
                    {t('eventInbox.schedulerSettings.name')}
                    <Input
                      className="h-8 min-w-0"
                      value={editedPolicy.name}
                      onChange={(e) =>
                        setEditedPolicy({
                          ...editedPolicy,
                          name: e.target.value,
                        })
                      }
                    />
                  </label>
                  <label className="grid min-w-0 gap-1">
                    {t('eventInbox.schedulerSettings.mode')}
                    <select
                      aria-label={t('eventInbox.schedulerSettings.mode')}
                      className="h-8 w-full min-w-0 rounded-md border bg-background px-2"
                      value={editedPolicy.mode}
                      onChange={(e) =>
                        setEditedPolicy({
                          ...editedPolicy,
                          mode: e.target.value as DaemonInboxAgentMode,
                        })
                      }
                    >
                      {MODES.map((m) => (
                        <option key={m} value={m}>
                          {t(`eventInbox.schedulerSettings.${m}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <fieldset className="min-w-0">
                    <legend className="mb-1">
                      {t('eventInbox.schedulerSettings.allowedActions')}
                    </legend>
                    <div className={row}>
                      {SAFE_ACTIONS.map((act) => (
                        <label
                          key={act}
                          className="flex min-w-0 items-center gap-1.5"
                        >
                          <Checkbox
                            checked={editedPolicy.allowedActions.includes(act)}
                            onCheckedChange={(checked) =>
                              setEditedPolicy({
                                ...editedPolicy,
                                allowedActions:
                                  checked === true
                                    ? Array.from(
                                        new Set([
                                          ...editedPolicy.allowedActions,
                                          act,
                                        ]),
                                      )
                                    : editedPolicy.allowedActions.filter(
                                        (x) => x !== act,
                                      ),
                              })
                            }
                          />
                          <span>{act}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <label className="grid min-w-0 gap-1">
                    {t('eventInbox.schedulerSettings.instructions')}
                    <Textarea
                      className="min-h-12 min-w-0"
                      value={editedPolicy.instructions}
                      onChange={(e) =>
                        setEditedPolicy({
                          ...editedPolicy,
                          instructions: e.target.value,
                        })
                      }
                    />
                  </label>
                  <div className={row}>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !editedPolicy.name.trim()}
                      onClick={() =>
                        void runAction(
                          async (signal) => {
                            const res = await learning.decideInboxProposal(
                              proposal.id,
                              {
                                settingsRevision: view.revision,
                                choice: 'accept',
                                editedPolicy,
                              },
                              signal,
                            );
                            if (signal.aborted) return;
                            if (res.settingsView) {
                              onSettingsUpdated(res.settingsView);
                            }
                            setEditingProposalId(null);
                            setEditedPolicy(null);
                            await loadAll(
                              signal,
                              workspaceFilter,
                              proposalStatus,
                              experienceStatus,
                            );
                            if (!signal.aborted) {
                              setNotice({
                                kind: 'status',
                                text: label('proposalAccepted'),
                              });
                            }
                          },
                          { refreshOnConflict: true },
                        )
                      }
                    >
                      {label('confirmEdited')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setEditingProposalId(null);
                        setEditedPolicy(null);
                      }}
                    >
                      {label('cancelEdit')}
                    </Button>
                  </div>
                </div>
              )}

              <div className={row}>
                {activePolicy && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async (signal) => {
                        const report = await learning.replayInboxPolicy(
                          {
                            settings: buildCandidateSettings(
                              view.settings,
                              proposal,
                              activePolicy,
                            ),
                            workspaceIds: [proposal.workspaceId],
                          },
                          signal,
                        );
                        if (!signal.aborted) {
                          setReplays((prev) => ({
                            ...prev,
                            [proposal.id]: report,
                          }));
                        }
                      })
                    }
                  >
                    {label('runReplay')}
                  </Button>
                )}

                {canDecide && !isEditing && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void runAction(
                          async (signal) => {
                            const res = await learning.decideInboxProposal(
                              proposal.id,
                              {
                                settingsRevision: view.revision,
                                choice: 'accept',
                              },
                              signal,
                            );
                            if (signal.aborted) return;
                            if (res.settingsView) {
                              onSettingsUpdated(res.settingsView);
                            }
                            await loadAll(
                              signal,
                              workspaceFilter,
                              proposalStatus,
                              experienceStatus,
                            );
                            if (!signal.aborted) {
                              setNotice({
                                kind: 'status',
                                text: label('proposalAccepted'),
                              });
                            }
                          },
                          { refreshOnConflict: true },
                        )
                      }
                    >
                      {label('accept')}
                    </Button>
                    {proposal.draftPolicy && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => startEditProposal(proposal)}
                      >
                        {label('editAccept')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void runAction(
                          async (signal) => {
                            await learning.decideInboxProposal(
                              proposal.id,
                              {
                                settingsRevision: view.revision,
                                choice: 'dismiss',
                              },
                              signal,
                            );
                            if (signal.aborted) return;
                            await loadAll(
                              signal,
                              workspaceFilter,
                              proposalStatus,
                              experienceStatus,
                            );
                            if (!signal.aborted) {
                              setNotice({
                                kind: 'status',
                                text: label('proposalDismissed'),
                              });
                            }
                          },
                          { refreshOnConflict: true },
                        )
                      }
                    >
                      {label('dismiss')}
                    </Button>
                    <Input
                      type="number"
                      min={1}
                      max={30}
                      aria-label={label('snoozeDays')}
                      className="h-8 w-16 min-w-0"
                      value={Number.isNaN(snoozeDays) ? '' : snoozeDays}
                      disabled={busy}
                      onChange={(e) =>
                        setSnoozeDaysById((prev) => ({
                          ...prev,
                          [proposal.id]: e.target.valueAsNumber,
                        }))
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={
                        busy ||
                        !Number.isSafeInteger(snoozeDays) ||
                        snoozeDays < 1 ||
                        snoozeDays > 30
                      }
                      onClick={() =>
                        void runAction(
                          async (signal) => {
                            await learning.decideInboxProposal(
                              proposal.id,
                              {
                                settingsRevision: view.revision,
                                choice: 'snooze',
                                snoozeDays,
                              },
                              signal,
                            );
                            if (signal.aborted) return;
                            await loadAll(
                              signal,
                              workspaceFilter,
                              proposalStatus,
                              experienceStatus,
                            );
                            if (!signal.aborted) {
                              setNotice({
                                kind: 'status',
                                text: label('proposalSnoozed'),
                              });
                            }
                          },
                          { refreshOnConflict: true },
                        )
                      }
                    >
                      {label('snooze')}
                    </Button>
                  </>
                )}

                {canRollback && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        async (signal) => {
                          const res = await learning.rollbackInboxProposal(
                            proposal.id,
                            { settingsRevision: view.revision },
                            signal,
                          );
                          if (signal.aborted) return;
                          onSettingsUpdated(res.settingsView);
                          await loadAll(
                            signal,
                            workspaceFilter,
                            proposalStatus,
                            experienceStatus,
                          );
                          if (!signal.aborted) {
                            setNotice({
                              kind: 'status',
                              text: label('proposalRolledBack'),
                            });
                          }
                        },
                        { refreshOnConflict: true },
                      )
                    }
                  >
                    {label('rollback')}
                  </Button>
                )}
              </div>
            </article>
          );
        })}
      </section>

      {/* Experience Knowledge section */}
      <section className="min-w-0 space-y-2 border-t pt-2.5">
        <div className={row}>
          <h3 className="font-semibold">{label('experienceTitle')}</h3>
          <select
            aria-label={label('experienceStatusFilter')}
            className="h-8 min-w-0 max-w-full rounded-md border bg-background px-2"
            value={experienceStatus}
            disabled={busy}
            onChange={(e) =>
              setExperienceStatus(
                e.target.value as DaemonInboxExperienceStatus | '',
              )
            }
          >
            {EXPERIENCE_STATUSES.map((status) => (
              <option key={status || 'all'} value={status}>
                {label(status ? `exp_${status}` : 'status_all')}
              </option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || authorizedWorkspaces.length === 0}
            onClick={openNewExperience}
          >
            {label('addExperience')}
          </Button>
        </div>

        {experienceForm && (
          <div className={card} data-testid="inbox-experience-form">
            <label className="grid min-w-0 gap-1">
              {t('eventInbox.schedulerSettings.workspaceId')}
              <select
                aria-label={t('eventInbox.schedulerSettings.workspaceId')}
                className="h-8 w-full min-w-0 rounded-md border bg-background px-2"
                value={experienceForm.workspaceId}
                onChange={(e) =>
                  setExperienceForm({
                    ...experienceForm,
                    workspaceId: e.target.value,
                  })
                }
              >
                {authorizedWorkspaces.map((ws) => (
                  <option key={ws} value={ws}>
                    {ws}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid min-w-0 gap-1">
              {label('expTitle')}
              <Input
                className="h-8 min-w-0"
                value={experienceForm.title}
                onChange={(e) =>
                  setExperienceForm({
                    ...experienceForm,
                    title: e.target.value,
                  })
                }
              />
            </label>
            <label className="grid min-w-0 gap-1">
              {label('expGuidance')}
              <Textarea
                className="min-h-14 min-w-0"
                value={experienceForm.guidance}
                onChange={(e) =>
                  setExperienceForm({
                    ...experienceForm,
                    guidance: e.target.value,
                  })
                }
              />
            </label>
            <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
              <label className="grid min-w-0 gap-1">
                {t('eventInbox.schedulerSettings.eventKinds')}
                <Textarea
                  className="min-h-12 min-w-0"
                  value={experienceForm.eventKindsText}
                  onChange={(e) =>
                    setExperienceForm({
                      ...experienceForm,
                      eventKindsText: e.target.value,
                    })
                  }
                />
              </label>
              <label className="grid min-w-0 gap-1">
                {t('eventInbox.schedulerSettings.prSignals')}
                <Textarea
                  className="min-h-12 min-w-0"
                  value={experienceForm.prSignalsText}
                  onChange={(e) =>
                    setExperienceForm({
                      ...experienceForm,
                      prSignalsText: e.target.value,
                    })
                  }
                />
              </label>
            </div>
            <div className={row}>
              <Button
                type="button"
                size="sm"
                disabled={busy || !experienceFormValid}
                onClick={() => {
                  const form = experienceForm;
                  const prSignals = splitLines(form.prSignalsText);
                  void runAction(async (signal) => {
                    await learning.upsertInboxExperience(
                      {
                        ...(form.id ? { id: form.id } : {}),
                        workspaceId: form.workspaceId,
                        title: form.title.trim(),
                        guidance: form.guidance.trim(),
                        eventKinds: splitLines(form.eventKindsText),
                        ...(prSignals.length ? { prSignals } : {}),
                        ...(form.evidenceEpisodeIds.length
                          ? { evidenceEpisodeIds: form.evidenceEpisodeIds }
                          : {}),
                        status: form.status,
                      },
                      signal,
                    );
                    if (signal.aborted) return;
                    setExperienceForm(null);
                    await loadAll(
                      signal,
                      workspaceFilter,
                      proposalStatus,
                      experienceStatus,
                    );
                    if (!signal.aborted) {
                      setNotice({
                        kind: 'status',
                        text: label('experienceSaved'),
                      });
                    }
                  });
                }}
              >
                {label('saveExperience')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setExperienceForm(null)}
              >
                {label('cancelEdit')}
              </Button>
            </div>
          </div>
        )}

        {experiences.length === 0 && (
          <p className="text-muted-foreground">{label('emptyExperience')}</p>
        )}

        {experiences.map((entry) => (
          <article
            key={entry.id}
            className={card}
            data-testid={`inbox-experience-card-${entry.id}`}
          >
            <div className={row}>
              <strong>{entry.title}</strong>
              <Badge
                variant={entry.status === 'active' ? 'secondary' : 'outline'}
              >
                {label(`exp_${entry.status}`)}
              </Badge>
              <span className="font-mono text-muted-foreground">
                {entry.workspaceId}
              </span>
            </div>
            <p className="whitespace-pre-wrap">{entry.guidance}</p>
            <p className="text-[11px] text-muted-foreground">
              {entry.eventKinds.join(', ')}
              {entry.prSignals?.length
                ? ` · ${entry.prSignals.join(', ')}`
                : ''}
            </p>
            {entry.evidenceEpisodeIds.length > 0 && (
              <p className="break-all font-mono text-[11px] text-muted-foreground">
                {label('evidenceEpisodes')}:{' '}
                {entry.evidenceEpisodeIds.join(', ')}
              </p>
            )}
            <div className={row}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => openEditExperience(entry)}
              >
                {label('editExperience')}
              </Button>
              {(['active', 'stale', 'disabled'] as const)
                .filter((next) => next !== entry.status)
                .map((next) => (
                  <Button
                    key={next}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async (signal) => {
                        await learning.upsertInboxExperience(
                          {
                            id: entry.id,
                            workspaceId: entry.workspaceId,
                            eventKinds: entry.eventKinds,
                            ...(entry.prSignals
                              ? { prSignals: entry.prSignals }
                              : {}),
                            title: entry.title,
                            guidance: entry.guidance,
                            evidenceEpisodeIds: entry.evidenceEpisodeIds,
                            status: next,
                          },
                          signal,
                        );
                        if (signal.aborted) return;
                        await loadAll(
                          signal,
                          workspaceFilter,
                          proposalStatus,
                          experienceStatus,
                        );
                      })
                    }
                  >
                    {label(
                      next === 'active'
                        ? 'markActive'
                        : next === 'stale'
                          ? 'markStale'
                          : 'markDisabled',
                    )}
                  </Button>
                ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(async (signal) => {
                    await learning.deleteInboxExperience(entry.id, signal);
                    if (signal.aborted) return;
                    await loadAll(
                      signal,
                      workspaceFilter,
                      proposalStatus,
                      experienceStatus,
                    );
                    if (!signal.aborted) {
                      setNotice({
                        kind: 'status',
                        text: label('experienceDeleted'),
                      });
                    }
                  })
                }
              >
                {label('deleteExperience')}
              </Button>
            </div>
          </article>
        ))}
      </section>

      {/* Backfill & Episodes section */}
      <section className="min-w-0 space-y-2 border-t pt-2.5">
        <h3 className="font-semibold">{label('backfillTitle')}</h3>
        <div className={card} data-testid="inbox-backfill-panel">
          {authorizedWorkspaces.length > 0 ? (
            <div className={row}>
              {authorizedWorkspaces.map((ws) => (
                <label key={ws} className="flex min-w-0 items-center gap-1.5">
                  <Checkbox
                    checked={backfillWorkspaces.includes(ws)}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      setBackfillWorkspaces((prev) =>
                        checked === true
                          ? Array.from(new Set([...prev, ws]))
                          : prev.filter((id) => id !== ws),
                      )
                    }
                  />
                  <span className="break-all font-mono">{ws}</span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-muted-foreground">
              {t('eventInbox.schedulerSettings.none')}
            </p>
          )}
          <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2">
            <label className="grid min-w-0 gap-1">
              {label('backfillDays')}
              <Input
                type="number"
                min={1}
                max={90}
                className="h-8 min-w-0"
                disabled={busy}
                value={Number.isNaN(backfillDays) ? '' : backfillDays}
                onChange={(e) => setBackfillDays(e.target.valueAsNumber)}
              />
            </label>
            <label className="grid min-w-0 gap-1">
              {label('backfillMaxSessions')}
              <Input
                type="number"
                min={1}
                max={200}
                className="h-8 min-w-0"
                disabled={busy}
                value={
                  Number.isNaN(backfillMaxSessions) ? '' : backfillMaxSessions
                }
                onChange={(e) => setBackfillMaxSessions(e.target.valueAsNumber)}
              />
            </label>
          </div>
          <div className={row}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !backfillValid}
              onClick={() =>
                void runAction(async (signal) => {
                  const res = await learning.backfillInboxEpisodes(
                    {
                      workspaceIds: backfillWorkspaces,
                      sinceDays: backfillDays,
                      maxSessions: backfillMaxSessions,
                    },
                    signal,
                  );
                  if (signal.aborted) return;
                  setBackfillResult(res);
                  await loadAll(
                    signal,
                    workspaceFilter,
                    proposalStatus,
                    experienceStatus,
                  );
                })
              }
            >
              {label('backfillTrigger')}
            </Button>
            {!confirmingClear ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setConfirmingClear(true)}
              >
                {label('clearEpisodes')}
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async (signal) => {
                      const res = await learning.clearInboxEpisodes(
                        workspaceFilter ? { workspaceId: workspaceFilter } : {},
                        signal,
                      );
                      if (signal.aborted) return;
                      setConfirmingClear(false);
                      await loadAll(
                        signal,
                        workspaceFilter,
                        proposalStatus,
                        experienceStatus,
                      );
                      if (!signal.aborted) {
                        setNotice({
                          kind: 'status',
                          text: `${label('clearedNotice')} (${res.deletedCount})`,
                        });
                      }
                    })
                  }
                >
                  {label('confirmClear')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmingClear(false)}
                >
                  {label('cancelEdit')}
                </Button>
              </>
            )}
          </div>
          {backfillResult && (
            <p role="status" data-testid="inbox-backfill-result">
              {label('backfillSummary')}: {backfillResult.scannedSessions} / +
              {backfillResult.addedEpisodes} / =
              {backfillResult.skippedDuplicates}
            </p>
          )}
        </div>

        <details className="min-w-0">
          <summary className="cursor-pointer text-muted-foreground">
            {label('recentEpisodes')} ({episodePage.items.length})
          </summary>
          <div className="mt-1.5 space-y-1.5">
            {episodePage.items.length === 0 && (
              <p className="text-muted-foreground">{label('emptyEpisodes')}</p>
            )}
            {episodePage.items.map((ep) => (
              <div
                key={ep.id}
                className="min-w-0 rounded border p-2 text-[11px]"
              >
                <div className={row}>
                  <Badge variant="outline">{ep.source}</Badge>
                  <span className="font-mono">{ep.workspaceId}</span>
                  <span>{ep.eventKind}</span>
                  <span className="text-muted-foreground">
                    {ep.humanAction} → {ep.outcome}
                  </span>
                </div>
                <p className="mt-1">{ep.summary}</p>
              </div>
            ))}
            {episodePage.nextCursor && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(async (signal) => {
                    const next = await learning.listInboxEpisodes(
                      {
                        ...(workspaceFilter
                          ? { workspaceId: workspaceFilter }
                          : {}),
                        cursor: episodePage.nextCursor,
                        limit: 25,
                      },
                      signal,
                    );
                    if (!signal.aborted) {
                      setEpisodePage({
                        items: [...episodePage.items, ...next.items],
                        nextCursor: next.nextCursor,
                      });
                    }
                  })
                }
              >
                {label('loadMoreEpisodes')}
              </Button>
            )}
          </div>
        </details>
      </section>
    </div>
  );
}
