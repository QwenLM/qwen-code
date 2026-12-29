/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonInboxExperienceEntry,
  DaemonInboxLearningClient,
  DaemonInboxManagedSkillRecord,
  DaemonInboxSkillsListResponse,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';

const rowClass = 'flex min-w-0 flex-wrap items-center gap-2';
const pathClass =
  'min-w-0 break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground';

type SkillNotice = { kind: 'status' | 'alert'; text: string };

export interface ManagedSkillsState {
  unsupported: boolean;
  byWorkspace: Record<string, DaemonInboxSkillsListResponse>;
  refresh: (workspaceId?: string) => void;
  applyInstalled: (skill: DaemonInboxManagedSkillRecord) => void;
  applyUninstalled: (workspaceId: string, slug: string) => void;
}

function getHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return undefined;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('body' in error)) {
    return undefined;
  }
  const body = (error as { body?: unknown }).body;
  if (typeof body !== 'object' || body === null || !('code' in body)) {
    return undefined;
  }
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function mapSkillErrorMessage(
  error: unknown,
  label: (key: string) => string,
): string {
  const code = getErrorCode(error);
  if (code === 'unmanaged_conflict' || code === 'not_inbox_managed') {
    return label('skillConflictError');
  }
  if (code === 'fingerprint_mismatch') {
    return label('skillStaleDraftError');
  }
  if (code === 'skill_drifted') {
    return label('skillDriftWarning');
  }
  if (code === 'unexpected_files' || code === 'symlink_rejected') {
    return label('skillExtraFilesWarning');
  }
  if (code === 'skill_draft_blocked') {
    return label('skillServerBlocked');
  }
  return label('skillActionFailed');
}

export function useInboxManagedSkills(
  learning: DaemonInboxLearningClient,
  workspaceIds: readonly string[],
  refreshToken = 0,
  experienceSignature = '',
): ManagedSkillsState {
  const sortedIds = useMemo(
    () => Array.from(new Set(workspaceIds)).sort(),
    [workspaceIds],
  );
  const workspaceKey = sortedIds.join('\n');
  const [unsupported, setUnsupported] = useState(false);
  const [byWorkspace, setByWorkspace] = useState<
    Record<string, DaemonInboxSkillsListResponse>
  >({});
  const [reloadNonce, setReloadNonce] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const applyInstalled = useCallback((skill: DaemonInboxManagedSkillRecord) => {
    setByWorkspace((prev) => {
      const current = prev[skill.workspaceId];
      if (!current) return prev;
      const items = [
        skill,
        ...current.items.filter((item) => item.slug !== skill.slug),
      ];
      return { ...prev, [skill.workspaceId]: { ...current, items } };
    });
  }, []);

  const applyUninstalled = useCallback((workspaceId: string, slug: string) => {
    setByWorkspace((prev) => {
      const current = prev[workspaceId];
      if (!current) return prev;
      const items = current.items.filter((item) => item.slug !== slug);
      return { ...prev, [workspaceId]: { ...current, items } };
    });
  }, []);

  useEffect(() => {
    if (typeof learning.listInboxSkills !== 'function') {
      setUnsupported(true);
      setByWorkspace({});
      return;
    }
    const ids = workspaceKey ? workspaceKey.split('\n') : [];
    if (ids.length === 0) {
      setByWorkspace({});
      return;
    }

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const { signal } = controller;

    void (async () => {
      const settled = await Promise.allSettled(
        ids.map((workspaceId) =>
          learning.listInboxSkills({ workspaceId }, signal),
        ),
      );
      if (signal.aborted) return;

      const next: Record<string, DaemonInboxSkillsListResponse> = {};
      let saw404 = false;
      let sawSupported = false;

      for (const result of settled) {
        if (result.status === 'fulfilled') {
          sawSupported = true;
          next[result.value.workspaceId] = result.value;
        } else {
          const status = getHttpStatus(result.reason);
          if (status === 404) saw404 = true;
          else if (status !== undefined) sawSupported = true;
        }
      }

      setUnsupported(!sawSupported && saw404);
      setByWorkspace(next);
    })();

    return () => controller.abort();
  }, [learning, workspaceKey, refreshToken, experienceSignature, reloadNonce]);

  return {
    unsupported,
    byWorkspace,
    refresh,
    applyInstalled,
    applyUninstalled,
  };
}

type ConfirmAction =
  | 'install'
  | 'reinstall'
  | 'uninstall'
  | 'force_uninstall'
  | null;

export function InboxSkillInstallControl({
  learning,
  entry,
  state,
  disabled = false,
}: {
  learning: DaemonInboxLearningClient;
  entry: DaemonInboxExperienceEntry;
  state: ManagedSkillsState;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const label = useCallback(
    (key: string) => t(`eventInbox.learning.${key}`),
    [t],
  );
  const [confirming, setConfirming] = useState<ConfirmAction>(null);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<SkillNotice | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const primaryTriggerRef = useRef<HTMLButtonElement | null>(null);
  const secondaryTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocus = useRef<'confirm' | 'primary' | 'secondary' | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  useEffect(() => {
    setConfirming(null);
  }, [entry.id, entry.updatedAt]);

  const workspaceData = state.byWorkspace[entry.workspaceId];
  const draft = workspaceData?.drafts.find(
    (item) => item.experienceId === entry.id,
  );
  const installed = workspaceData?.items.find(
    (item) => item.experienceId === entry.id,
  );

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    if (target === 'confirm') {
      if (!confirming || !confirmRef.current) return;
      confirmRef.current.focus();
    } else if (target === 'secondary') {
      if (!secondaryTriggerRef.current) return;
      secondaryTriggerRef.current.focus();
    } else {
      if (!primaryTriggerRef.current) return;
      primaryTriggerRef.current.focus();
    }
    pendingFocus.current = null;
  }, [confirming, installed?.slug, installed?.contentSha256, working]);

  if (state.unsupported || !workspaceData) return null;
  if (!installed && !draft) return null;

  const isBusy = disabled || working;

  async function execute(
    action: Exclude<ConfirmAction, null>,
    focusTarget: 'primary' | 'secondary',
  ) {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setWorking(true);
    setNotice(null);
    try {
      if (action === 'install' || action === 'reinstall') {
        const result = await learning.installInboxSkill(
          {
            workspaceId: entry.workspaceId,
            experienceId: entry.id,
            confirmed: true,
            ...(draft?.fingerprint
              ? { expectedFingerprint: draft.fingerprint }
              : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        state.applyInstalled(result.skill);
        setConfirming(null);
        setNotice({ kind: 'status', text: label('skillInstalledNotice') });
      } else if (installed) {
        await learning.uninstallInboxSkill(
          {
            workspaceId: installed.workspaceId,
            slug: installed.slug,
            confirmed: true,
            expectedContentSha256: installed.contentSha256,
            ...(action === 'force_uninstall' ? { force: true } : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        state.applyUninstalled(installed.workspaceId, installed.slug);
        setConfirming(null);
        setNotice({ kind: 'status', text: label('skillUninstalledNotice') });
      }
      pendingFocus.current = focusTarget;
      state.refresh(entry.workspaceId);
    } catch (error) {
      if (controller.signal.aborted) return;
      setConfirming(null);
      setNotice({ kind: 'alert', text: mapSkillErrorMessage(error, label) });
      pendingFocus.current = focusTarget;
      state.refresh(entry.workspaceId);
    } finally {
      if (!controller.signal.aborted) setWorking(false);
    }
  }

  return (
    <div
      className="min-w-0 space-y-1.5 rounded-md border border-border/60 bg-muted/30 p-2"
      data-testid={`inbox-skill-install-${entry.id}`}
    >
      {installed ? (
        <>
          <div className={rowClass}>
            <Badge variant="secondary">{label('skillInstalled')}</Badge>
            {installed.sourceStatus === 'outdated' && (
              <Badge variant="outline">{label('skillOutdated')}</Badge>
            )}
            {(installed.driftStatus === 'modified' ||
              installed.driftStatus === 'missing_skill') && (
              <Badge variant="destructive">{label('skillDrifted')}</Badge>
            )}
            {installed.driftStatus === 'extra_files' && (
              <Badge variant="destructive">{label('skillExtraFiles')}</Badge>
            )}
            <code className={pathClass}>{installed.relativePath}</code>
          </div>

          {installed.driftStatus === 'extra_files' && (
            <p role="status" className="text-[11px] text-destructive">
              {label('skillExtraFilesWarning')}
            </p>
          )}

          {(installed.driftStatus === 'modified' ||
            installed.driftStatus === 'missing_skill') && (
            <p role="status" className="text-[11px] text-destructive">
              {label('skillDriftWarning')}
            </p>
          )}

          {confirming === 'reinstall' ? (
            <div className="space-y-1.5 rounded bg-background/80 p-2">
              <p className="text-[11px] text-muted-foreground">
                {label('installSkillHint')}
              </p>
              <div className={rowClass}>
                <Button
                  ref={confirmRef}
                  type="button"
                  size="sm"
                  disabled={isBusy}
                  aria-label={`${label('confirmInstallSkill')}: ${entry.title}`}
                  onClick={() => void execute('reinstall', 'primary')}
                >
                  {label('confirmInstallSkill')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  aria-label={`${label('cancelEdit')}: ${entry.title}`}
                  onClick={() => {
                    pendingFocus.current = 'secondary';
                    setConfirming(null);
                  }}
                >
                  {label('cancelEdit')}
                </Button>
              </div>
            </div>
          ) : confirming === 'uninstall' || confirming === 'force_uninstall' ? (
            <div className={rowClass}>
              <Button
                ref={confirmRef}
                type="button"
                size="sm"
                variant="destructive"
                disabled={isBusy}
                aria-label={`${label(
                  confirming === 'force_uninstall'
                    ? 'confirmForceUninstallSkill'
                    : 'confirmUninstallSkill',
                )}: ${entry.title}`}
                onClick={() => void execute(confirming, 'primary')}
              >
                {label(
                  confirming === 'force_uninstall'
                    ? 'confirmForceUninstallSkill'
                    : 'confirmUninstallSkill',
                )}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isBusy}
                aria-label={`${label('cancelEdit')}: ${entry.title}`}
                onClick={() => {
                  pendingFocus.current = 'primary';
                  setConfirming(null);
                }}
              >
                {label('cancelEdit')}
              </Button>
            </div>
          ) : (
            <div className={rowClass}>
              {installed.driftStatus === 'clean' && (
                <>
                  <Button
                    ref={primaryTriggerRef}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy}
                    aria-label={`${label('uninstallSkill')}: ${entry.title}`}
                    onClick={() => {
                      pendingFocus.current = 'confirm';
                      setConfirming('uninstall');
                    }}
                  >
                    {label('uninstallSkill')}
                  </Button>
                  {installed.sourceStatus === 'outdated' &&
                    draft?.eligible &&
                    workspaceData.learningEnabled && (
                      <Button
                        ref={secondaryTriggerRef}
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        aria-label={`${label('reinstallSkill')}: ${entry.title}`}
                        onClick={() => {
                          pendingFocus.current = 'confirm';
                          setConfirming('reinstall');
                        }}
                      >
                        {label('reinstallSkill')}
                      </Button>
                    )}
                </>
              )}
              {(installed.driftStatus === 'modified' ||
                installed.driftStatus === 'missing_skill') && (
                <Button
                  ref={primaryTriggerRef}
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={isBusy}
                  aria-label={`${label('forceUninstallSkill')}: ${entry.title}`}
                  onClick={() => {
                    pendingFocus.current = 'confirm';
                    setConfirming('force_uninstall');
                  }}
                >
                  {label('forceUninstallSkill')}
                </Button>
              )}
            </div>
          )}
        </>
      ) : draft && !draft.eligible ? (
        <p role="status" className="text-[11px] text-muted-foreground">
          {label('skillServerBlocked')}
        </p>
      ) : draft && workspaceData.learningEnabled ? (
        confirming === 'install' ? (
          <div className="space-y-1.5 rounded bg-background/80 p-2">
            <p className="text-[11px] text-muted-foreground">
              {label('installSkillHint')}
            </p>
            <code className={pathClass}>{draft.relativePath}</code>
            <div className={rowClass}>
              <Button
                ref={confirmRef}
                type="button"
                size="sm"
                disabled={isBusy}
                aria-label={`${label('confirmInstallSkill')}: ${entry.title}`}
                onClick={() => void execute('install', 'primary')}
              >
                {label('confirmInstallSkill')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isBusy}
                aria-label={`${label('cancelEdit')}: ${entry.title}`}
                onClick={() => {
                  pendingFocus.current = 'primary';
                  setConfirming(null);
                }}
              >
                {label('cancelEdit')}
              </Button>
            </div>
          </div>
        ) : (
          <div className={rowClass}>
            <Button
              ref={primaryTriggerRef}
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              aria-label={`${label('installSkill')}: ${entry.title}`}
              onClick={() => {
                pendingFocus.current = 'confirm';
                setConfirming('install');
              }}
            >
              {label('installSkill')}
            </Button>
            <code className={pathClass}>{draft.relativePath}</code>
          </div>
        )
      ) : null}

      {notice && (
        <p
          role={notice.kind}
          className={
            notice.kind === 'alert'
              ? 'text-[11px] text-destructive'
              : 'text-[11px] text-muted-foreground'
          }
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}

export function InboxManagedSkillsSection({
  learning,
  state,
  renderedActiveExperienceKeys,
  disabled = false,
}: {
  learning: DaemonInboxLearningClient;
  state: ManagedSkillsState;
  renderedActiveExperienceKeys: ReadonlySet<string>;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const label = useCallback(
    (key: string) => t(`eventInbox.learning.${key}`),
    [t],
  );
  const [confirmSlug, setConfirmSlug] = useState<{
    key: string;
    force: boolean;
  } | null>(null);
  const [workingKey, setWorkingKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<SkillNotice | null>(null);
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusKey = useRef<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  const remaining = useMemo(() => {
    const list: DaemonInboxManagedSkillRecord[] = [];
    for (const data of Object.values(state.byWorkspace)) {
      for (const item of data.items) {
        if (
          data.learningEnabled &&
          renderedActiveExperienceKeys.has(
            `${item.workspaceId}:${item.experienceId}`,
          )
        ) {
          continue;
        }
        list.push(item);
      }
    }
    return list;
  }, [state.byWorkspace, renderedActiveExperienceKeys]);

  useEffect(() => {
    if (confirmSlug && confirmRef.current) {
      confirmRef.current.focus();
      return;
    }
    if (pendingFocusKey.current) {
      const btn = triggerRefs.current.get(pendingFocusKey.current);
      if (btn) btn.focus();
      else sectionRef.current?.focus();
      pendingFocusKey.current = null;
    }
  }, [confirmSlug, remaining.length]);

  if (state.unsupported || (remaining.length === 0 && !notice)) return null;

  async function uninstallItem(
    item: DaemonInboxManagedSkillRecord,
    force: boolean,
  ) {
    const key = `${item.workspaceId}:${item.slug}`;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setWorkingKey(key);
    setNotice(null);
    try {
      await learning.uninstallInboxSkill(
        {
          workspaceId: item.workspaceId,
          slug: item.slug,
          confirmed: true,
          expectedContentSha256: item.contentSha256,
          ...(force ? { force: true } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      state.applyUninstalled(item.workspaceId, item.slug);
      pendingFocusKey.current = key;
      setConfirmSlug(null);
      setNotice({ kind: 'status', text: label('skillUninstalledNotice') });
      state.refresh(item.workspaceId);
    } catch (error) {
      if (controller.signal.aborted) return;
      pendingFocusKey.current = key;
      setConfirmSlug(null);
      setNotice({ kind: 'alert', text: mapSkillErrorMessage(error, label) });
      state.refresh(item.workspaceId);
    } finally {
      if (!controller.signal.aborted) setWorkingKey(null);
    }
  }

  return (
    <div
      ref={sectionRef}
      tabIndex={-1}
      className="min-w-0 space-y-2 rounded-md border border-border/70 p-2.5 outline-none"
      data-testid="inbox-managed-skills-section"
    >
      <h4 className="font-medium">{label('managedSkillsTitle')}</h4>
      {notice && (
        <p
          role={notice.kind}
          className={
            notice.kind === 'alert'
              ? 'text-[11px] text-destructive'
              : 'text-[11px] text-muted-foreground'
          }
        >
          {notice.text}
        </p>
      )}
      {remaining.map((item) => {
        const key = `${item.workspaceId}:${item.slug}`;
        const isConfirming = confirmSlug?.key === key;
        const isBusy = disabled || workingKey === key;
        const canForce =
          item.driftStatus === 'modified' ||
          item.driftStatus === 'missing_skill';
        return (
          <div
            key={key}
            className="min-w-0 space-y-1.5 rounded bg-muted/40 p-2"
            data-testid={`inbox-managed-skill-row-${item.slug}`}
          >
            <div className={rowClass}>
              <Badge variant="secondary">{label('skillInstalled')}</Badge>
              <span className="font-mono text-[11px] text-muted-foreground">
                {item.workspaceId}
              </span>
              {item.sourceStatus === 'inactive' && (
                <Badge variant="outline">{label('skillSourceInactive')}</Badge>
              )}
              {item.sourceStatus === 'orphaned' && (
                <Badge variant="outline">{label('skillSourceOrphaned')}</Badge>
              )}
              {canForce && (
                <Badge variant="destructive">{label('skillDrifted')}</Badge>
              )}
              {item.driftStatus === 'extra_files' && (
                <Badge variant="destructive">{label('skillExtraFiles')}</Badge>
              )}
              <code className={pathClass}>{item.relativePath}</code>
            </div>

            {item.driftStatus === 'extra_files' && (
              <p role="status" className="text-[11px] text-destructive">
                {label('skillExtraFilesWarning')}
              </p>
            )}
            {canForce && (
              <p role="status" className="text-[11px] text-destructive">
                {label('skillDriftWarning')}
              </p>
            )}

            {isConfirming ? (
              <div className={rowClass}>
                <Button
                  ref={confirmRef}
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={isBusy}
                  aria-label={`${label(
                    confirmSlug.force
                      ? 'confirmForceUninstallSkill'
                      : 'confirmUninstallSkill',
                  )}: ${item.slug}`}
                  onClick={() => void uninstallItem(item, confirmSlug.force)}
                >
                  {label(
                    confirmSlug.force
                      ? 'confirmForceUninstallSkill'
                      : 'confirmUninstallSkill',
                  )}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  aria-label={`${label('cancelEdit')}: ${item.slug}`}
                  onClick={() => {
                    pendingFocusKey.current = key;
                    setConfirmSlug(null);
                  }}
                >
                  {label('cancelEdit')}
                </Button>
              </div>
            ) : item.driftStatus === 'clean' ? (
              <Button
                ref={(el) => {
                  if (el) triggerRefs.current.set(key, el);
                  else triggerRefs.current.delete(key);
                }}
                type="button"
                size="sm"
                variant="outline"
                disabled={isBusy}
                aria-label={`${label('uninstallSkill')}: ${item.slug}`}
                onClick={() => setConfirmSlug({ key, force: false })}
              >
                {label('uninstallSkill')}
              </Button>
            ) : canForce ? (
              <Button
                ref={(el) => {
                  if (el) triggerRefs.current.set(key, el);
                  else triggerRefs.current.delete(key);
                }}
                type="button"
                size="sm"
                variant="destructive"
                disabled={isBusy}
                aria-label={`${label('forceUninstallSkill')}: ${item.slug}`}
                onClick={() => setConfirmSlug({ key, force: true })}
              >
                {label('forceUninstallSkill')}
              </Button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
