/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useRef } from 'react';
import {
  useActions,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { ComposerSubmitMetadata } from '../../hooks/useComposerCore';
import type { getTranslator } from '../../i18n';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import { buildSwarmTabId } from './swarm-helpers';
import type { SwarmSummaryInfo } from './swarm-types';

export type ParsedWebShellSwarmCommand =
  | { kind: 'start'; goal: string }
  | { kind: 'overview' | 'board' }
  | { kind: 'stop' };

export function isSwarmExperimentalEnabled(
  settings: readonly { key: string; values: { effective?: unknown } }[],
  state: { error?: unknown; status?: unknown },
): boolean {
  return (
    !state.error &&
    state.status !== undefined &&
    settings.find((s) => s.key === 'experimental.swarm')?.values.effective ===
      true
  );
}

export function useAppSwarmCommand(
  opts: Omit<SwarmCommandOptions, 'available' | 'enabled'> & {
    eligible: boolean;
    shadowed: boolean;
    settings: readonly { key: string; values: { effective?: unknown } }[];
    settingsState: { error?: unknown; status?: unknown };
  },
) {
  const experimentalEnabled = isSwarmExperimentalEnabled(
    opts.settings,
    opts.settingsState,
  );
  const run = useWebShellSwarmCommand({
    ...opts,
    available: opts.eligible,
    enabled: experimentalEnabled,
  });
  const trySubmit = useCallback(
    (
      cmd: string,
      text: string,
      hasAttachments: boolean,
      blocked: boolean,
      commitAccepted?: () => void,
      retainDraft?: ComposerSubmitMetadata['retainDraftDuringSessionCreation'],
    ): boolean | undefined => {
      if (opts.shadowed || cmd.toLowerCase() !== 'swarm') return undefined;
      return run(text, hasAttachments, blocked, commitAccepted, retainDraft);
    },
    [opts.shadowed, run],
  );
  const enabled = opts.eligible && experimentalEnabled;
  const menuAvailable = enabled && !opts.shadowed;
  return useMemo(
    () => ({ enabled, menuAvailable, trySubmit }),
    [enabled, menuAvailable, trySubmit],
  );
}

export function parseWebShellSwarmCommand(
  rawText: string,
): ParsedWebShellSwarmCommand | null {
  const trimmed = rawText.trim();
  if (!/^\/swarm(?:\s|$)/i.test(trimmed)) return null;
  const rest = trimmed.slice('/swarm'.length).trim();
  if (!rest) return { kind: 'overview' };
  const [head = '', ...tail] = rest.split(/\s+/);
  const keyword = head.toLowerCase();
  if (tail.length === 0) {
    if (keyword === 'board') return { kind: 'board' };
    if (keyword === 'status') return { kind: 'overview' };
    if (keyword === 'stop') return { kind: 'stop' };
  }
  return { kind: 'start', goal: rest };
}

type SwarmCommandOptions = {
  available: boolean;
  enabled: boolean;
  t: ReturnType<typeof getTranslator>;
  connectionRef: { current: { sessionId?: string; workspaceCwd?: string } };
  ensureComposerSessionRef: { current: () => Promise<string> };
  onOpenSwarm: (request: TurnOutputOpenRequest) => void;
  pushToast: (kind: 'info' | 'warning' | 'error', msg: string) => void;
};

export function useWebShellSwarmCommand({
  available,
  enabled,
  t,
  connectionRef,
  ensureComposerSessionRef,
  onOpenSwarm,
  pushToast,
}: SwarmCommandOptions) {
  const actions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const pending = useRef(false);
  return useCallback(
    (
      text: string,
      hasAttachments: boolean,
      blocked: boolean,
      commitAccepted?: () => void,
      retainDraft?: ComposerSubmitMetadata['retainDraftDuringSessionCreation'],
    ) => {
      const parsed = parseWebShellSwarmCommand(text);
      if (!parsed) return false;
      if (!available || hasAttachments) {
        pushToast(
          'warning',
          t(
            hasAttachments
              ? 'swarm.command.textOnly'
              : 'session.workspaceActionUnavailable',
          ),
        );
        return false;
      }
      if (!enabled && parsed.kind !== 'stop') {
        pushToast('warning', t('swarm.command.disabled'));
        return false;
      }
      if (pending.current || (parsed.kind === 'start' && blocked)) {
        pushToast('info', t('swarm.command.busy'));
        return false;
      }
      const existing = connectionRef.current.sessionId;
      if (!existing && parsed.kind !== 'start') {
        pushToast('info', t('swarm.command.empty'));
        return false;
      }
      const { activateSwarm, stopSwarm } = actions;
      if (
        (parsed.kind === 'start' && !activateSwarm) ||
        (parsed.kind === 'stop' && !stopSwarm)
      ) {
        pushToast('warning', t('session.backendActionUnavailable'));
        return false;
      }
      pending.current = true;
      let owner = ownerGuard.capture();
      const run = async () => {
        const sessionId =
          existing ?? (await ensureComposerSessionRef.current());
        if (!existing) {
          if (
            connectionRef.current.sessionId &&
            connectionRef.current.sessionId !== sessionId
          )
            return;
          owner = ownerGuard.capture();
        }
        if (parsed.kind === 'stop') {
          const result = await stopSwarm!();
          if (owner.isCurrent()) {
            pushToast(
              'info',
              t(
                result.stopped
                  ? 'swarm.command.stopped'
                  : 'swarm.command.noActive',
              ),
            );
          }
          return;
        }
        const snap =
          parsed.kind === 'start'
            ? await activateSwarm!({
                title: parsed.goal.replace(/\s+/g, ' ').trim().slice(0, 60),
                goal: parsed.goal,
              })
            : await actions.getSwarm();
        if (
          !owner.isCurrent() ||
          (connectionRef.current.sessionId &&
            connectionRef.current.sessionId !== sessionId)
        )
          return;
        if (snap.state === 'not_found' || snap.unchanged || !snap.swarm) {
          pushToast('info', t('swarm.command.empty'));
          return;
        }
        if (parsed.kind === 'start') commitAccepted?.();
        onOpenSwarm(
          swarmOpenRequest(
            snap.swarm,
            parsed,
            connectionRef.current.workspaceCwd,
          ),
        );
      };
      // Share the submission's draft assignment while the welcome editor
      // moves into its new session, so acceptance clears only this goal.
      const request = !existing && retainDraft ? retainDraft(run) : run();
      void request
        .catch((err: unknown) => {
          if (
            !owner.isCurrent() ||
            (err instanceof Error && err.name === 'AbortError')
          )
            return;
          pushToast('error', err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          pending.current = false;
        });
      return Boolean(existing) && (parsed.kind !== 'start' || !commitAccepted);
    },
    [
      actions,
      available,
      enabled,
      connectionRef,
      ensureComposerSessionRef,
      onOpenSwarm,
      ownerGuard,
      pushToast,
      t,
    ],
  );
}

function swarmOpenRequest(
  swarm: SwarmSummaryInfo,
  command: ParsedWebShellSwarmCommand,
  workspaceCwd?: string,
): TurnOutputOpenRequest {
  return {
    id: buildSwarmTabId(swarm.sessionId, swarm.swarmId),
    kind: 'swarm',
    sourceSessionId: swarm.sessionId,
    title: swarm.title || swarm.swarmId,
    turnId: `swarm-cmd-${Date.now()}`,
    swarmId: swarm.swarmId,
    swarmTab: command.kind === 'board' ? 'board' : 'overview',
    createdAt: swarm.createdAt,
    workspaceCwd,
  };
}
