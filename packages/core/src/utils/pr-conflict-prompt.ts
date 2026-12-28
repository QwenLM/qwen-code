/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type PrConflictPromptLanguage =
  | 'en'
  | 'zh-CN'
  | 'zh-TW'
  | 'ru'
  | 'ar'
  | 'ja';

export interface PrConflictPromptInput {
  readonly number?: number;
  readonly numbers?: readonly number[];
  readonly url?: string;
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

const MAX_CONFLICT_FILES = 30;
const MAX_PR_NUMBERS = 8;

function sanitizeToken(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return '';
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
  const token = sanitizeToken(raw, 80);
  return /^[A-Za-z0-9._:=,+/-]+$/.test(token) ? token : undefined;
}

function normalizePrNumbers(
  number: number | undefined,
  numbers: readonly number[] | undefined,
): number[] {
  const raw = numbers ?? (number !== undefined ? [number] : []);
  const seen = new Set<number>();
  const result: number[] = [];
  for (const value of raw) {
    if (
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      !seen.has(value)
    ) {
      seen.add(value);
      result.push(value);
      if (result.length >= MAX_PR_NUMBERS) break;
    }
  }
  return result;
}

function normalizeConflictedFiles(
  files: readonly string[] | undefined,
  totalHint: number | undefined,
  truncatedHint: boolean | undefined,
): { files: string[]; extraCount: number; truncated: boolean } {
  if (!files?.length) {
    return { files: [], extraCount: 0, truncated: false };
  }
  const seen = new Set<string>();
  for (const raw of files) {
    const cleaned = sanitizeConflictedFileName(raw);
    if (cleaned) seen.add(cleaned);
  }
  const unique = [...seen];
  const shown = unique.slice(0, MAX_CONFLICT_FILES);
  const validTotal =
    typeof totalHint === 'number' &&
    Number.isSafeInteger(totalHint) &&
    totalHint >= unique.length
      ? totalHint
      : unique.length;
  const extraCount = Math.max(0, validTotal - shown.length);
  return {
    files: shown,
    extraCount,
    truncated: extraCount > 0 || truncatedHint === true,
  };
}

export interface ConflictPromptLocaleCopy {
  readonly defaultPrRef: string;
  readonly defaultBaseRefLabel: string;
  readonly title: (prRef: string) => string;
  readonly branchContext: (params: {
    headRef?: string;
    baseRef?: string;
    behindCount?: number;
  }) => string;
  readonly preflightFiles: (
    files: readonly string[],
    extraCount: number,
    truncated: boolean,
  ) => string;
  readonly shallowRecovery: (params: {
    fetchCommand: string;
    mergeBaseRef: string;
    partialCloneFilter?: string;
  }) => string;
  readonly verifyBaseRef: (baseBranch?: string) => string;
  readonly guardrails: (baseRefLabel: string) => readonly string[];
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

const LOCALES: Record<PrConflictPromptLanguage, ConflictPromptLocaleCopy> = {
  en: {
    defaultPrRef: 'the pull request',
    defaultBaseRefLabel: 'base branch',
    title: (prRef) => `Resolve merge conflicts for ${prRef}.`,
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
      return `Shallow clone detected without a common ancestor${filterNote}: deepen history safely with \`${fetchCommand}\` (repeat or increase depth as needed until \`git merge-base ${mergeBaseRef} HEAD\` succeeds) before merging. Never use \`git merge --allow-unrelated-histories\`. Substitute the actual remote and branch names for \`<remote>\`/\`<base-branch>\`/\`<head-remote>\`/\`<head-branch>\`/\`<base-ref>\` before running.`;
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
  'zh-CN': {
    defaultPrRef: '该 PR',
    defaultBaseRefLabel: '基线分支',
    title: (prRef) => `解决 ${prRef} 的合并冲突。`,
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
      return `检测到浅克隆缺少共同祖先${filterNote}：合并前请先执行 \`${fetchCommand}\`（按需加大深度直至 \`git merge-base ${mergeBaseRef} HEAD\` 接通共同祖先）。严禁使用 \`git merge --allow-unrelated-histories\`。执行前请将 \`<remote>\`/\`<base-branch>\`/\`<head-remote>\`/\`<head-branch>\`/\`<base-ref>\` 替换为实际的远端与分支名。`;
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
  'zh-TW': {
    defaultPrRef: '此 PR',
    defaultBaseRefLabel: '基準分支',
    title: (prRef) => `解決 ${prRef} 的合併衝突。`,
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
      return `偵測到淺層複製缺少共同祖先${filterNote}：合併前請先執行 \`${fetchCommand}\`（按需加深直到 \`git merge-base ${mergeBaseRef} HEAD\` 接通共同祖先）。嚴禁使用 \`git merge --allow-unrelated-histories\`。執行前請將 \`<remote>\`/\`<base-branch>\`/\`<head-remote>\`/\`<head-branch>\`/\`<base-ref>\` 取代為實際的遠端與分支名稱。`;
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
  ru: {
    defaultPrRef: 'pull request',
    defaultBaseRefLabel: 'базовую ветку',
    title: (prRef) => `Разреши конфликты слияния для ${prRef}.`,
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
      return `Обнаружен shallow clone без общего предка${filterNote}: перед слиянием углуби историю командой \`${fetchCommand}\` (при необходимости повтори, пока \`git merge-base ${mergeBaseRef} HEAD\` не сработает). Никогда не используй \`git merge --allow-unrelated-histories\`. Перед запуском замени \`<remote>\`/\`<base-branch>\`/\`<head-remote>\`/\`<head-branch>\`/\`<base-ref>\` на реальные имена remote и веток.`;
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
  ar: {
    defaultPrRef: 'طلب السحب',
    defaultBaseRefLabel: 'الفرع الأساسي',
    title: (prRef) => `عالج تعارضات الدمج لـ ${prRef}.`,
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
      return `تم اكتشاف نسخ سطحي بلا سلف مشترك${filterNote}: وسّع السجل بأمان عبر \`${fetchCommand}\` (كرر أو زد العمق حتى ينجح \`git merge-base ${mergeBaseRef} HEAD\`) قبل الدمج. يُمنع استخدام \`git merge --allow-unrelated-histories\`. استبدل العناصر النائبة \`<remote>\`/\`<base-branch>\`/\`<head-remote>\`/\`<head-branch>\`/\`<base-ref>\` بأسماء الـ remote والفروع الفعلية قبل التشغيل.`;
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
  ja: {
    defaultPrRef: 'プルリクエスト',
    defaultBaseRefLabel: 'ベースブランチ',
    title: (prRef) => `${prRef} のマージコンフリクトを解決してください。`,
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
      return `共通の祖先がない浅いクローンを検出${filterNote}: マージ前に \`${fetchCommand}\` で安全に履歴を深くしてください（\`git merge-base ${mergeBaseRef} HEAD\` が成功するまで必要に応じて深度を増やす）。\`git merge --allow-unrelated-histories\` は絶対に使用しないでください。 実行前に \`<remote>\`/\`<base-branch>\`/\`<head-remote>\`/\`<head-branch>\`/\`<base-ref>\` を実際のリモート名とブランチ名に置き換えてください。`;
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
};

export function getPrConflictPromptLocaleCopy(
  language: PrConflictPromptLanguage,
): ConflictPromptLocaleCopy {
  return LOCALES[language] ?? LOCALES.en;
}

function formatPrRef(
  numbers: readonly number[],
  url: string,
  defaultRef: string,
): string {
  const numText = numbers.map((n) => `PR #${n}`).join(', ');
  if (numText && url) return `${numText} (${url})`;
  if (numText) return numText;
  if (url) return url;
  return defaultRef;
}

/**
 * Builds a structured, Node-free PR merge-conflict resolution prompt with
 * branch context, preflighted conflict file list, shallow-clone recovery
 * guidance, and execution guardrails across all 6 supported locales.
 */
export function buildPrConflictResolutionPrompt(
  input: PrConflictPromptInput,
  language: PrConflictPromptLanguage = 'en',
): string {
  const copy = LOCALES[language] ?? LOCALES.en;
  const numbers = normalizePrNumbers(input.number, input.numbers);
  const url = sanitizeToken(input.url, 2048);
  const headRef = sanitizeToken(input.headRefName, 120) || undefined;
  const baseRef = sanitizeToken(input.baseRefName, 120) || undefined;
  const baseRemoteName = sanitizeToken(input.baseRemoteName, 80) || undefined;
  const behindCount =
    typeof input.behindCount === 'number' &&
    Number.isSafeInteger(input.behindCount) &&
    input.behindCount > 0
      ? input.behindCount
      : undefined;
  const partialCloneFilter = sanitizePartialCloneFilter(
    input.partialCloneFilter,
  );
  const { files, extraCount, truncated } = normalizeConflictedFiles(
    input.conflictedFiles,
    input.conflictedFilesTotal,
    input.conflictedFilesTruncated,
  );

  const prRef = formatPrRef(numbers, url, copy.defaultPrRef);
  const resolvedBaseRef = baseRef
    ? input.baseRefResolved === true || baseRef.startsWith('refs/remotes/')
      ? baseRef
      : undefined
    : undefined;
  const resolvedBaseToken = resolvedBaseRef
    ? shellSafeRefToken(resolvedBaseRef)
    : undefined;
  const displayHeadRef = safeDisplayRefLabel(headRef, '<head-ref>');
  const rawDisplayBaseRef = safeDisplayRefLabel(baseRef, '<base-ref>');
  const displayBaseRef = rawDisplayBaseRef?.startsWith('refs/remotes/')
    ? rawDisplayBaseRef.slice('refs/remotes/'.length)
    : rawDisplayBaseRef;
  const baseRefLabel = resolvedBaseToken
    ? baseRef?.startsWith('refs/remotes/')
      ? (displayBaseRef ?? resolvedBaseToken)
      : resolvedBaseToken
    : (displayBaseRef ?? copy.defaultBaseRefLabel);
  const baseRefToken = resolvedBaseToken ?? '<base-ref>';

  const lines: string[] = [copy.title(prRef)];

  const branchLine = copy.branchContext({
    headRef: displayHeadRef,
    baseRef: displayBaseRef,
    behindCount,
  });
  if (branchLine) lines.push(branchLine);

  if (files.length > 0) {
    lines.push(copy.preflightFiles(files, extraCount, truncated));
  }

  if (input.shallowUnrelatedHistories === true) {
    const { fetchCommand, mergeBaseRef } = buildShallowFetchCommand(
      baseRefToken,
      displayHeadRef,
      Boolean(partialCloneFilter),
      baseRemoteName,
    );
    lines.push(
      copy.shallowRecovery({
        fetchCommand,
        mergeBaseRef,
        partialCloneFilter,
      }),
    );
  }

  if (!resolvedBaseToken) {
    lines.push(copy.verifyBaseRef(displayBaseRef));
  }

  lines.push(...copy.guardrails(baseRefLabel));
  return lines.join('\n');
}
