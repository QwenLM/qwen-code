/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonGitHubPullRequestList } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { BARE_PR_NUMBER_PATTERN, canonicalPrUrl } from '../../utils/pr-command';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { DialogShell } from './DialogShell';

export interface BindSessionPrPayload {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
}

interface BindSessionPrDialogProps {
  workspaceCwd: string;
  busy: boolean;
  /** Daemon-side failure surfaced by the panel; resolution errors are internal. */
  error?: string;
  onSubmit: (pr: BindSessionPrPayload) => void;
  onClose: () => void;
}

// The daemon answers a missing/unauthenticated gh with this code; surface the
// install guidance instead of "paste the URL" (a URL bind would persist a
// state the refresh sweep can never resolve without gh). Mirrors the
// module-private errorCode() in GitHubPrsDialog.tsx.
function daemonErrorCode(error: unknown): unknown {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  return body && typeof body === 'object'
    ? (body as { code?: unknown }).code
    : undefined;
}

function isUnsupportedResolveError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; body?: unknown };
  const body =
    record.body && typeof record.body === 'object'
      ? (record.body as { status?: unknown; code?: unknown })
      : undefined;
  const status =
    typeof record.status === 'number'
      ? record.status
      : typeof body?.status === 'number'
        ? body.status
        : undefined;
  if (status === 404 || status === 405 || status === 501) return true;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  return code === 'not_found' || code === 'unsupported';
}

/**
 * Supplementary PR registration: binds an existing PR the automatic paths
 * missed. A URL binds normalized to its canonical /pull/<N> spelling (the
 * daemon's refresh sweep resolves its state); a bare number or #N prefers
 * `workspaceGitHubResolvePullRequest` (supporting any open/merged/closed PR
 * beyond the 30-item list cap) and falls back to the cached open-PR list
 * when speaking to an older daemon without the resolve route.
 */
export function BindSessionPrDialog({
  workspaceCwd,
  busy,
  error,
  onSubmit,
  onClose,
}: BindSessionPrDialogProps) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  const [value, setValue] = useState('');
  const [localError, setLocalError] = useState<string | undefined>();
  const [resolving, setResolving] = useState(false);
  const [prList, setPrList] = useState<DaemonGitHubPullRequestList | null>(
    null,
  );
  const resolveUnsupportedRef = useRef(false);
  // A cancelled dialog must not submit the in-flight resolution: the
  // parent's guard reads a closure-captured target and runs unconditionally,
  // so the liveness check lives here, after every await.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const submit = async () => {
    const input = value.trim().replace(/^#/, '');
    setLocalError(undefined);

    const canonical = canonicalPrUrl(input);
    if (canonical) {
      onSubmit(canonical);
      return;
    }

    if (!BARE_PR_NUMBER_PATTERN.test(input)) {
      setLocalError(t('sessionsOverview.bindPrInvalid'));
      return;
    }
    const number = Number(input);

    // A cwd-less legacy session has no workspace PR routes to resolve
    // against; asking for the URL beats a request no route resolves.
    if (!workspaceCwd) {
      setLocalError(t('sessionsOverview.bindPrListFailed'));
      return;
    }

    const ws = client.workspaceByCwd(workspaceCwd);
    const canResolve =
      !resolveUnsupportedRef.current &&
      typeof ws.workspaceGitHubResolvePullRequest === 'function';

    if (canResolve) {
      setResolving(true);
      let fallbackToList = false;
      try {
        const resolved = await ws.workspaceGitHubResolvePullRequest(
          String(number),
        );
        if (!aliveRef.current) return;
        if (resolved.status === 'pr') {
          const resolvedCanonical = canonicalPrUrl(resolved.url);
          if (!resolvedCanonical) {
            setLocalError(t('sessionsOverview.bindPrListFailed'));
            return;
          }
          onSubmit({
            number: resolvedCanonical.number,
            url: resolvedCanonical.url,
            state: resolved.state,
          });
          return;
        }
        if (resolved.reason === 'unavailable') {
          setLocalError(t('githubPrs.cliUnavailable'));
          return;
        }
        if (resolved.reason === 'timeout') {
          setLocalError(
            t('workspacePrsS2.bindResolveTimeout', {
              number: String(number),
            }),
          );
          return;
        }
        if (resolved.reason === 'failed') {
          setLocalError(
            t('workspacePrsS2.bindResolveFailed', { number: String(number) }),
          );
          return;
        }
        setLocalError(t('sessionsOverview.bindPrListFailed'));
        return;
      } catch (err) {
        if (!aliveRef.current) return;
        if (isUnsupportedResolveError(err)) {
          resolveUnsupportedRef.current = true;
          fallbackToList = true;
        } else {
          setLocalError(
            daemonErrorCode(err) === 'github_cli_unavailable'
              ? t('githubPrs.cliUnavailable')
              : t('workspacePrsS2.bindResolveFailed', {
                  number: String(number),
                }),
          );
          return;
        }
      } finally {
        if (aliveRef.current && !fallbackToList) setResolving(false);
      }
    }

    let list = prList;
    if (!list) {
      setResolving(true);
      try {
        list = await ws.workspaceGitHubPullRequests();
        if (!aliveRef.current) return;
        setPrList(list);
      } catch (err) {
        if (aliveRef.current) {
          setLocalError(
            daemonErrorCode(err) === 'github_cli_unavailable'
              ? t('githubPrs.cliUnavailable')
              : t('sessionsOverview.bindPrListFailed'),
          );
        }
        return;
      } finally {
        if (aliveRef.current) setResolving(false);
      }
    } else if (aliveRef.current) {
      setResolving(false);
    }
    if (!aliveRef.current) return;
    if (!list.available) {
      setLocalError(t('sessionsOverview.bindPrUnavailable'));
      return;
    }
    const match = list.pullRequests.find((pr) => pr.number === number);
    if (!match) {
      setLocalError(
        t('sessionsOverview.bindPrNotInList', { number: String(number) }),
      );
      return;
    }
    // The list only carries open/draft PRs; draft records as open.
    onSubmit({ number: match.number, url: match.url, state: 'open' });
  };

  // A fresh local validation message outranks the host's stale daemon
  // error; editing clears the local one so it never describes input the
  // user already replaced.
  const shownError = localError ?? error;
  const disabled = busy || resolving || !value.trim();

  // Both phases stay dismissible: the aliveRef guard already prevents a
  // closed dialog from submitting, so trapping the user behind a slow list
  // fetch would be strictly worse. aria-busy conveys the in-flight state.
  return (
    <DialogShell
      title={t('sessionsOverview.bindPr')}
      size="sm"
      onClose={onClose}
    >
      <form
        className="flex flex-col gap-4"
        aria-busy={busy || resolving}
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled) void submit();
        }}
      >
        <Input
          autoFocus
          aria-label={t('sessionsOverview.bindPr')}
          placeholder={t('sessionsOverview.bindPrPlaceholder')}
          maxLength={2048}
          value={value}
          disabled={busy || resolving}
          onChange={(event) => {
            setValue(event.target.value);
            if (localError) setLocalError(undefined);
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229)
            ) {
              event.preventDefault();
            }
          }}
        />
        {shownError && (
          <p role="alert" className="text-sm text-destructive">
            {shownError}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={disabled}>
            {t('sessionsOverview.bindPrSubmit')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
