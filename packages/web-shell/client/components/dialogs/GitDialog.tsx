/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { Loader2Icon } from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonWorkspaceGitDiffFile } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  disambiguateWorkspaceLabels,
  workspaceBasename,
  workspaceLabel,
} from '../../utils/workspace';
import { DialogShell } from './DialogShell';
import { GitDiffContent } from './GitDiffDialog';
import { GitLogContent } from './GitLogDialog';
import { GitHubPrsContent } from './GitHubPrsDialog';
import { GitPrCreateForm } from './GitPrCreateForm';
import { GitWorktreesContent } from './GitWorktreesDialog';
import type {
  WorktreeReleaseExecuteRequest,
  WorktreeReleasePreviewRequest,
} from './worktree-release';
import {
  GitWorktreesWorkspaceSwitcher,
  getSwitchableWorktreesWorkspaces,
} from './GitWorktreesWorkspaceSwitcher';
import styles from './GitDialog.module.css';

export type GitDialogView = 'diff' | 'log' | 'prs' | 'worktrees' | 'commit';

const GITHUB_PRS_FEATURE = 'workspace_github_prs';
const GIT_WORKTREES_FEATURE = 'workspace_git_worktrees';
const GIT_WORKTREE_ARTIFACT_RELEASE_FEATURE =
  'workspace_git_worktree_artifact_release';

const TITLE_KEYS: Record<GitDialogView, string> = {
  diff: 'gitDiff.title',
  log: 'gitLog.title',
  prs: 'githubPrs.title',
  worktrees: 'gitWorktrees.title',
  commit: 'gitCommit.title',
};

const TAB_VIEWS: Exclude<GitDialogView, 'commit'>[] = [
  'diff',
  'log',
  'prs',
  'worktrees',
];
const MAX_SUMMARY_CHARS = 3500;

export function GitDialog({
  workspaceCwd,
  gitCwd,
  initialView,
  initialPrNumber,
  initialPrUrl,
  sessionId,
  lockedWorkspaceCwd,
  resolveSessionForWorkspace,
  onOpenSession,
  onNewWorktreeSession,
  onClose,
}: {
  workspaceCwd: string;
  gitCwd?: string;
  initialView: GitDialogView;
  initialPrNumber?: number;
  initialPrUrl?: string;
  sessionId?: string;
  lockedWorkspaceCwd?: string;
  resolveSessionForWorkspace?: (
    cwd: string,
    forceCreate?: boolean,
  ) => Promise<string | undefined>;
  /** Worktrees/PRs tab: switch to a session that lives in a worktree or PR. */
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  /** Worktrees tab: start a new session in a fresh worktree. */
  onNewWorktreeSession?: (workspaceCwd?: string) => void;
  onClose: () => void;
}) {
  const { t, isRtl } = useI18n();
  const { client, capabilities } = useWorkspace();
  const gitSessionId = gitCwd ? sessionId : undefined;
  const prsSupported =
    capabilities?.features?.includes(GITHUB_PRS_FEATURE) === true;
  const worktreesSupported =
    capabilities?.features?.includes(GIT_WORKTREES_FEATURE) === true;
  const worktreeArtifactReleaseSupported =
    capabilities?.features?.includes(GIT_WORKTREE_ARTIFACT_RELEASE_FEATURE) ===
    true;
  const tabViews = TAB_VIEWS.filter(
    (v) =>
      (v !== 'prs' || prsSupported) &&
      (v !== 'worktrees' || worktreesSupported),
  );
  const [view, setView] = useState(initialView);
  const [worktreesWorkspaceCwd, setWorktreesWorkspaceCwd] = useState<string>();
  const [commitTabVisible, setCommitTabVisible] = useState(
    initialView === 'commit',
  );
  const [subtitle, setSubtitle] = useState<string>();
  useEffect(() => {
    setWorktreesWorkspaceCwd(undefined);
  }, [workspaceCwd]);
  const [commitMsg, setCommitMsg] = useState('');
  const [commitBusy, setCommitBusy] = useState<'commit' | 'push' | null>(null);
  const [generating, setGenerating] = useState(false);
  const [genFailed, setGenFailed] = useState(false);
  const [prFormOpen, setPrFormOpen] = useState(false);
  const [prBusy, setPrBusy] = useState(false);
  const [commitStatus, setCommitStatus] = useState<{
    msg: string;
    type: 'error' | 'success';
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const skipCommitGenRef = useRef(false);
  const resolveSessionRef = useRef(resolveSessionForWorkspace);
  resolveSessionRef.current = resolveSessionForWorkspace;
  const sessionIdRef = useRef(sessionId);
  // Reset only when the prop actually changes — an unconditional render-body
  // sync would clobber the fresh id the dialog resolves for its own side
  // queries (commit-message generation) before the PR binding reads it.
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  const resolveCurrentSession = useCallback(
    () =>
      resolveSessionRef.current
        ? resolveSessionRef.current(gitCwd ?? workspaceCwd)
        : sessionIdRef.current
          ? Promise.resolve(sessionIdRef.current)
          : Promise.resolve(undefined),
    [gitCwd, workspaceCwd],
  );

  const getCurrentSessionId = useCallback(() => sessionIdRef.current, []);

  // btwSession with automatic retry: if the resolved session is stale
  // (daemon restarted, session evicted), force-create a new one and retry.
  const btwWithRetry = useCallback(
    async (sid: string, prompt: string, signal: AbortSignal) => {
      try {
        return await client.btwSession(sid, prompt, { signal });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/no session/i.test(msg) && resolveSessionRef.current) {
          const fresh = await resolveSessionRef.current(
            gitCwd ?? workspaceCwd,
            true,
          );
          if (fresh && fresh !== sid && !signal.aborted) {
            sessionIdRef.current = fresh;
            return client.btwSession(fresh, prompt, { signal });
          }
        }
        throw err;
      }
    },
    [client, workspaceCwd, gitCwd],
  );
  const btwWithRetryRef = useRef(btwWithRetry);
  btwWithRetryRef.current = btwWithRetry;

  const isCommit = view === 'commit';
  const effectiveTab = isCommit ? 'diff' : view;

  // Auto-generate commit message via session side-query when commit view opens.
  useEffect(() => {
    if (!isCommit) return;
    if (skipCommitGenRef.current) {
      skipCommitGenRef.current = false;
      setGenerating(false);
      setGenFailed(false);
      return;
    }
    const abort = new AbortController();
    setGenerating(true);
    setGenFailed(false);
    setCommitMsg('');

    resolveCurrentSession()
      .then((sid) => {
        if (abort.signal.aborted) return;
        if (!sid) {
          setGenFailed(true);
          setGenerating(false);
          return;
        }
        const ws = client.workspaceByCwd(workspaceCwd);
        return ws.workspaceGitDiff(gitCwd, gitSessionId).then((diff) => {
          if (abort.signal.aborted) return;
          if (diff.files.length === 0) {
            setGenerating(false);
            return;
          }
          const fileLines = diff.files.map((f: DaemonWorkspaceGitDiffFile) => {
            const status = f.isUntracked
              ? 'new'
              : f.isDeleted
                ? 'deleted'
                : 'modified';
            const counts = f.isBinary
              ? ' (binary)'
              : ` (+${f.added ?? 0} -${f.removed ?? 0})`;
            const rename = f.oldPath ? ` (renamed from ${f.oldPath})` : '';
            return `${status}: ${f.path}${counts}${rename}`;
          });
          let fileSummary = fileLines.join('\n');
          if (fileSummary.length > MAX_SUMMARY_CHARS) {
            let truncated = '';
            let included = 0;
            for (const line of fileLines) {
              if (truncated.length + line.length + 1 > MAX_SUMMARY_CHARS) break;
              truncated += (truncated ? '\n' : '') + line;
              included++;
            }
            fileSummary =
              truncated + `\n(…and ${fileLines.length - included} more files)`;
          }
          const prompt =
            `Generate a concise git commit message for these changes. ` +
            `Reply with ONLY the commit message text, no quotes, no explanation.\n\n${fileSummary}`;
          return btwWithRetryRef
            .current(sid, prompt, abort.signal)
            .then((result) => {
              if (abort.signal.aborted) return;
              if (result.answer) setCommitMsg(result.answer.trim());
            });
        });
      })
      .catch(() => {
        if (!abort.signal.aborted) setGenFailed(true);
      })
      .finally(() => {
        if (!abort.signal.aborted) setGenerating(false);
      });

    return () => {
      abort.abort();
    };
  }, [
    isCommit,
    client,
    workspaceCwd,
    gitCwd,
    gitSessionId,
    resolveCurrentSession,
  ]);

  const clampedTab = tabViews.includes(
    effectiveTab as (typeof tabViews)[number],
  )
    ? effectiveTab
    : 'diff';

  const selectView = useCallback((next: GitDialogView) => {
    setSubtitle(undefined);
    setView(next);
  }, []);

  const handleCreatePrFromPrsTab = useCallback(() => {
    skipCommitGenRef.current = true;
    setCommitTabVisible(true);
    setPrFormOpen(true);
    selectView('commit');
  }, [selectView]);

  const selectAndFocus = (next: GitDialogView) => {
    selectView(next);
    document.getElementById(`git-dialog-tab-${next}`)?.focus();
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const forwardKey = isRtl ? 'ArrowLeft' : 'ArrowRight';
    const backwardKey = isRtl ? 'ArrowRight' : 'ArrowLeft';
    if (isCommit) {
      if (event.key === backwardKey) {
        event.preventDefault();
        selectAndFocus(tabViews[tabViews.length - 1]);
      } else if (event.key === forwardKey || event.key === 'Home') {
        event.preventDefault();
        selectAndFocus(tabViews[0]);
      } else if (event.key === 'End') {
        event.preventDefault();
      }
      return;
    }
    const index = tabViews.indexOf(clampedTab as (typeof tabViews)[number]);
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const delta = event.key === forwardKey ? 1 : -1;
      selectAndFocus(
        tabViews[(index + delta + tabViews.length) % tabViews.length],
      );
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      selectAndFocus(tabViews[0]);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      selectAndFocus(tabViews[tabViews.length - 1]);
    }
  };

  const doCommit = useCallback(
    async (andPush: boolean) => {
      if (commitBusy || prBusy || !commitMsg.trim()) return;
      setCommitBusy(andPush ? 'push' : 'commit');
      setCommitStatus(null);
      try {
        const ws = client.workspaceByCwd(workspaceCwd);
        const result = await ws.workspaceGitCommit(
          commitMsg.trim(),
          { all: true },
          gitCwd,
          gitSessionId,
        );
        if (andPush) {
          try {
            await ws.workspaceGitPush(
              { setUpstream: true },
              gitCwd,
              gitSessionId,
            );
            setCommitMsg('');
            setCommitStatus({
              msg: t('gitCommit.commitPushSuccess', { sha: result.sha }),
              type: 'success',
            });
          } catch (pushErr) {
            setCommitStatus({
              msg: t('gitCommit.commitSuccessPushFailed', {
                sha: result.sha,
                error:
                  pushErr instanceof Error ? pushErr.message : String(pushErr),
              }),
              type: 'error',
            });
          }
        } else {
          setCommitMsg('');
          setCommitStatus({
            msg: t('gitCommit.commitSuccess', { sha: result.sha }),
            type: 'success',
          });
        }
      } catch (err) {
        setCommitStatus({
          msg: err instanceof Error ? err.message : String(err),
          type: 'error',
        });
      } finally {
        setCommitBusy(null);
      }
    },
    [
      client,
      workspaceCwd,
      gitCwd,
      gitSessionId,
      commitMsg,
      commitBusy,
      prBusy,
      t,
    ],
  );

  const labeledWorkspaces = useMemo(
    () =>
      disambiguateWorkspaceLabels(
        (capabilities?.workspaces ?? [])
          .filter((ws) => ws.kind !== 'live')
          .map((ws) => ({ ...ws, label: workspaceLabel(ws) })),
      ),
    [capabilities?.workspaces],
  );
  const switchableWorktreesWorkspaces = useMemo(
    () =>
      getSwitchableWorktreesWorkspaces(
        capabilities?.workspaces,
        lockedWorkspaceCwd,
      ),
    [capabilities?.workspaces, lockedWorkspaceCwd],
  );
  const effectiveWorktreesWorkspaceCwd =
    worktreesWorkspaceCwd &&
    switchableWorktreesWorkspaces.some((ws) => ws.cwd === worktreesWorkspaceCwd)
      ? worktreesWorkspaceCwd
      : workspaceCwd;
  const effectiveWorkspaceCwd =
    !isCommit && clampedTab === 'worktrees'
      ? effectiveWorktreesWorkspaceCwd
      : workspaceCwd;
  const handleWorktreesWorkspaceChange = useCallback(
    (nextCwd: string) => {
      if (nextCwd === effectiveWorktreesWorkspaceCwd) return;
      setWorktreesWorkspaceCwd(nextCwd);
      setSubtitle(undefined);
    },
    [effectiveWorktreesWorkspaceCwd],
  );
  const previewRelease = useCallback(
    async ({
      workspaceCwd: targetCwd,
      worktreePath,
    }: WorktreeReleasePreviewRequest) => {
      const result = await client
        .workspaceByCwd(targetCwd)
        .workspaceGitWorktreeArtifactReleasePreview(worktreePath);
      return {
        worktreePath,
        planId: result.planId ?? '',
        onlyDisposablePaths: result.paths,
        releasableBytes: result.releasableBytes,
        allowed: !result.blocked && result.paths.length > 0,
        ...(result.blockReason ? { blockedReason: result.blockReason } : {}),
      };
    },
    [client],
  );
  const executeRelease = useCallback(
    async ({
      workspaceCwd: targetCwd,
      worktreePath,
      planId,
    }: WorktreeReleaseExecuteRequest) => {
      const result = await client
        .workspaceByCwd(targetCwd)
        .workspaceGitWorktreeArtifactRelease(worktreePath, planId);
      return {
        releasedBytes: result.releasedBytes,
        releasedPaths: result.paths,
      };
    },
    [client],
  );
  const workspaceLabelText = effectiveWorkspaceCwd
    ? (labeledWorkspaces.find((ws) => ws.cwd === effectiveWorkspaceCwd)
        ?.label ?? workspaceBasename(effectiveWorkspaceCwd))
    : undefined;
  const dialogSubtitle =
    workspaceLabelText && subtitle
      ? `${workspaceLabelText} · ${subtitle}`
      : (workspaceLabelText ?? subtitle);

  return (
    <DialogShell
      title={t(TITLE_KEYS[isCommit ? 'commit' : clampedTab])}
      subtitle={dialogSubtitle}
      size="xl"
      allowFullscreen
      onClose={onClose}
    >
      <div className={styles.content}>
        <div className={styles.tabBarRow}>
          <div className={styles.tabBar} role="tablist">
            {tabViews.map((name) => (
              <button
                key={name}
                id={`git-dialog-tab-${name}`}
                type="button"
                role="tab"
                aria-selected={clampedTab === name && !isCommit}
                aria-controls="git-dialog-panel"
                tabIndex={clampedTab === name && !isCommit ? 0 : -1}
                className={`${styles.tab}${clampedTab === name && !isCommit ? ` ${styles.tabActive}` : ''}`}
                onClick={() => selectView(name)}
                onKeyDown={onTabKeyDown}
              >
                {t(TITLE_KEYS[name])}
              </button>
            ))}
            {commitTabVisible && (
              <button
                id="git-dialog-tab-commit"
                type="button"
                role="tab"
                aria-selected={isCommit}
                aria-controls="git-dialog-panel"
                tabIndex={isCommit ? 0 : -1}
                className={`${styles.tab}${isCommit ? ` ${styles.tabActive}` : ''}`}
                onKeyDown={onTabKeyDown}
                onClick={() => selectView('commit')}
              >
                {t('gitCommit.title')}
              </button>
            )}
          </div>
          {!isCommit && clampedTab === 'worktrees' && (
            <GitWorktreesWorkspaceSwitcher
              workspaces={switchableWorktreesWorkspaces}
              value={effectiveWorktreesWorkspaceCwd}
              onChange={handleWorktreesWorkspaceChange}
            />
          )}
        </div>
        <div
          id="git-dialog-panel"
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby={`git-dialog-tab-${isCommit ? 'commit' : clampedTab}`}
        >
          {clampedTab === 'diff' || isCommit ? (
            <GitDiffContent
              workspaceCwd={workspaceCwd}
              gitCwd={gitCwd}
              gitSessionId={gitSessionId}
              onSubtitleChange={setSubtitle}
            />
          ) : clampedTab === 'log' ? (
            <GitLogContent
              workspaceCwd={workspaceCwd}
              gitCwd={gitCwd}
              gitSessionId={gitSessionId}
              onSubtitleChange={setSubtitle}
            />
          ) : clampedTab === 'worktrees' ? (
            <GitWorktreesContent
              key={effectiveWorktreesWorkspaceCwd}
              workspaceCwd={effectiveWorktreesWorkspaceCwd}
              onOpenSession={
                onOpenSession
                  ? (targetSessionId, targetWorkspaceCwd) =>
                      onOpenSession(
                        targetSessionId,
                        targetWorkspaceCwd ?? effectiveWorktreesWorkspaceCwd,
                      )
                  : undefined
              }
              onNewWorktreeSession={
                onNewWorktreeSession
                  ? () => onNewWorktreeSession(effectiveWorktreesWorkspaceCwd)
                  : undefined
              }
              onSubtitleChange={setSubtitle}
              onPreviewRelease={
                worktreeArtifactReleaseSupported ? previewRelease : undefined
              }
              onExecuteRelease={
                worktreeArtifactReleaseSupported ? executeRelease : undefined
              }
            />
          ) : (
            <GitHubPrsContent
              workspaceCwd={workspaceCwd}
              sessionId={sessionId}
              initialPrNumber={initialPrNumber}
              initialPrUrl={initialPrUrl}
              onOpenSession={
                onOpenSession
                  ? (targetSessionId) => {
                      onClose();
                      onOpenSession(targetSessionId);
                    }
                  : undefined
              }
              onNewWorktreeSession={
                onNewWorktreeSession
                  ? () => {
                      onClose();
                      onNewWorktreeSession();
                    }
                  : undefined
              }
              onSubtitleChange={setSubtitle}
              onCreatePr={handleCreatePrFromPrsTab}
            />
          )}
        </div>
        {commitTabVisible && (
          <div className={styles.commitPanel} hidden={!isCommit}>
            <textarea
              ref={textareaRef}
              className={styles.commitMessage}
              placeholder={
                generating
                  ? t('gitCommit.generating')
                  : genFailed
                    ? t('gitCommit.genFailed')
                    : t('gitCommit.messagePlaceholder')
              }
              value={commitMsg}
              disabled={generating}
              onChange={(e) => setCommitMsg(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void doCommit(false);
                }
              }}
            />
            {commitStatus && (
              <div
                className={`${styles.commitStatus} ${
                  commitStatus.type === 'error'
                    ? styles.commitStatusError
                    : styles.commitStatusSuccess
                }`}
              >
                {commitStatus.msg}
              </div>
            )}
            <div className={styles.commitActions}>
              <button
                type="button"
                className={`${styles.commitBtn} ${styles.commitBtnPrimary}`}
                disabled={!commitMsg.trim() || !!commitBusy || prBusy}
                onClick={() => void doCommit(false)}
              >
                {commitBusy === 'commit' && (
                  <Loader2Icon size={14} className={styles.spin} />
                )}
                {t('gitCommit.commit')}
              </button>
              <button
                type="button"
                className={`${styles.commitBtn} ${styles.commitBtnSecondary}`}
                disabled={!commitMsg.trim() || !!commitBusy || prBusy}
                onClick={() => void doCommit(true)}
              >
                {commitBusy === 'push' && (
                  <Loader2Icon size={14} className={styles.spin} />
                )}
                {t('gitCommit.commitAndPush')}
              </button>
              {prsSupported && (
                <button
                  type="button"
                  className={`${styles.commitBtn} ${styles.commitBtnSecondary}`}
                  disabled={!!commitBusy || prBusy}
                  onClick={() => setPrFormOpen((v) => !v)}
                >
                  {t('gitCommit.createPr')}
                </button>
              )}
            </div>
            {prsSupported && (
              <GitPrCreateForm
                workspaceCwd={workspaceCwd}
                gitCwd={gitCwd}
                gitSessionId={gitSessionId}
                open={prFormOpen}
                onOpenChange={setPrFormOpen}
                disabled={!!commitBusy}
                resolveSession={resolveCurrentSession}
                getSessionId={getCurrentSessionId}
                btwWithRetry={btwWithRetry}
                onBusyChange={setPrBusy}
                onCloseDialog={onClose}
              />
            )}
          </div>
        )}
      </div>
    </DialogShell>
  );
}
