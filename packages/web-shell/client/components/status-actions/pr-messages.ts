/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type { PrAttentionState } from '../../utils/prAttention';
import {
  actionableVerification,
  type PrSuggestionKind,
  type PrSuggestionReason,
  type PrWatchIntervention,
} from '../../utils/pr-suggestions';

export interface PrConflictPromptDetails {
  readonly headRefName?: string;
  readonly baseRefName?: string;
  readonly baseRemoteName?: string;
  readonly baseRefResolved?: boolean;
  readonly behindCount?: number;
  readonly conflictedFiles?: readonly string[];
  readonly conflictedFilesTotal?: number;
  readonly conflictedFilesTruncated?: boolean;
  readonly shallowUnrelatedHistories?: boolean;
  readonly partialCloneFilter?: string;
}

export interface PrConflictMessages {
  defaultBaseRef: string;
  branchContext: (params: {
    headRef?: string;
    baseRef?: string;
    behindCount?: number;
  }) => string;
  preflightFiles: (
    files: readonly string[],
    extraCount: number,
    truncated: boolean,
  ) => string;
  shallowRecovery: (params: {
    fetchCommand: string;
    mergeBaseRef: string;
    partialCloneFilter?: string;
  }) => string;
  verifyBaseRef: (baseBranch?: string) => string;
  guardrails: (baseRefLabel: string) => readonly string[];
}

export interface PrMessages {
  labels: Record<PrSuggestionKind, string>;
  shortLabels: Record<PrSuggestionKind, string>;
  check: string;
  push: string;
  read: string;
  all: string;
  deep: string;
  verify: string;
  behind: string;
  handoff: string;
  conflict: PrConflictMessages;
  clues: {
    prefix: string;
    failingChecks: string;
    unresolvedThreads: string;
    verificationFailed: string;
    verificationFindings: string;
    conflict: string;
    behind: string;
    watchNeedsHuman: string;
    watchAbandoned: string;
  };
  reasons: {
    watchNeedsHuman: (count: number) => string;
    watchAbandoned: string;
    conflict: string;
    ciSingle: string;
    ciMany: (count: number) => string;
    verifyFailed: string;
    verifyFindings: string;
    changes: string;
    changesWithThreads: (threads: number) => string;
    changesPendingCi: string;
    reviewSingle: string;
    reviewMany: (threads: number) => string;
    comment: string;
    behind: string;
  };
  bar: {
    watch: string;
    viewWatch: string;
    resumeWatch: string;
    resumeUnavailable: string;
    startingWatch: string;
    moreOptions: string;
    dismiss: string;
    inspectPr: string;
    openPrPanel: string;
    refresh: string;
    refreshing: string;
    refreshFailed: string;
    staleHint: string;
    watchFailed: string;
    fillBlocked: string;
    updatingBranch: string;
    updateBranchSucceeded: string;
    updateBranchFailed: string;
    updateBranchWithAgent: string;
    updateBranchConfirmTitle: (prNumber: number) => string;
    updateBranchConfirmDesc: string;
    updateBranchConfirmAction: string;
    cancel: string;
    rerunCi: string;
    rerunningCi: string;
    rerunCiQueued: (count: number) => string;
    rerunCiMoreNotQueued: (count: number) => string;
    rerunCiFailedCount: (count: number) => string;
    rerunCiNoRuns: string;
    rerunCiFailed: string;
    previewAndEdit: string;
    unsentRepair: (prNumber: number) => string;
    templateVariablesHint: string;
    fillInputOnce: string;
    saveTemplateAndFill: string;
    savingTemplate: string;
    saveTemplateFailed: string;
    templateTooLong: string;
    saveTemplateModeWarning: string;
    saveTemplateModeConfirm: string;
  };
}

function shellSafeRefToken(token: string): string | undefined {
  const trimmed = token.trim();
  if (
    !trimmed ||
    trimmed.startsWith('<') ||
    trimmed.startsWith('-') ||
    !/^[A-Za-z0-9._/-]+$/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function safeDisplayRefLabel(
  token: string | undefined,
  placeholder: string,
): string | undefined {
  if (!token) return undefined;
  return !token.startsWith('-') && /^[A-Za-z0-9._/ -]+$/.test(token)
    ? token
    : placeholder;
}

function isValidRefToken(token: string): boolean {
  if (
    !token ||
    token.startsWith('-') ||
    token.startsWith('/') ||
    token.endsWith('/') ||
    token.endsWith('.') ||
    token.includes('//') ||
    token.includes('..') ||
    !/^[A-Za-z0-9._/-]+$/.test(token)
  ) {
    return false;
  }
  return token
    .split('/')
    .every(
      (component) =>
        component.length > 0 &&
        !component.startsWith('.') &&
        !component.endsWith('.lock'),
    );
}

function isValidRemoteName(remote: string): boolean {
  return (
    /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(remote) &&
    !remote.includes('..') &&
    !remote.endsWith('.lock')
  );
}

function isValidBranchName(branch: string): boolean {
  return !branch.startsWith('-') && isValidRefToken(branch);
}

function parseRemoteBranch(
  baseRefToken: string,
  baseRemoteName?: string,
): { remote: string; branch: string } | undefined {
  const token = shellSafeRefToken(baseRefToken);
  if (!token || !isValidRefToken(token)) return undefined;
  let rest = token;
  let resolvedRemoteRef = false;
  if (rest.startsWith('refs/remotes/')) {
    rest = rest.slice('refs/remotes/'.length);
    resolvedRemoteRef = true;
  } else if (rest.startsWith('refs/')) {
    return undefined;
  }
  const hintToken = baseRemoteName
    ? shellSafeRefToken(baseRemoteName)
    : undefined;
  const remoteHint =
    hintToken && isValidRemoteName(hintToken) ? hintToken : undefined;
  if (remoteHint && rest.startsWith(`${remoteHint}/`)) {
    const branch = rest.slice(remoteHint.length + 1);
    return isValidBranchName(branch)
      ? { remote: remoteHint, branch }
      : undefined;
  }
  if (!resolvedRemoteRef) return undefined;
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  const remote = rest.slice(0, slash);
  const branch = rest.slice(slash + 1);
  if (!isValidRemoteName(remote) || !isValidBranchName(branch)) {
    return undefined;
  }
  return { remote, branch };
}

function buildShallowFetchCommand(
  baseRefToken: string,
  headRefName: string | undefined,
  hasPartialCloneFilter: boolean,
  baseRemoteName?: string,
): { fetchCommand: string; mergeBaseRef: string } {
  const rawMergeRef = shellSafeRefToken(baseRefToken);
  const mergeBaseRef =
    rawMergeRef && isValidRefToken(rawMergeRef) ? rawMergeRef : '<base-ref>';
  const parsed = parseRemoteBranch(baseRefToken, baseRemoteName);
  const rawHeadToken = headRefName ? shellSafeRefToken(headRefName) : undefined;
  const headToken =
    rawHeadToken && isValidBranchName(rawHeadToken) ? rawHeadToken : undefined;
  const flags = hasPartialCloneFilter
    ? '--no-filter --deepen=1000'
    : '--deepen=1000';
  const headArg = headToken ?? '<head-branch>';
  if (parsed) {
    return {
      fetchCommand: `git fetch ${flags} ${parsed.remote} ${parsed.branch} && git fetch ${flags} <head-remote> ${headArg}`,
      mergeBaseRef,
    };
  }
  return {
    fetchCommand: `git fetch ${flags} <remote> <base-branch> && git fetch ${flags} <head-remote> ${headArg}`,
    mergeBaseRef,
  };
}

export const prMessages: Record<WebShellLanguage, PrMessages> = {
  en: {
    labels: {
      conflict: 'Resolve conflicts & push',
      ci: 'Fix CI & push',
      verify: 'Fix verification & push',
      review: 'Fix review issues & push',
      changes: 'Apply requests & push',
      behind: 'Update branch & push',
      comment: 'Analyze new comments',
      handoff: 'Take over from Watch & push',
      all: 'Fix all & push',
      analyze: 'Summarize issues',
      deep: 'Fix, deep-check & push',
    },
    shortLabels: {
      conflict: 'Fix conflicts',
      ci: 'Fix CI',
      verify: 'Fix verify',
      review: 'Fix review',
      changes: 'Apply requests',
      behind: 'Update branch',
      comment: 'Analyze comments',
      handoff: 'Take over',
      all: 'Fix all',
      analyze: 'Summarize',
      deep: 'Fix & verify',
    },
    check: 'Check the current state and head branch of',
    push: 'Commit and push necessary changes to that branch only after verification passes. Do not merge the PR or post comments.',
    read: 'Read only: make no local or remote changes.',
    all: 'Address conflicts, failing CI or verification on the current head, unresolved reviews, requested changes and actionable comments.',
    deep: 'Repeat open-ended and adversarial audits until findings are fixed. Verify in a real local environment.',
    verify:
      'Address the verification failures or findings reported for the current head.',
    behind:
      'Update the PR head branch with its base branch and resolve any conflicts.',
    handoff:
      'Inspect why the PR watch needs human intervention or stopped fixing, resolve the remaining blockers on the current head, and complete the fix.',
    conflict: {
      defaultBaseRef: 'base branch',
      branchContext: ({ headRef, baseRef, behindCount }) => {
        const parts: string[] = [];
        if (headRef) parts.push(`head: ${headRef}`);
        if (baseRef) parts.push(`base: ${baseRef}`);
        if (behindCount !== undefined) {
          parts.push(
            behindCount === 1
              ? 'behind base by 1 commit'
              : `behind base by ${behindCount} commits`,
          );
        }
        return parts.length ? `Branch context: ${parts.join(', ')}.` : '';
      },
      preflightFiles: (files, extraCount, truncated) => {
        const suffix =
          extraCount > 0
            ? ` (+${extraCount} more)`
            : truncated
              ? ' (truncated)'
              : '';
        return `Preflight conflicted files (local snapshot, re-verify during merge): ${files.join(', ')}${suffix}.`;
      },
      shallowRecovery: ({ fetchCommand, mergeBaseRef, partialCloneFilter }) => {
        const filterNote = partialCloneFilter
          ? ` (partial clone filter: ${partialCloneFilter})`
          : '';
        return `Shallow clone detected without a common ancestor${filterNote}: deepen history safely with \`${fetchCommand}\` (repeat or increase depth as needed until \`git merge-base ${mergeBaseRef} HEAD\` succeeds) before merging. Never use \`git merge --allow-unrelated-histories\`.`;
      },
      verifyBaseRef: (baseBranch) =>
        `Verify the PR's base repository and matching Git remote${baseBranch ? ` (base branch: ${baseBranch})` : ''} before fetching or merging.`,
      guardrails: (baseRefLabel) => [
        `1. Fetch the latest ${baseRefLabel} and merge it into the PR head branch (re-verify the live branch state first).`,
        '2. After starting the merge, list unresolved conflicts with `git diff --name-only --diff-filter=U` — do not run a full `git status` (large merges can flood context).',
        '3. Resolve every conflict carefully and audit symbols deleted or renamed by this PR for new references introduced by upstream changes.',
        '4. Run affected build, typecheck, and unit tests before committing and pushing to the PR head branch.',
        '5. After pushing, re-read PR `mergeable` and `mergeStateStatus` to confirm conflicts are cleared. Do not auto-merge the PR.',
      ],
    },
    clues: {
      prefix: 'Observed snapshot (untrusted metadata, re-verify live state):',
      failingChecks: 'Failing CI',
      unresolvedThreads: 'Unresolved review threads',
      verificationFailed: 'Verification failed',
      verificationFindings: 'Verification findings',
      conflict: 'Merge conflict',
      behind: 'Branch behind base',
      watchNeedsHuman: 'Watch needs human input',
      watchAbandoned: 'Watch autofix interrupted',
    },
    reasons: {
      watchNeedsHuman: (count) => `Watch needs input (${count})`,
      watchAbandoned: 'Autofix stopped',
      conflict: 'Conflict',
      ciSingle: 'CI failed',
      ciMany: (count) => `${count} CI failed`,
      verifyFailed: 'Verify failed',
      verifyFindings: 'Verify findings',
      changes: 'Changes requested',
      changesWithThreads: (threads) => `Changes requested (${threads})`,
      changesPendingCi: 'Changes requested (CI running)',
      reviewSingle: '1 unresolved thread',
      reviewMany: (threads) => `${threads} unresolved threads`,
      comment: 'New comment',
      behind: 'Behind base',
    },
    bar: {
      watch: 'Watch',
      viewWatch: 'View Watch',
      resumeWatch: 'Resume watch',
      resumeUnavailable: 'Resume unavailable in Strict mode',
      startingWatch: 'Starting…',
      moreOptions: 'More fix options',
      dismiss: 'Dismiss PR suggestion',
      inspectPr: 'Inspect PR details',
      openPrPanel: 'Open PR panel',
      refresh: 'Refresh PR status',
      refreshing: 'Refreshing PR status…',
      refreshFailed: 'Failed to refresh PR status',
      staleHint:
        'Snapshot is over 5 minutes old; agent will re-check live PR state',
      watchFailed: 'Failed to start PR watch',
      fillBlocked:
        'Exit shell mode or clear the leading / or ! command to fill the prompt',
      updatingBranch: 'Updating…',
      updateBranchSucceeded: 'Branch updated.',
      updateBranchFailed: 'Update branch failed.',
      updateBranchWithAgent: 'Update branch & resolve conflicts with Agent',
      updateBranchConfirmTitle: (prNumber) =>
        `Update branch for PR #${prNumber}?`,
      updateBranchConfirmDesc:
        'Merging the base branch on GitHub triggers a new CI run and may dismiss existing approvals depending on repository rules.',
      updateBranchConfirmAction: 'Update branch',
      cancel: 'Cancel',
      rerunCi: 'Rerun failed CI',
      rerunningCi: 'Rerunning CI…',
      rerunCiQueued: (count) =>
        count === 1
          ? 'Requested rerun for 1 failed CI run.'
          : `Requested rerun for ${count} failed CI runs.`,
      rerunCiMoreNotQueued: (count) =>
        count === 1
          ? '1 more failed run was not queued.'
          : `${count} more failed runs were not queued.`,
      rerunCiFailedCount: (count) =>
        count === 1
          ? 'Failed to rerun 1 CI run.'
          : `Failed to rerun ${count} CI runs.`,
      rerunCiNoRuns: 'No rerunnable failed CI runs found.',
      rerunCiFailed: 'Failed to rerun failed CI.',
      previewAndEdit: 'Preview / edit prompt',
      unsentRepair: (n) => `PR #${n} changed. Review your unsent prompt.`,
      templateVariablesHint:
        'Variables: %repo% %pr% %url% %event% %sender% %role% %%',
      fillInputOnce: 'Fill input once',
      saveTemplateAndFill: 'Save as default & fill',
      savingTemplate: 'Saving…',
      saveTemplateFailed:
        'Could not save the default template. Your draft is still here.',
      templateTooLong: 'Template exceeds the 2000-character limit.',
      saveTemplateModeWarning:
        'Saving a template switches PR watch delivery to template-mapped mode. Events without a matching template will no longer be delivered to role-bound sessions.',
      saveTemplateModeConfirm: 'Save and switch',
    },
  },
  'zh-CN': {
    labels: {
      conflict: '解决冲突并推送',
      ci: '修复 CI 并推送',
      verify: '修复验证问题并推送',
      review: '处理未解决的评审并推送',
      changes: '处理修改请求并推送',
      behind: '同步主干分支并推送',
      comment: '分析新评论',
      handoff: '接管 Watch 并处理',
      all: '全部处理并推送',
      analyze: '汇总问题',
      deep: '全部处理、深度验证并推送',
    },
    shortLabels: {
      conflict: '解决冲突',
      ci: '修 CI',
      verify: '修验证',
      review: '处理评审',
      changes: '处理修改请求',
      behind: '同步主干',
      comment: '分析评论',
      handoff: '接管处理',
      all: '全部处理',
      analyze: '只读汇总',
      deep: '修复并验证',
    },
    check: '核实以下 PR 的当前状态和源分支：',
    push: '验证通过后再提交必要的更改并推送到该源分支。不要合并 PR 或发表评论。',
    read: '仅限只读，不做任何本地或远程更改。',
    all: '处理冲突、当前 head 的 CI 或验证报错、未解决的评审意见、修改请求和需要处理的评论。',
    deep: '进行多轮无方向审计和对抗审计，修复发现的问题直至收敛，再在本地真实环境中验证。',
    verify: '处理当前 head 报告的验证失败或验证发现项。',
    behind: '将 PR 源分支同步至最新基线分支，并解决可能出现的冲突。',
    handoff:
      '核查 PR Watch 需人工介入或自动修复中止的原因，处理当前 head 的阻塞项并完成修复。',
    conflict: {
      defaultBaseRef: '基线分支',
      branchContext: ({ headRef, baseRef, behindCount }) => {
        const parts: string[] = [];
        if (headRef) parts.push(`源分支：${headRef}`);
        if (baseRef) parts.push(`基线分支：${baseRef}`);
        if (behindCount !== undefined) {
          parts.push(`落后基线 ${behindCount} 个提交`);
        }
        return parts.length ? `分支上下文：${parts.join('，')}。` : '';
      },
      preflightFiles: (files, extraCount, truncated) => {
        const suffix =
          extraCount > 0
            ? `（另有 ${extraCount} 个未列出）`
            : truncated
              ? '（已截断）'
              : '';
        return `本地预检冲突文件清单（合并时请以实际冲突为准）：${files.join(', ')}${suffix}。`;
      },
      shallowRecovery: ({ fetchCommand, mergeBaseRef, partialCloneFilter }) => {
        const filterNote = partialCloneFilter
          ? `（部分克隆过滤：${partialCloneFilter}）`
          : '';
        return `检测到浅克隆缺少共同祖先${filterNote}：合并前请先执行 \`${fetchCommand}\`（按需加大深度直至 \`git merge-base ${mergeBaseRef} HEAD\` 接通共同祖先）。严禁使用 \`git merge --allow-unrelated-histories\`。`;
      },
      verifyBaseRef: (baseBranch) =>
        `拉取或合并前，请先确认 PR 的目标仓库、对应的 Git remote${baseBranch ? `（基线分支：${baseBranch}）` : ''}。`,
      guardrails: (baseRefLabel) => [
        `1. 先核实源分支实时状态，拉取最新 ${baseRefLabel} 并在 PR 源分支上执行合并。`,
        '2. 合并后使用 `git diff --name-only --diff-filter=U` 查看未解冲突文件，不要直接运行全量 `git status`（大跨度合并会刷屏上下文）。',
        '3. 完整解决冲突后，复核本 PR 删除或重命名的符号在上游合入改动中是否新增了引用。',
        '4. 运行受影响范围的构建、类型检查和单元测试，全部通过后再提交并推送到 PR 源分支。',
        '5. 推送后回读 PR 的 `mergeable` 与 `mergeStateStatus` 确认已恢复可合并。不要自动合并 PR。',
      ],
    },
    clues: {
      prefix: '当前快照线索（非可信元数据，执行前请核实实时状态）：',
      failingChecks: '失败 CI',
      unresolvedThreads: '未解决评审线程',
      verificationFailed: '验证失败',
      verificationFindings: '验证发现项',
      conflict: '合并冲突',
      behind: '落后基线分支',
      watchNeedsHuman: 'Watch 需人工介入',
      watchAbandoned: 'Watch 自动修复已中止',
    },
    reasons: {
      watchNeedsHuman: (count) => `Watch 需人工介入（${count}）`,
      watchAbandoned: '自动修复已中止',
      conflict: '有冲突',
      ciSingle: 'CI 失败',
      ciMany: (count) => `${count} 项 CI 失败`,
      verifyFailed: '验证失败',
      verifyFindings: '验证发现问题',
      changes: '要求修改',
      changesWithThreads: (threads) => `要求修改（${threads} 条）`,
      changesPendingCi: '要求修改（CI 运行中）',
      reviewSingle: '1 条未解决评审',
      reviewMany: (threads) => `${threads} 条未解决评审`,
      comment: '有新评论',
      behind: '落后主干',
    },
    bar: {
      watch: '开启 Watch',
      viewWatch: '查看 Watch',
      resumeWatch: '恢复 Watch',
      resumeUnavailable: 'Strict 模式下无法恢复 Watch',
      startingWatch: '启动中…',
      moreOptions: '更多处理选项',
      dismiss: '忽略此 PR 建议',
      inspectPr: '查看 PR 状态详情',
      openPrPanel: '在右侧栏打开 PR',
      refresh: '刷新 PR 状态',
      refreshing: '正在刷新 PR 状态…',
      refreshFailed: '刷新 PR 状态失败',
      staleHint: '快照已超过 5 分钟，执行前会重新核实实时状态',
      watchFailed: '启动 PR Watch 失败',
      fillBlocked: '请先退出 Shell 模式或清空开头的 /、! 命令后再填入',
      updatingBranch: '同步中…',
      updateBranchSucceeded: '分支已更新。',
      updateBranchFailed: '更新分支失败。',
      updateBranchWithAgent: '用 Agent 同步主干并解决冲突',
      updateBranchConfirmTitle: (prNumber) => `确认更新 PR #${prNumber} 分支？`,
      updateBranchConfirmDesc:
        '在 GitHub 上合并目标分支会触发新一轮 CI，并可能因仓库规则使现有批准失效。',
      updateBranchConfirmAction: '确认更新',
      cancel: '取消',
      rerunCi: '重跑失败 CI',
      rerunningCi: '重跑中…',
      rerunCiQueued: (count) => `已触发重跑 ${count} 个失败的 CI 运行。`,
      rerunCiMoreNotQueued: (count) => `另有 ${count} 个失败运行未触发重跑。`,
      rerunCiFailedCount: (count) => `有 ${count} 个 CI 运行重跑失败。`,
      rerunCiNoRuns: '未找到可重跑的失败 CI 运行。',
      rerunCiFailed: '重跑失败 CI 出错。',
      previewAndEdit: '预览 / 编辑提示词',
      unsentRepair: (n) => `PR #${n} 已变化，请检查尚未发送的提示词`,
      templateVariablesHint:
        '可用变量：%repo% %pr% %url% %event% %sender% %role% %%',
      fillInputOnce: '仅本次填入输入框',
      saveTemplateAndFill: '存为默认模板并填入',
      savingTemplate: '正在保存…',
      saveTemplateFailed: '保存默认模板失败，当前草稿已保留。',
      templateTooLong: '模板超过 2000 字符上限。',
      saveTemplateModeWarning:
        '保存模板会将 PR 看守投递切换为模板映射模式；没有匹配模板的事件将不再投递给已绑定角色。',
      saveTemplateModeConfirm: '保存并切换',
    },
  },
  'zh-TW': {
    labels: {
      conflict: '解決衝突並推送',
      ci: '修復 CI 並推送',
      verify: '修復驗證問題並推送',
      review: '處理未解決的審查並推送',
      changes: '處理修改要求並推送',
      behind: '同步主幹分支並推送',
      comment: '分析新留言',
      handoff: '接管 Watch 並處理',
      all: '全部處理並推送',
      analyze: '彙整問題',
      deep: '全部處理、深入驗證並推送',
    },
    shortLabels: {
      conflict: '解決衝突',
      ci: '修復 CI',
      verify: '修復驗證',
      review: '處理審查',
      changes: '處理修改要求',
      behind: '同步主幹',
      comment: '分析留言',
      handoff: '接管處理',
      all: '全部處理',
      analyze: '唯讀彙整',
      deep: '修復並驗證',
    },
    check: '確認以下 PR 的目前狀態和來源分支：',
    push: '驗證通過後再提交必要的變更並推送至該來源分支。不要合併 PR 或發表留言。',
    read: '僅限唯讀，不做任何本機或遠端變更。',
    all: '處理衝突、目前 head 的 CI 或驗證失敗、未解決的審查意見、修改要求和需要處理的留言。',
    deep: '進行多輪不預設方向的稽核與對抗性稽核，修復問題直到收斂，再於本機真實環境中驗證。',
    verify: '處理目前 head 回報的驗證失敗或驗證發現項目。',
    behind: '將 PR 來源分支同步至最新基準分支，並解決可能出現的衝突。',
    handoff:
      '確認 PR Watch 需人工介入或自動修復中止的原因，處理目前 head 的阻塞項目並完成修復。',
    conflict: {
      defaultBaseRef: '基準分支',
      branchContext: ({ headRef, baseRef, behindCount }) => {
        const parts: string[] = [];
        if (headRef) parts.push(`來源分支：${headRef}`);
        if (baseRef) parts.push(`基準分支：${baseRef}`);
        if (behindCount !== undefined) {
          parts.push(`落後基準 ${behindCount} 個提交`);
        }
        return parts.length ? `分支上下文：${parts.join('，')}。` : '';
      },
      preflightFiles: (files, extraCount, truncated) => {
        const suffix =
          extraCount > 0
            ? `（另有 ${extraCount} 個未列出）`
            : truncated
              ? '（已截斷）'
              : '';
        return `本機預檢衝突檔案清單（合併時請以實際衝突為準）：${files.join(', ')}${suffix}。`;
      },
      shallowRecovery: ({ fetchCommand, mergeBaseRef, partialCloneFilter }) => {
        const filterNote = partialCloneFilter
          ? `（部分複製篩選：${partialCloneFilter}）`
          : '';
        return `偵測到淺層複製缺少共同祖先${filterNote}：合併前請先執行 \`${fetchCommand}\`（按需加深直到 \`git merge-base ${mergeBaseRef} HEAD\` 接通共同祖先）。嚴禁使用 \`git merge --allow-unrelated-histories\`。`;
      },
      verifyBaseRef: (baseBranch) =>
        `抓取或合併前，請先確認 PR 的目標倉庫、對應的 Git remote${baseBranch ? `（基準分支：${baseBranch}）` : ''}。`,
      guardrails: (baseRefLabel) => [
        `1. 先確認來源分支即時狀態，抓取最新 ${baseRefLabel} 並在 PR 來源分支上執行合併。`,
        '2. 合併後使用 `git diff --name-only --diff-filter=U` 檢視未解衝突檔案，不要直接執行全量 `git status`（大跨度合併會洗版上下文）。',
        '3. 完整解決衝突後，覆核本 PR 刪除或重新命名的符號在上游合入變更中是否新增了參考。',
        '4. 執行受影響範圍的建置、型別檢查與單元測試，通過後再提交並推送至 PR 來源分支。',
        '5. 推送後回讀 PR 的 `mergeable` 與 `mergeStateStatus` 確認衝突已清除。不要自動合併 PR。',
      ],
    },
    clues: {
      prefix: '目前快照線索（非可信中繼資料，執行前請重新確認即時狀態）：',
      failingChecks: '失敗 CI',
      unresolvedThreads: '未解決審查串',
      verificationFailed: '驗證失敗',
      verificationFindings: '驗證發現項目',
      conflict: '合併衝突',
      behind: '落後基準分支',
      watchNeedsHuman: 'Watch 需人工介入',
      watchAbandoned: 'Watch 自動修復已中止',
    },
    reasons: {
      watchNeedsHuman: (count) => `Watch 需人工介入（${count}）`,
      watchAbandoned: '自動修復已中止',
      conflict: '有衝突',
      ciSingle: 'CI 失敗',
      ciMany: (count) => `${count} 項 CI 失敗`,
      verifyFailed: '驗證失敗',
      verifyFindings: '驗證發現問題',
      changes: '要求修改',
      changesWithThreads: (threads) => `要求修改（${threads} 筆）`,
      changesPendingCi: '要求修改（CI 執行中）',
      reviewSingle: '1 筆未解決審查',
      reviewMany: (threads) => `${threads} 筆未解決審查`,
      comment: '有新留言',
      behind: '落後主幹',
    },
    bar: {
      watch: '開啟 Watch',
      viewWatch: '檢視 Watch',
      resumeWatch: '恢復 Watch',
      resumeUnavailable: 'Strict 模式下無法恢復 Watch',
      startingWatch: '啟動中…',
      moreOptions: '更多處理選項',
      dismiss: '忽略此 PR 建議',
      inspectPr: '查看 PR 狀態詳情',
      openPrPanel: '在右側欄開啟 PR',
      refresh: '重新整理 PR 狀態',
      refreshing: '正在重新整理 PR 狀態…',
      refreshFailed: '重新整理 PR 狀態失敗',
      staleHint: '快照已超過 5 分鐘，執行前會重新確認即時狀態',
      watchFailed: '啟動 PR Watch 失敗',
      fillBlocked: '請先退出 Shell 模式或清空開頭的 /、! 指令後再填入',
      updatingBranch: '同步中…',
      updateBranchSucceeded: '分支已更新。',
      updateBranchFailed: '更新分支失敗。',
      updateBranchWithAgent: '用 Agent 同步主幹並解決衝突',
      updateBranchConfirmTitle: (prNumber) => `確認更新 PR #${prNumber} 分支？`,
      updateBranchConfirmDesc:
        '在 GitHub 上合併目標分支會觸發新一輪 CI，並可能依儲存庫規則使現有核准失效。',
      updateBranchConfirmAction: '確認更新',
      cancel: '取消',
      rerunCi: '重跑失敗 CI',
      rerunningCi: '重跑中…',
      rerunCiQueued: (count) => `已觸發重跑 ${count} 個失敗的 CI 執行。`,
      rerunCiMoreNotQueued: (count) => `另有 ${count} 個失敗執行未觸發重跑。`,
      rerunCiFailedCount: (count) => `有 ${count} 個 CI 執行重跑失敗。`,
      rerunCiNoRuns: '未找到可重跑的失敗 CI 執行。',
      rerunCiFailed: '重跑失敗 CI 發生錯誤。',
      previewAndEdit: '預覽 / 編輯提示詞',
      unsentRepair: (n) => `PR #${n} 已變更，請檢查尚未傳送的提示詞`,
      templateVariablesHint:
        '可用變數：%repo% %pr% %url% %event% %sender% %role% %%',
      fillInputOnce: '僅本次填入輸入框',
      saveTemplateAndFill: '存為預設範本並填入',
      savingTemplate: '正在儲存…',
      saveTemplateFailed: '儲存預設範本失敗，目前草稿已保留。',
      templateTooLong: '範本超過 2000 字元上限。',
      saveTemplateModeWarning:
        '儲存範本會將 PR 看守投遞切換為範本對應模式；沒有符合範本的事件將不再投遞給已綁定角色。',
      saveTemplateModeConfirm: '儲存並切換',
    },
  },
  ru: {
    labels: {
      conflict: 'Решить конфликты и запушить',
      ci: 'Исправить CI и запушить',
      verify: 'Исправить проверку и запушить',
      review: 'Учесть ревью и запушить',
      changes: 'Внести правки и запушить',
      behind: 'Обновить ветку и запушить',
      comment: 'Разобрать новые комментарии',
      handoff: 'Перехватить у наблюдения и запушить',
      all: 'Исправить всё и запушить',
      analyze: 'Сводка проблем',
      deep: 'Исправить, тщательно проверить и запушить',
    },
    shortLabels: {
      conflict: 'Конфликты',
      ci: 'Исправить CI',
      verify: 'Исправить проверку',
      review: 'Ревью',
      changes: 'Внести правки',
      behind: 'Обновить ветку',
      comment: 'Комментарии',
      handoff: 'Перехватить',
      all: 'Исправить всё',
      analyze: 'Сводка',
      deep: 'Исправить и проверить',
    },
    check: 'Проверь текущее состояние и исходную ветку PR',
    push: 'Только после успешной проверки закоммить необходимые изменения и отправь их в исходную ветку. Не вливай PR и не публикуй комментарии.',
    read: 'Только чтение: ничего не меняй локально или удалённо.',
    all: 'Устрани конфликты, сбои CI и проверки на текущем HEAD, открытые замечания ревью, запросы на изменения и комментарии, требующие действий.',
    deep: 'Повторяй открытый и состязательный аудит до устранения замечаний. Проверь в реальной локальной среде.',
    verify:
      'Устрани ошибки и замечания проверки, зафиксированные для текущего HEAD.',
    behind:
      'Обнови исходную ветку PR из базовой ветки и разреши возможные конфликты.',
    handoff:
      'Проверь, почему наблюдение PR требует вмешательства или прервало исправление, устрани оставшиеся блокеры на текущем HEAD и заверши исправление.',
    conflict: {
      defaultBaseRef: 'базовую ветку',
      branchContext: ({ headRef, baseRef, behindCount }) => {
        const parts: string[] = [];
        if (headRef) parts.push(`ветка PR: ${headRef}`);
        if (baseRef) parts.push(`базовая ветка: ${baseRef}`);
        if (behindCount !== undefined) {
          parts.push(`отстаёт от базы на ${behindCount} коммитов`);
        }
        return parts.length ? `Контекст веток: ${parts.join(', ')}.` : '';
      },
      preflightFiles: (files, extraCount, truncated) => {
        const suffix =
          extraCount > 0
            ? ` (+ещё ${extraCount})`
            : truncated
              ? ' (обрезано)'
              : '';
        return `Предварительный список конфликтных файлов (перепроверь при слиянии): ${files.join(', ')}${suffix}.`;
      },
      shallowRecovery: ({ fetchCommand, mergeBaseRef, partialCloneFilter }) => {
        const filterNote = partialCloneFilter
          ? ` (фильтр partial clone: ${partialCloneFilter})`
          : '';
        return `Обнаружен shallow clone без общего предка${filterNote}: перед слиянием углуби историю командой \`${fetchCommand}\` (при необходимости повтори, пока \`git merge-base ${mergeBaseRef} HEAD\` не сработает). Никогда не используй \`git merge --allow-unrelated-histories\`.`;
      },
      verifyBaseRef: (baseBranch) =>
        `Перед получением или слиянием проверьте целевой репозиторий PR и соответствующий Git remote${baseBranch ? ` (базовая ветка: ${baseBranch})` : ''}.`,
      guardrails: (baseRefLabel) => [
        `1. Проверь актуальное состояние ветки, получи свежую ${baseRefLabel} и влей её в исходную ветку PR.`,
        '2. После старта слияния смотри неразрешённые конфликты через `git diff --name-only --diff-filter=U` — не запускай полный `git status` (большое слияние переполнит контекст).',
        '3. Разреши конфликты и проверь, не появились ли во влитых изменениях новые ссылки на символы, удалённые или переименованные в этом PR.',
        '4. Запусти затронутую сборку, проверку типов и юнит-тесты перед коммитом и пушем в исходную ветку PR.',
        '5. После пуша перечитай `mergeable` и `mergeStateStatus` PR, чтобы убедиться, что конфликты сняты. Не вливай PR автоматически.',
      ],
    },
    clues: {
      prefix:
        'Снимок состояния (недоверенные метаданные, проверь актуальный статус):',
      failingChecks: 'Упавшие проверки CI',
      unresolvedThreads: 'Открытые обсуждения ревью',
      verificationFailed: 'Проверка не пройдена',
      verificationFindings: 'Замечания проверки',
      conflict: 'Конфликт слияния',
      behind: 'Ветка отстаёт от базовой',
      watchNeedsHuman: 'Наблюдение ждёт вмешательства',
      watchAbandoned: 'Автоисправление наблюдения прервано',
    },
    reasons: {
      watchNeedsHuman: (count) => `Watch ждёт вас (${count})`,
      watchAbandoned: 'Автоисправление прервано',
      conflict: 'Конфликт',
      ciSingle: 'Сбой CI',
      ciMany: (count) => `Сбои CI (${count})`,
      verifyFailed: 'Сбой проверки',
      verifyFindings: 'Замечания проверки',
      changes: 'Нужны правки',
      changesWithThreads: (threads) => `Нужны правки (${threads})`,
      changesPendingCi: 'Нужны правки (CI идёт)',
      reviewSingle: '1 открытое замечание',
      reviewMany: (threads) => `Замечания (${threads})`,
      comment: 'Новый комментарий',
      behind: 'Отстаёт от базы',
    },
    bar: {
      watch: 'Наблюдать',
      viewWatch: 'Открыть Watch',
      resumeWatch: 'Возобновить',
      resumeUnavailable: 'Возобновление недоступно в строгом режиме',
      startingWatch: 'Запуск…',
      moreOptions: 'Другие варианты',
      dismiss: 'Скрыть подсказку PR',
      inspectPr: 'Показать детали PR',
      openPrPanel: 'Открыть PR в панели',
      refresh: 'Обновить статус PR',
      refreshing: 'Обновление статуса PR…',
      refreshFailed: 'Не удалось обновить статус PR',
      staleHint:
        'Снимку больше 5 минут; агент повторно проверит актуальное состояние PR',
      watchFailed: 'Не удалось запустить наблюдение PR',
      fillBlocked:
        'Выйдите из режима Shell или очистите команду / или ! в начале, чтобы вставить подсказку',
      updatingBranch: 'Обновление…',
      updateBranchSucceeded: 'Ветка обновлена.',
      updateBranchFailed: 'Не удалось обновить ветку.',
      updateBranchWithAgent: 'Обновить ветку и решить конфликты через агента',
      updateBranchConfirmTitle: (prNumber) => `Обновить ветку PR №${prNumber}?`,
      updateBranchConfirmDesc:
        'Слияние базовой ветки на GitHub запустит новые проверки CI и может сбросить текущие одобрения в зависимости от правил репозитория.',
      updateBranchConfirmAction: 'Обновить ветку',
      cancel: 'Отмена',
      rerunCi: 'Перезапустить CI',
      rerunningCi: 'Перезапуск CI…',
      rerunCiQueued: (count) => `Запрошен перезапуск CI (${count}).`,
      rerunCiMoreNotQueued: (count) =>
        `Ещё ${count} неудачных запусков не поставлены в очередь.`,
      rerunCiFailedCount: (count) =>
        `Не удалось перезапустить запусков: ${count}.`,
      rerunCiNoRuns: 'Не найдено упавших запусков CI для перезапуска.',
      rerunCiFailed: 'Не удалось перезапустить CI.',
      previewAndEdit: 'Просмотр / правка промпта',
      unsentRepair: (n) =>
        `PR #${n} изменился. Проверьте неотправленный запрос.`,
      templateVariablesHint:
        'Переменные: %repo% %pr% %url% %event% %sender% %role% %%',
      fillInputOnce: 'Подставить только сейчас',
      saveTemplateAndFill: 'Сохранить по умолчанию и подставить',
      savingTemplate: 'Сохранение…',
      saveTemplateFailed:
        'Не удалось сохранить шаблон по умолчанию. Черновик сохранён.',
      templateTooLong: 'Шаблон превышает ограничение в 2000 символов.',
      saveTemplateModeWarning:
        'Сохранение шаблона переключает доставку PR-наблюдения на режим шаблонов. События без подходящего шаблона больше не будут доставляться сессиям с привязанными ролями.',
      saveTemplateModeConfirm: 'Сохранить и переключить',
    },
  },
  ar: {
    labels: {
      conflict: 'حل التعارضات والدفع',
      ci: 'إصلاح CI والدفع',
      verify: 'إصلاح التحقق والدفع',
      review: 'معالجة الملاحظات والدفع',
      changes: 'تطبيق التعديلات والدفع',
      behind: 'تحديث الفرع والدفع',
      comment: 'تحليل التعليقات الجديدة',
      handoff: 'تولّي المعالجة من المراقبة والدفع',
      all: 'إصلاح الكل والدفع',
      analyze: 'ملخص المشاكل',
      deep: 'إصلاح الكل والتحقق المعمّق والدفع',
    },
    shortLabels: {
      conflict: 'حل التعارضات',
      ci: 'إصلاح CI',
      verify: 'إصلاح التحقق',
      review: 'الملاحظات',
      changes: 'تطبيق التعديلات',
      behind: 'تحديث الفرع',
      comment: 'تحليل التعليقات',
      handoff: 'تولّي المعالجة',
      all: 'إصلاح الكل',
      analyze: 'ملخص',
      deep: 'إصلاح وتحقق',
    },
    check: 'تحقق من الحالة الحالية والفرع المصدر لطلب السحب',
    push: 'بعد نجاح التحقق فقط، ثبّت التغييرات اللازمة وادفعها إلى الفرع المصدر. لا تدمج طلب السحب ولا تنشر تعليقات.',
    read: 'للقراءة فقط، لا تُجرِ أي تغييرات محلية أو عن بُعد.',
    all: 'عالج التعارضات وإخفاقات CI والتحقق على HEAD الحالي وملاحظات المراجعة العالقة وطلبات التعديل والتعليقات التي تتطلب إجراءً.',
    deep: 'أجرِ مراجعات مفتوحة وتنافسية حتى تُحل المشاكل. تحقّق في بيئة محلية حقيقية.',
    verify: 'عالج إخفاقات التحقق أو الملاحظات المسجّلة على HEAD الحالي.',
    behind: 'حدّث الفرع المصدر لطلب السحب من الفرع الأساسي وعالج أي تعارضات.',
    handoff:
      'تحقّق من سبب حاجة مراقبة طلب السحب إلى تدخل بشري أو توقّف الإصلاح التلقائي، وعالج العوائق المتبقية على HEAD الحالي وأكمل الإصلاح.',
    conflict: {
      defaultBaseRef: 'الفرع الأساسي',
      branchContext: ({ headRef, baseRef, behindCount }) => {
        const parts: string[] = [];
        if (headRef) parts.push(`الفرع المصدر: ${headRef}`);
        if (baseRef) parts.push(`الفرع الأساسي: ${baseRef}`);
        if (behindCount !== undefined) {
          parts.push(`متأخر عن الأساس بـ ${behindCount} إيداع`);
        }
        return parts.length ? `سياق الفروع: ${parts.join('، ')}.` : '';
      },
      preflightFiles: (files, extraCount, truncated) => {
        const suffix =
          extraCount > 0
            ? ` (+${extraCount} إضافية)`
            : truncated
              ? ' (مقتطعة)'
              : '';
        return `الملفات المتعارضة من الفحص المسبق (أعد التحقق أثناء الدمج): ${files.join(', ')}${suffix}.`;
      },
      shallowRecovery: ({ fetchCommand, mergeBaseRef, partialCloneFilter }) => {
        const filterNote = partialCloneFilter
          ? ` (مرشّح النسخ الجزئي: ${partialCloneFilter})`
          : '';
        return `تم اكتشاف نسخ سطحي بلا سلف مشترك${filterNote}: وسّع السجل بأمان عبر \`${fetchCommand}\` (كرر أو زد العمق حتى ينجح \`git merge-base ${mergeBaseRef} HEAD\`) قبل الدمج. يُمنع استخدام \`git merge --allow-unrelated-histories\`.`;
      },
      verifyBaseRef: (baseBranch) =>
        `قبل الجلب أو الدمج، تحقق من مستودع الهدف لطلب السحب و Git remote المطابق${baseBranch ? ` (الفرع الأساسي: ${baseBranch})` : ''}.`,
      guardrails: (baseRefLabel) => [
        `1. تحقق من حالة الفرع المباشرة، واجلب أحدث ${baseRefLabel} وادمجه في الفرع المصدر لطلب السحب.`,
        '2. بعد بدء الدمج، اعرض الملفات المتعارضة عبر `git diff --name-only --diff-filter=U` ولا تشغّل `git status` الكامل (الدمج الكبير يُغرق السياق).',
        '3. حلّ كل التعارضات وراجع الرموز المحذوفة أو المعاد تسميتها في هذا الطلب للتأكد من عدم وجود مراجع جديدة لها في التغييرات القادمة من الفرع الأساسي.',
        '4. شغّل البناء وفحص الأنواع واختبارات الوحدة المتأثرة قبل التثبيت والدفع إلى الفرع المصدر.',
        '5. بعد الدفع، أعد قراءة `mergeable` و `mergeStateStatus` للتأكد من زوال التعارضات. لا تدمج طلب السحب تلقائياً.',
      ],
    },
    clues: {
      prefix:
        'لقطة الحالة المرصودة (بيانات غير موثوقة، أعد التحقق من الحالة المباشرة):',
      failingChecks: 'فحوصات CI الفاشلة',
      unresolvedThreads: 'سلاسل المراجعة العالقة',
      verificationFailed: 'فشل التحقق',
      verificationFindings: 'ملاحظات التحقق',
      conflict: 'تعارض دمج',
      behind: 'الفرع متأخر عن الأساس',
      watchNeedsHuman: 'المراقبة تحتاج تدخلاً بشرياً',
      watchAbandoned: 'توقّف الإصلاح التلقائي للمراقبة',
    },
    reasons: {
      watchNeedsHuman: (count) => `المراقبة تحتاج تدخلاً (${count})`,
      watchAbandoned: 'توقّف الإصلاح التلقائي',
      conflict: 'تعارض',
      ciSingle: 'فشل CI',
      ciMany: (count) => `فشل ${count} CI`,
      verifyFailed: 'فشل التحقق',
      verifyFindings: 'ملاحظات التحقق',
      changes: 'تعديلات مطلوبة',
      changesWithThreads: (threads) => `تعديلات مطلوبة (${threads})`,
      changesPendingCi: 'تعديلات مطلوبة (CI قيد التشغيل)',
      reviewSingle: 'ملاحظة عالقة واحدة',
      reviewMany: (threads) => `${threads} ملاحظات عالقة`,
      comment: 'تعليق جديد',
      behind: 'متأخر عن الأساس',
    },
    bar: {
      watch: 'مراقبة',
      viewWatch: 'عرض المراقبة',
      resumeWatch: 'استئناف المراقبة',
      resumeUnavailable: 'الاستئناف غير متاح في الوضع الصارم',
      startingWatch: 'جارٍ البدء…',
      moreOptions: 'خيارات إصلاح إضافية',
      dismiss: 'إخفاء اقتراح طلب السحب',
      inspectPr: 'عرض تفاصيل طلب السحب',
      openPrPanel: 'فتح طلب السحب في اللوحة',
      refresh: 'تحديث حالة طلب السحب',
      refreshing: 'جارٍ تحديث حالة طلب السحب…',
      refreshFailed: 'تعذّر تحديث حالة طلب السحب',
      staleHint:
        'اللقطة أقدم من 5 دقائق؛ سيعيد الوكيل التحقق من الحالة المباشرة',
      watchFailed: 'تعذّر بدء مراقبة طلب السحب',
      fillBlocked:
        'أخرج من وضع Shell أو امسح الأمر / أو ! في البداية لتعبئة الاقتراح',
      updatingBranch: 'جارٍ التحديث…',
      updateBranchSucceeded: 'تم تحديث الفرع.',
      updateBranchFailed: 'فشل تحديث الفرع.',
      updateBranchWithAgent: 'تحديث الفرع وحل التعارضات عبر الوكيل',
      updateBranchConfirmTitle: (prNumber) => `تحديث فرع PR رقم ${prNumber}؟`,
      updateBranchConfirmDesc:
        'سيؤدي دمج الفرع الأساسي على GitHub إلى تشغيل CI جديد وقد يُلغي الموافقات الحالية حسب قواعد المستودع.',
      updateBranchConfirmAction: 'تحديث الفرع',
      cancel: 'إلغاء',
      rerunCi: 'إعادة تشغيل الفحوصات الفاشلة',
      rerunningCi: 'جارٍ إعادة التشغيل…',
      rerunCiQueued: (count) => `تم طلب إعادة تشغيل ${count} فحوصات فاشلة.`,
      rerunCiMoreNotQueued: (count) =>
        `لم تتم إعادة تشغيل ${count} تشغيل فاشل إضافي.`,
      rerunCiFailedCount: (count) => `تعذّر إعادة تشغيل ${count} تشغيل.`,
      rerunCiNoRuns: 'لم يتم العثور على عمليات CI فاشلة قابلة لإعادة التشغيل.',
      rerunCiFailed: 'تعذّرت إعادة تشغيل الفحوصات الفاشلة.',
      previewAndEdit: 'معاينة وتعديل الموجه',
      unsentRepair: (n) => `تغيّر طلب السحب #${n}. راجع الموجه الذي لم يُرسل.`,
      templateVariablesHint:
        'المتغيرات: %repo% %pr% %url% %event% %sender% %role% %%',
      fillInputOnce: 'تعبئة الإدخال هذه المرة فقط',
      saveTemplateAndFill: 'حفظ كافتراضي وتعبئة',
      savingTemplate: 'جارٍ الحفظ…',
      saveTemplateFailed: 'تعذّر حفظ القالب الافتراضي. لا تزال مسودتك محفوظة.',
      templateTooLong: 'يتجاوز القالب حد 2000 حرف.',
      saveTemplateModeWarning:
        'سيؤدي حفظ القالب إلى تحويل تسليم مراقبة PR إلى وضع القوالب؛ لن تُسلَّم الأحداث التي لا تطابق قالباً إلى الجلسات المرتبطة بالأدوار.',
      saveTemplateModeConfirm: 'حفظ وتبديل',
    },
  },
  ja: {
    labels: {
      conflict: 'コンフリクトを解決してプッシュ',
      ci: 'CI を修正してプッシュ',
      verify: '検証を修正してプッシュ',
      review: 'レビュー指摘を修正してプッシュ',
      changes: 'リクエストを適用してプッシュ',
      behind: 'ブランチを更新してプッシュ',
      comment: '新しいコメントを分析',
      handoff: 'ウォッチを引き継いでプッシュ',
      all: 'すべて修正してプッシュ',
      analyze: '問題を要約',
      deep: '修正・詳細チェックしてプッシュ',
    },
    shortLabels: {
      conflict: 'コンフリクトを解消',
      ci: 'CI を修正',
      verify: '検証を修正',
      review: 'レビュー指摘を修正',
      changes: 'リクエストを適用',
      behind: 'ブランチを更新',
      comment: 'コメントを分析',
      handoff: '引き継いで対応',
      all: 'すべて修正',
      analyze: '要約',
      deep: '修正して検証',
    },
    check: '現在の状態とヘッドブランチを確認:',
    push: '検証に合格した場合のみ、必要な変更をそのブランチにコミットしてプッシュしてください。PR のマージやコメントの投稿は行わないでください。',
    read: '読み取り専用: ローカルおよびリモートの変更は行いません。',
    all: 'コンフリクト、現在のヘッドでの CI や検証の失敗、未解決のレビュー、変更要求、対応が必要なコメントに対処してください。',
    deep: '指摘事項が修正されるまで、自由形式の監査と敵対的監査を繰り返してください。実際のローカル環境で検証してください。',
    verify: '現在の HEAD で報告された検証の失敗や指摘事項に対応する',
    behind: 'PR のヘッドブランチをベースブランチで更新し、競合を解消します。',
    handoff:
      'PR ウォッチが人の対応を必要とする理由や修正が停止した理由を確認し、現在のヘッドの残りのブロッカーを解消して修正を完了してください。',
    conflict: {
      defaultBaseRef: 'ベースブランチ',
      branchContext: ({ headRef, baseRef, behindCount }) => {
        const parts: string[] = [];
        if (headRef) parts.push(`ヘッドブランチ: ${headRef}`);
        if (baseRef) parts.push(`ベースブランチ: ${baseRef}`);
        if (behindCount !== undefined) {
          parts.push(`ベースより ${behindCount} コミット遅れ`);
        }
        return parts.length ? `ブランチ情報: ${parts.join('、')}。` : '';
      },
      preflightFiles: (files, extraCount, truncated) => {
        const suffix =
          extraCount > 0
            ? `（他 ${extraCount} 件は省略）`
            : truncated
              ? '（切り詰め）'
              : '';
        return `ローカル事前チェックで検出された競合ファイル（マージ時は実際の競合を優先）: ${files.join(', ')}${suffix}。`;
      },
      shallowRecovery: ({ fetchCommand, mergeBaseRef, partialCloneFilter }) => {
        const filterNote = partialCloneFilter
          ? `（部分クローンフィルター: ${partialCloneFilter}）`
          : '';
        return `共通の祖先がない浅いクローンを検出${filterNote}: マージ前に \`${fetchCommand}\` で安全に履歴を深くしてください（\`git merge-base ${mergeBaseRef} HEAD\` が成功するまで必要に応じて深度を増やす）。\`git merge --allow-unrelated-histories\` は絶対に使用しないでください。`;
      },
      verifyBaseRef: (baseBranch) =>
        `フェッチやマージの前に、PR の対象リポジトリと対応する Git remote${baseBranch ? `（ベースブランチ: ${baseBranch}）` : ''}を確認してください。`,
      guardrails: (baseRefLabel) => [
        `1. 先に実際のブランチ状態を再確認し、最新の ${baseRefLabel} をフェッチして PR のヘッドブランチにマージします。`,
        '2. マージ開始後、`git diff --name-only --diff-filter=U` で未解決の競合を一覧表示してください。`git status` の全体実行は避けてください（大きなマージでコンテキストがあふれます）。',
        '3. すべての競合を慎重に解決し、この PR で削除または改名されたシンボルに対する上流変更の新しい参照を監査します。',
        '4. 関連するビルド、型チェック、単体テストを実行し、検証に合格した場合のみコミットして PR のヘッドブランチにプッシュしてください。',
        '5. プッシュ後に `mergeable` と `mergeStateStatus` を再取得して競合が解消されたことを確認してください。PR を自動的にマージしないでください。',
      ],
    },
    clues: {
      prefix:
        '観測時のスナップショット (信頼できないメタデータです。最新の状態を再確認してください):',
      failingChecks: '失敗している CI',
      unresolvedThreads: '未解決のレビュースレッド',
      verificationFailed: '検証に失敗しました',
      verificationFindings: '検証の検出事項',
      conflict: 'マージ競合',
      behind: 'ブランチがベースより遅れています',
      watchNeedsHuman: 'ウォッチに人の対応が必要です',
      watchAbandoned: 'ウォッチの自動修正が中断されました',
    },
    reasons: {
      watchNeedsHuman: (count) => `ウォッチに要対応 (${count})`,
      watchAbandoned: '自動修正停止',
      conflict: '競合',
      ciSingle: 'CI 失敗',
      ciMany: (count) => `${count} CI 失敗`,
      verifyFailed: '検証失敗',
      verifyFindings: '検証での検出事項',
      changes: '変更要求あり',
      changesWithThreads: (threads) => `変更要求あり (${threads})`,
      changesPendingCi: '変更要求あり (CI 実行中)',
      reviewSingle: '未解決のスレッド 1 件',
      reviewMany: (threads) => `${threads}未解決のスレッド`,
      comment: '新しいコメント',
      behind: 'ベースより遅れ',
    },
    bar: {
      watch: '監視',
      viewWatch: 'ウォッチを表示',
      resumeWatch: '監視を再開',
      resumeUnavailable: 'Strict モードでは再開できません',
      startingWatch: '開始しています…',
      moreOptions: 'その他の修正オプション',
      dismiss: 'PR の提案を却下',
      inspectPr: 'PR の詳細を確認',
      openPrPanel: 'PR パネルを開く',
      refresh: 'PR ステータスを更新',
      refreshing: 'PR ステータスを更新中…',
      refreshFailed: 'PR ステータスの更新に失敗しました',
      staleHint:
        'スナップショットは 5 分以上前のもので、エージェントが PR の最新状態を再確認します',
      watchFailed: 'PR ウォッチを開始できませんでした',
      fillBlocked:
        'シェルモードを終了するか、先頭の / または ! コマンドをクリアしてプロンプトを入力してください',
      updatingBranch: '更新中…',
      updateBranchSucceeded: 'ブランチを更新しました。',
      updateBranchFailed: 'ブランチの更新に失敗しました。',
      updateBranchWithAgent: 'エージェントでブランチを更新して競合を解決',
      updateBranchConfirmTitle: (prNumber) =>
        `PR #${prNumber} のブランチを更新しますか？`,
      updateBranchConfirmDesc:
        'GitHub でベースブランチをマージすると新しい CI が実行され、リポジトリのルールによっては既存の承認が無効になる場合があります。',
      updateBranchConfirmAction: 'ブランチを更新',
      cancel: 'キャンセル',
      rerunCi: '失敗した CI を再実行',
      rerunningCi: 'CI を再実行中…',
      rerunCiQueued: (count) =>
        count === 1
          ? '失敗した 1 件の CI 実行の再実行をリクエストしました。'
          : `失敗した ${count} 件の CI 実行の再実行をリクエストしました。`,
      rerunCiMoreNotQueued: (count) =>
        count === 1
          ? '追加の失敗した 1 件はキューに入りませんでした。'
          : `追加の失敗した ${count} 件はキューに入りませんでした。`,
      rerunCiFailedCount: (count) =>
        count === 1
          ? '1 件の CI 実行の再実行に失敗しました。'
          : `${count} 件の CI 実行の再実行に失敗しました。`,
      rerunCiNoRuns: '再実行できる失敗した CI 実行が見つかりません。',
      rerunCiFailed: '失敗した CI の再実行に失敗しました。',
      previewAndEdit: 'プロンプトをプレビュー / 編集',
      unsentRepair: (n) =>
        `PR #${n} が変更されました。未送信のプロンプトを確認してください。`,
      templateVariablesHint:
        '変数: %repo% %pr% %url% %event% %sender% %role% %%',
      fillInputOnce: '入力欄に今回だけ入力',
      saveTemplateAndFill: '既定として保存して入力',
      savingTemplate: '保存中…',
      saveTemplateFailed:
        '既定のテンプレートを保存できませんでした。下書きは保持されています。',
      templateTooLong: 'テンプレートは 2000 文字の上限を超えています。',
      saveTemplateModeWarning:
        'テンプレートを保存すると、PR ウォッチの配信がテンプレートマッピングモードに切り替わります。一致するテンプレートのないイベントは、ロールが紐付けられたセッションに配信されなくなります。',
      saveTemplateModeConfirm: '保存して切り替え',
    },
  },
};

const MAX_CONFLICT_PREFLIGHT_FILES = 30;

function sanitizeToken(raw: string, maxLen: number): string {
  return raw
    .replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeConflictedFileName(raw: string): string {
  return sanitizeToken(raw, 240).replace(/[`$;&|<>]/g, '_');
}

function sanitizePartialCloneFilter(
  raw: string | undefined,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const token = sanitizeToken(raw, 80);
  return /^[A-Za-z0-9._:=,+/-]+$/.test(token) ? token : undefined;
}

function formatConflictGuidance(
  text: PrMessages,
  details: PrConflictPromptDetails | undefined,
): string[] {
  const headRef = details?.headRefName
    ? sanitizeToken(details.headRefName, 120) || undefined
    : undefined;
  const baseRef = details?.baseRefName
    ? sanitizeToken(details.baseRefName, 120) || undefined
    : undefined;
  const baseRemoteName = details?.baseRemoteName
    ? sanitizeToken(details.baseRemoteName, 80) || undefined
    : undefined;
  const behindCount =
    typeof details?.behindCount === 'number' &&
    Number.isSafeInteger(details.behindCount) &&
    details.behindCount > 0
      ? details.behindCount
      : undefined;
  const partialCloneFilter = sanitizePartialCloneFilter(
    details?.partialCloneFilter,
  );

  const uniqueFiles: string[] = [];
  if (details?.conflictedFiles?.length) {
    const seen = new Set<string>();
    for (const raw of details.conflictedFiles) {
      const cleaned = sanitizeConflictedFileName(raw);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        uniqueFiles.push(cleaned);
      }
    }
  }
  const shownFiles = uniqueFiles.slice(0, MAX_CONFLICT_PREFLIGHT_FILES);
  const validTotal =
    typeof details?.conflictedFilesTotal === 'number' &&
    Number.isSafeInteger(details.conflictedFilesTotal) &&
    details.conflictedFilesTotal >= uniqueFiles.length
      ? details.conflictedFilesTotal
      : uniqueFiles.length;
  const extraCount = Math.max(0, validTotal - shownFiles.length);
  const truncated =
    extraCount > 0 || details?.conflictedFilesTruncated === true;

  const resolvedBaseRef = baseRef
    ? details?.baseRefResolved === true || baseRef.startsWith('refs/remotes/')
      ? baseRef
      : undefined
    : undefined;
  const resolvedBaseToken = resolvedBaseRef
    ? shellSafeRefToken(resolvedBaseRef)
    : undefined;
  const displayHeadRef = safeDisplayRefLabel(headRef, '<head-ref>');
  const displayBaseRef = safeDisplayRefLabel(baseRef, '<base-ref>');
  const baseRefLabel =
    resolvedBaseToken ?? displayBaseRef ?? text.conflict.defaultBaseRef;
  const baseRefToken = resolvedBaseToken ?? '<base-ref>';

  const lines: string[] = [];
  const branchLine = text.conflict.branchContext({
    headRef: displayHeadRef,
    baseRef: displayBaseRef,
    behindCount,
  });
  if (branchLine) lines.push(branchLine);
  if (shownFiles.length > 0) {
    lines.push(text.conflict.preflightFiles(shownFiles, extraCount, truncated));
  }
  if (details?.shallowUnrelatedHistories === true) {
    const { fetchCommand, mergeBaseRef } = buildShallowFetchCommand(
      baseRefToken,
      displayHeadRef,
      Boolean(partialCloneFilter),
      baseRemoteName,
    );
    lines.push(
      text.conflict.shallowRecovery({
        fetchCommand,
        mergeBaseRef,
        partialCloneFilter,
      }),
    );
  }
  if (!resolvedBaseToken) {
    lines.push(text.conflict.verifyBaseRef(displayBaseRef));
  }
  lines.push(...text.conflict.guardrails(baseRefLabel));
  return lines;
}

function sanitizeClueToken(raw: string): string {
  return raw
    .replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function formatSnapshotClues(
  text: PrMessages,
  kind: PrSuggestionKind,
  attention: PrAttentionState | undefined,
  watchIntervention?: PrWatchIntervention,
): string {
  if (!attention && !watchIntervention) return '';
  const parts: string[] = [];
  if (watchIntervention) {
    if (watchIntervention.kind === 'watchNeedsHuman') {
      const count = Math.trunc(watchIntervention.count);
      if (count > 0) {
        parts.push(`${text.clues.watchNeedsHuman}: ${count}`);
      }
    } else {
      parts.push(text.clues.watchAbandoned);
    }
  }
  if (attention) {
    if (
      attention.hasConflict &&
      (kind === 'conflict' ||
        kind === 'handoff' ||
        kind === 'all' ||
        kind === 'deep' ||
        kind === 'analyze')
    ) {
      parts.push(text.clues.conflict);
    }
    if (
      attention.hasFailingCi &&
      (kind === 'ci' ||
        kind === 'handoff' ||
        kind === 'all' ||
        kind === 'deep' ||
        kind === 'analyze')
    ) {
      const names = attention.failingChecks
        .map(sanitizeClueToken)
        .filter(Boolean);
      const total = Math.max(attention.failingChecksCount, names.length);
      if (names.length > 0) {
        const shownNames = names.slice(0, 3);
        const extra =
          total > shownNames.length ? ` (+${total - shownNames.length})` : '';
        parts.push(
          `${text.clues.failingChecks}: ${shownNames.join(', ')}${extra}`,
        );
      } else if (total > 0) {
        parts.push(`${text.clues.failingChecks}: ${total}`);
      }
    }
    const verifyStatus = actionableVerification(attention);
    if (
      verifyStatus &&
      (kind === 'verify' ||
        kind === 'handoff' ||
        kind === 'all' ||
        kind === 'deep' ||
        kind === 'analyze')
    ) {
      const label =
        verifyStatus === 'failed'
          ? text.clues.verificationFailed
          : text.clues.verificationFindings;
      const reason = attention.verification?.reason
        ? sanitizeClueToken(attention.verification.reason)
        : '';
      parts.push(reason ? `${label} (${reason})` : label);
    }
    if (
      !attention.commentsStale &&
      attention.unresolvedReviewThreadsCount > 0 &&
      (kind === 'review' ||
        kind === 'changes' ||
        kind === 'handoff' ||
        kind === 'all' ||
        kind === 'deep' ||
        kind === 'analyze')
    ) {
      parts.push(
        `${text.clues.unresolvedThreads}: ${attention.unresolvedReviewThreadsCount}`,
      );
    }
    if ((kind === 'behind' || kind === 'handoff') && attention.isBehind) {
      parts.push(text.clues.behind);
    }
  }
  if (!parts.length) return '';
  return `${text.clues.prefix} ${parts.join('; ')}`;
}

export function formatPrReasonSummary(
  text: PrMessages,
  reasons: readonly PrSuggestionReason[],
): string {
  const parts = reasons.map((reason) => {
    switch (reason.kind) {
      case 'watchNeedsHuman':
        return text.reasons.watchNeedsHuman(
          Number.isFinite(reason.count)
            ? Math.max(1, Math.trunc(reason.count))
            : 1,
        );
      case 'watchAbandoned':
        return text.reasons.watchAbandoned;
      case 'conflict':
        return text.reasons.conflict;
      case 'ci':
        return reason.count > 1
          ? text.reasons.ciMany(reason.count)
          : text.reasons.ciSingle;
      case 'verify':
        return reason.status === 'failed'
          ? text.reasons.verifyFailed
          : text.reasons.verifyFindings;
      case 'changes':
        if (reason.pendingCi) return text.reasons.changesPendingCi;
        return reason.threads > 0
          ? text.reasons.changesWithThreads(reason.threads)
          : text.reasons.changes;
      case 'review':
        return reason.threads > 1
          ? text.reasons.reviewMany(reason.threads)
          : text.reasons.reviewSingle;
      case 'comment':
        return text.reasons.comment;
      case 'behind':
        return text.reasons.behind;
    }
  });
  if (parts.length <= 2) return parts.join(' · ');
  return `${parts[0]} · ${parts[1]} · +${parts.length - 2}`;
}

export function prActionTemplateStarter(
  text: PrMessages,
  kind: PrSuggestionKind,
): string {
  const readOnly = kind === 'comment' || kind === 'analyze';
  return [
    text.labels[kind],
    `${text.check} %url%`,
    kind === 'handoff' ? text.handoff : '',
    kind === 'all' || kind === 'deep' ? text.all : '',
    kind === 'verify' ? text.verify : '',
    kind === 'behind' ? text.behind : '',
    kind === 'deep' ? text.deep : '',
    readOnly ? text.read : text.push,
  ]
    .filter(Boolean)
    .join('\n');
}

export function prPrompt(
  text: PrMessages,
  kind: PrSuggestionKind,
  url: string,
  attention?: PrAttentionState,
  watchIntervention?: PrWatchIntervention,
  conflictDetails?: PrConflictPromptDetails,
) {
  const readOnly = kind === 'comment' || kind === 'analyze';
  const includeConflictGuidance =
    kind === 'conflict' ||
    ((kind === 'handoff' || kind === 'all' || kind === 'deep') &&
      attention?.hasConflict === true);
  return [
    text.labels[kind],
    `${text.check} ${url}`,
    formatSnapshotClues(text, kind, attention, watchIntervention),
    kind === 'handoff' ? text.handoff : '',
    kind === 'all' || kind === 'deep' ? text.all : '',
    kind === 'verify' ? text.verify : '',
    kind === 'behind' ? text.behind : '',
    ...(includeConflictGuidance
      ? formatConflictGuidance(text, conflictDetails)
      : []),
    kind === 'deep' ? text.deep : '',
    readOnly ? text.read : text.push,
  ]
    .filter(Boolean)
    .join('\n');
}
