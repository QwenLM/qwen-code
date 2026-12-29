/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  EyeIcon,
  FileTextIcon,
  Loader2Icon,
  PencilIcon,
  SearchIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonWorkspaceGitDiffFile } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { Markdown } from '../messages/Markdown';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { buildPrCreatePrompt } from './git-pr-create-prompt';
import styles from './GitDialog.module.css';

const MAX_SUMMARY_CHARS = 3500;

type BranchList = {
  local: string[];
  remotes: [string, string[]][];
} | null;

function BranchSelect({
  value,
  onChange,
  branches,
  error = false,
  onRetry,
}: {
  value: string;
  onChange: (v: string) => void;
  branches: BranchList;
  error?: boolean;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const q = search.toLowerCase().trim();

  const filteredRemotes = branches
    ? branches.remotes
        .map(
          ([remote, names]) =>
            [
              remote,
              names.filter((n) => !q || n.toLowerCase().includes(q)),
            ] as [string, string[]],
        )
        .filter(
          ([remote, names]) =>
            names.length > 0 || remote.toLowerCase().includes(q),
        )
    : [];

  const filteredLocal = branches
    ? branches.local.filter((n) => !q || n.toLowerCase().includes(q))
    : [];

  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (v) setTimeout(() => inputRef.current?.focus(), 50);
        else setSearch('');
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className={styles.branchSelectTrigger}
          aria-label={t('branchSelect.baseBranch')}
        >
          <span className={styles.branchSelectValue}>
            {value
              ? value.includes('/')
                ? value.slice(value.indexOf('/') + 1)
                : value
              : 'main'}
          </span>
          <ChevronDownIcon size={12} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className={styles.branchSelectPopover}
        side="bottom"
        align="start"
        sideOffset={4}
      >
        <div className={styles.branchSelectSearch}>
          <SearchIcon size={13} />
          <input
            ref={inputRef}
            className={styles.branchSelectInput}
            placeholder={t('branchSelect.search')}
            aria-label={t('branchSelect.search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className={styles.branchSelectList}>
          {filteredRemotes.map(([remote, names]) => (
            <div key={remote}>
              <div className={styles.branchSelectGroup}>{remote}</div>
              {names.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`${styles.branchSelectItem} ${
                    n === value ? styles.branchSelectItemActive : ''
                  }`}
                  onClick={() => {
                    onChange(n);
                    setOpen(false);
                  }}
                >
                  {n.includes('/') ? n.slice(n.indexOf('/') + 1) : n}
                </button>
              ))}
            </div>
          ))}
          {filteredLocal.length > 0 && (
            <div>
              <div className={styles.branchSelectGroup}>
                {t('branchSelect.local')}
              </div>
              {filteredLocal.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`${styles.branchSelectItem} ${
                    n === value ? styles.branchSelectItemActive : ''
                  }`}
                  onClick={() => {
                    onChange(n);
                    setOpen(false);
                  }}
                >
                  {n}
                </button>
              ))}
            </div>
          )}
          {!branches &&
            (error ? (
              <div className={styles.branchSelectEmpty}>
                {t('branchSelect.error')}
                {onRetry && (
                  <button
                    type="button"
                    className={styles.branchSelectRetry}
                    onClick={onRetry}
                  >
                    {t('branchSelect.retry')}
                  </button>
                )}
              </div>
            ) : (
              <div className={styles.branchSelectEmpty}>
                {t('branchSelect.loading')}
              </div>
            ))}
          {branches &&
            filteredRemotes.length === 0 &&
            filteredLocal.length === 0 && (
              <div className={styles.branchSelectEmpty}>
                {t('branchSelect.noMatches')}
              </div>
            )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface GitPrCreateFormProps {
  workspaceCwd: string;
  gitCwd?: string;
  gitSessionId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  resolveSession: () => Promise<string | undefined>;
  getSessionId: () => string | undefined;
  btwWithRetry: (
    sid: string,
    prompt: string,
    signal: AbortSignal,
  ) => Promise<{ answer?: string | null }>;
  onBusyChange?: (busy: boolean) => void;
  onCloseDialog: () => void;
}

export function GitPrCreateForm({
  workspaceCwd,
  gitCwd,
  gitSessionId,
  open,
  onOpenChange,
  disabled = false,
  resolveSession,
  getSessionId,
  btwWithRetry,
  onBusyChange,
  onCloseDialog,
}: GitPrCreateFormProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const { client } = useWorkspace();
  const draftCheckboxId = useId();
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prBase, setPrBase] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [templateLoaded, setTemplateLoaded] = useState(false);
  const [prBusy, setPrBusy] = useState(false);
  const [prGenerating, setPrGenerating] = useState(false);
  const [prPreview, setPrPreview] = useState(false);
  const [prBranches, setPrBranches] = useState<BranchList>(null);
  const [prBranchesError, setPrBranchesError] = useState(false);
  const prHeadInfoRef = useRef<{ hasUpstream: boolean } | null>(null);
  const [prStatus, setPrStatus] = useState<{
    msg: string;
    type: 'error' | 'success';
    url?: string;
    number?: number;
    isDraft?: boolean;
  } | null>(null);
  const resolveSessionRef = useRef(resolveSession);
  resolveSessionRef.current = resolveSession;
  const btwWithRetryRef = useRef(btwWithRetry);
  btwWithRetryRef.current = btwWithRetry;
  const getSessionIdRef = useRef(getSessionId);
  getSessionIdRef.current = getSessionId;
  const tRef = useRef(t);
  tRef.current = t;
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    onBusyChange?.(prBusy);
  }, [prBusy, onBusyChange]);

  const loadPrBranches = useCallback(() => {
    const ws = client.workspaceByCwd(workspaceCwd);
    setPrBranchesError(false);
    ws.workspaceGitBranches(gitCwd, gitSessionId)
      .then((branches) => {
        if (!aliveRef.current) return;
        const local = branches.local.map((b) => b.name);
        const remoteMap = new Map<string, string[]>();
        for (const b of branches.remote) {
          const slash = b.name.indexOf('/');
          const remote = slash > 0 ? b.name.slice(0, slash) : 'other';
          let list = remoteMap.get(remote);
          if (!list) {
            list = [];
            remoteMap.set(remote, list);
          }
          list.push(b.name);
        }
        setPrBranches({ local, remotes: Array.from(remoteMap.entries()) });
        const head = branches.local.find((b) => b.isHead);
        prHeadInfoRef.current = head
          ? { hasUpstream: Boolean(head.upstream) }
          : null;
      })
      .catch(() => {
        if (!aliveRef.current) return;
        setPrBranches(null);
        setPrBranchesError(true);
        prHeadInfoRef.current = null;
      });
  }, [client, workspaceCwd, gitCwd, gitSessionId]);

  useEffect(() => {
    if (!open) return;
    const ws = client.workspaceByCwd(workspaceCwd);

    loadPrBranches();

    setPrStatus(null);
    setTemplateLoaded(false);
    setPrGenerating(true);
    const abort = new AbortController();

    const baseBranchPromise = ws
      .workspaceGitHubDefaultBranch()
      .then((r) => r.branch)
      .catch(() => 'origin/main');

    const templatePromise =
      typeof ws.workspaceGitHubPullRequestTemplate === 'function'
        ? Promise.resolve(
            ws.workspaceGitHubPullRequestTemplate(gitCwd, gitSessionId),
          )
            .then((r) =>
              typeof r?.template === 'string' && r.template.trim().length > 0
                ? r.template
                : null,
            )
            .catch(() => null)
        : Promise.resolve<string | null>(null);

    let discoveredTemplate: string | null = null;
    Promise.all([
      baseBranchPromise,
      templatePromise,
      resolveSessionRef.current(),
    ])
      .then(([base, repoTemplate, sid]) => {
        if (abort.signal.aborted) return;
        discoveredTemplate = repoTemplate;
        setPrBase(base);
        setTemplateLoaded(repoTemplate !== null);
        if (!sid) {
          if (repoTemplate) setPrBody(repoTemplate);
          return ws
            .workspaceGit({ cwd: gitCwd, sessionId: gitSessionId })
            .then((git) => {
              if (!abort.signal.aborted && git.branch && !git.detached) {
                setPrTitle(git.branch);
              }
            })
            .catch(() => {});
        }
        return Promise.all([
          ws.workspaceGitLog(50, 0, gitCwd, `${base}..HEAD`, {
            sessionId: gitSessionId,
          }),
          ws.workspaceGitDiff(gitCwd, gitSessionId),
        ]).then(([log, diff]) => {
          if (abort.signal.aborted) return;
          if (!log.available) {
            if (repoTemplate) setPrBody(repoTemplate);
            setPrStatus({
              msg: tRef.current('gitCommit.prLogUnavailable'),
              type: 'error',
            });
            return;
          }
          const commitSummary =
            log.entries.length > 0
              ? log.entries
                  .map((e) => `- ${e.shortSha} ${e.subject}`)
                  .join('\n')
              : '(no commits ahead of base)';
          const uncommittedLines = diff.files.map(
            (f: DaemonWorkspaceGitDiffFile) => {
              const status = f.isUntracked
                ? 'new'
                : f.isDeleted
                  ? 'deleted'
                  : 'modified';
              return `${status}: ${f.path}`;
            },
          );
          let uncommitted = uncommittedLines.join('\n');
          if (uncommitted.length > MAX_SUMMARY_CHARS) {
            let truncated = '';
            let included = 0;
            for (const line of uncommittedLines) {
              if (truncated.length + line.length + 1 > MAX_SUMMARY_CHARS) break;
              truncated += (truncated ? '\n' : '') + line;
              included++;
            }
            uncommitted =
              truncated +
              `\n(…and ${uncommittedLines.length - included} more files)`;
          }
          const prompt = buildPrCreatePrompt({
            base,
            commitSummary,
            uncommittedSummary: uncommitted
              ? `Uncommitted changes:\n${uncommitted}`
              : '',
            template: repoTemplate,
          });
          return btwWithRetryRef
            .current(sid, prompt, abort.signal)
            .then((result) => {
              if (abort.signal.aborted) return;
              if (result?.answer) {
                const lines = result.answer.trim().split('\n');
                setPrTitle(lines[0] ?? '');
                setPrBody(lines.slice(1).join('\n').trim());
              } else {
                if (repoTemplate) setPrBody(repoTemplate);
                console.warn(
                  '[GitPrCreateForm] btwSession returned null answer',
                );
              }
            });
        });
      })
      .catch((err) => {
        if (!abort.signal.aborted) {
          console.error('[GitPrCreateForm] PR generation failed:', err);
          if (discoveredTemplate) setPrBody(discoveredTemplate);
          setPrStatus({
            msg: err instanceof Error ? err.message : String(err),
            type: 'error',
          });
          ws.workspaceGit({ cwd: gitCwd, sessionId: gitSessionId })
            .then((git) => {
              if (!abort.signal.aborted && git.branch && !git.detached) {
                setPrTitle(git.branch);
              }
            })
            .catch(() => {});
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setPrGenerating(false);
      });

    return () => abort.abort();
  }, [open, client, workspaceCwd, gitCwd, gitSessionId, loadPrBranches]);

  const doCreatePr = useCallback(async () => {
    if (!prTitle.trim() || prGenerating || prBusy) return;
    setPrBusy(true);
    setPrStatus(null);
    if (prHeadInfoRef.current && !prHeadInfoRef.current.hasUpstream) {
      setPrStatus({ msg: t('gitCommit.prPushFirst'), type: 'error' });
      setPrBusy(false);
      return;
    }
    const submitAsDraft = prDraft;
    try {
      const ws = client.workspaceByCwd(workspaceCwd);
      const trimmedBase = prBase.trim();
      const remotePrefix = (prBranches?.remotes ?? [])
        .map(([name]) => name)
        .sort((a, b) => b.length - a.length)
        .find((name) => trimmedBase.startsWith(`${name}/`));
      const baseBranch = remotePrefix
        ? trimmedBase.slice(remotePrefix.length + 1)
        : trimmedBase;
      const result = await ws.workspaceGitHubCreatePullRequest(
        {
          title: prTitle.trim(),
          body: prBody.trim() || undefined,
          base: baseBranch || undefined,
          ...(submitAsDraft ? { draft: true } : {}),
        },
        gitCwd,
        gitSessionId,
      );
      setPrStatus({
        msg: submitAsDraft
          ? t('gitPrCreate.draftCreated', { number: result.number ?? '' })
          : t('gitCommit.prCreated', { number: result.number ?? '' }),
        type: 'success',
        url: result.url,
        ...(typeof result.number === 'number' ? { number: result.number } : {}),
        isDraft: submitAsDraft,
      });
      onOpenChange(false);
      if (typeof result.number === 'number' && result.url) {
        const pr = {
          number: result.number,
          url: result.url,
          state: 'open' as const,
        };
        const sid = getSessionIdRef.current();
        if (sid) {
          ws.updateSessionMetadata(sid, { pr }).catch((err: unknown) => {
            console.warn(
              'Failed to bind PR to session:',
              err instanceof Error ? err.message : String(err),
            );
          });
        }
      }
    } catch (err) {
      setPrStatus({
        msg: err instanceof Error ? err.message : String(err),
        type: 'error',
      });
    } finally {
      setPrBusy(false);
    }
  }, [
    client,
    workspaceCwd,
    gitCwd,
    gitSessionId,
    prTitle,
    prBody,
    prBase,
    prDraft,
    prBranches,
    prGenerating,
    prBusy,
    onOpenChange,
    t,
  ]);

  if (!open && !prStatus) return null;

  return (
    <>
      {open && (
        <div className={styles.prForm} data-testid="git-pr-create-form">
          {templateLoaded && (
            <div
              className={styles.prTemplateHint}
              data-testid="pr-template-loaded-hint"
            >
              <FileTextIcon size={13} aria-hidden="true" />
              <span>{t('gitPrCreate.templateLoaded')}</span>
            </div>
          )}
          <input
            className={styles.prInput}
            placeholder={
              prGenerating
                ? t('gitCommit.generating')
                : t('gitCommit.prTitlePlaceholder')
            }
            value={prTitle}
            disabled={prGenerating}
            onChange={(e) => setPrTitle(e.target.value)}
          />
          <div className={styles.prBodyWrap}>
            <div className={styles.prBodyToolbar}>
              <button
                type="button"
                className={`${styles.prBodyTab} ${!prPreview ? styles.prBodyTabActive : ''}`}
                onClick={() => setPrPreview(false)}
              >
                <PencilIcon size={12} />
                {t('gitCommit.prEdit')}
              </button>
              <button
                type="button"
                className={`${styles.prBodyTab} ${prPreview ? styles.prBodyTabActive : ''}`}
                onClick={() => setPrPreview(true)}
              >
                <EyeIcon size={12} />
                {t('gitCommit.prPreview')}
              </button>
            </div>
            {prPreview ? (
              <div className={styles.prBodyPreview}>
                {prBody ? (
                  <Markdown content={prBody} />
                ) : (
                  <span className={styles.prBodyEmpty}>
                    {t('gitCommit.prBodyPlaceholder')}
                  </span>
                )}
              </div>
            ) : (
              <textarea
                className={styles.prBody}
                placeholder={
                  prGenerating
                    ? t('gitCommit.generating')
                    : t('gitCommit.prBodyPlaceholder')
                }
                value={prBody}
                disabled={prGenerating}
                onChange={(e) => setPrBody(e.target.value)}
              />
            )}
          </div>
          <div className={styles.prFormRow}>
            <BranchSelect
              value={prBase}
              onChange={setPrBase}
              branches={prBranches}
              error={prBranchesError}
              onRetry={loadPrBranches}
            />
            <label className={styles.prDraftLabel} htmlFor={draftCheckboxId}>
              <input
                id={draftCheckboxId}
                type="checkbox"
                className={styles.prDraftCheckbox}
                checked={prDraft}
                disabled={prBusy || disabled}
                onChange={(e) => setPrDraft(e.target.checked)}
                data-testid="pr-create-draft-checkbox"
              />
              <span>{t('gitPrCreate.draftCheckbox')}</span>
            </label>
            <button
              type="button"
              className={`${styles.commitBtn} ${styles.commitBtnPrimary}`}
              disabled={!prTitle.trim() || prBusy || prGenerating || disabled}
              onClick={() => void doCreatePr()}
              data-testid="pr-create-submit"
            >
              {prBusy && <Loader2Icon size={14} className={styles.spin} />}
              {prDraft ? t('gitPrCreate.submitDraft') : t('gitCommit.prSubmit')}
            </button>
          </div>
        </div>
      )}
      {prStatus && (
        <div
          className={`${styles.commitStatus} ${styles.prStatusRow} ${
            prStatus.type === 'error'
              ? styles.commitStatusError
              : styles.commitStatusSuccess
          }`}
          data-testid="pr-create-status"
        >
          {prStatus.url ? (
            <a
              href={prStatus.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => openExternalLink(event, prStatus.url)}
            >
              {prStatus.msg}
            </a>
          ) : (
            <span>{prStatus.msg}</span>
          )}
          {prStatus.type === 'success' &&
            prStatus.url &&
            typeof prStatus.number === 'number' && (
              <AutofixPrActionButton
                prNumber={prStatus.number}
                prUrl={prStatus.url}
                prState={prStatus.isDraft ? 'draft' : 'open'}
                workspaceCwd={workspaceCwd}
                prominent
                onTriggered={onCloseDialog}
              />
            )}
        </div>
      )}
    </>
  );
}
