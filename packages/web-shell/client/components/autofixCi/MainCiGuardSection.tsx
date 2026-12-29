/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type {
  DaemonAutofixCiConfig,
  DaemonAutofixCiConfigPatch,
  DaemonAutofixCiFixStrategy,
  DaemonAutofixCiHealth,
  DaemonAutofixCiMode,
  DaemonAutofixCiStatus,
} from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceActions } from '../../daemon/workspace/types';
import { Button } from '../ui/button';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';

export interface MainCiGuardSectionProps {
  enabledCapability: boolean;
  workspaceId?: string;
  actions: Pick<
    DaemonWorkspaceActions,
    'getAutofixCiStatus' | 'probeAutofixCi' | 'updateAutofixCiConfig'
  >;
  locale?: string;
  onError?: (error: unknown, fallback: string) => void;
}

interface Copy {
  title: string;
  enable: string;
  disable: string;
  checkNow: string;
  checking: string;
  settings: string;
  unavailable: string;
  unavailableNotRepo: string;
  unavailableNotRepoRoot: string;
  unavailableNoRemote: string;
  modeLabel: string;
  strategyLabel: string;
  intervalLabel: string;
  draftPr: string;
  health: Record<DaemonAutofixCiHealth, string>;
  modes: Record<DaemonAutofixCiMode, string>;
  strategies: Record<DaemonAutofixCiFixStrategy, string>;
  loadFailed: string;
  probeFailed: string;
  saveFailed: string;
  retry: string;
}

const EN_COPY: Copy = {
  title: 'Branch CI Guard',
  enable: 'Off',
  disable: 'On',
  checkNow: 'Check now',
  checking: 'Checking…',
  settings: 'Settings',
  unavailable: 'No GitHub repository detected in this workspace',
  unavailableNotRepo: 'This workspace is not a GitHub repository',
  unavailableNotRepoRoot:
    'Open the repository or worktree root to use the CI guard',
  unavailableNoRemote: 'No GitHub remote is configured for this repository',
  modeLabel: 'Mode',
  strategyLabel: 'Strategy',
  intervalLabel: 'Interval (min)',
  draftPr: 'Draft PR',
  health: {
    unknown: 'Unchecked',
    healthy: 'Healthy',
    failing: 'Failing',
    fixing: 'Fixing',
    waiting: 'Running',
  },
  modes: {
    triage_only: 'Triage only',
    draft_pr: 'Draft PR',
    draft_pr_and_watch: 'Draft PR + Watch',
  },
  strategies: {
    fix_or_revert: 'Fix or revert',
    fix_only: 'Fix only',
    revert_only: 'Revert only',
  },
  loadFailed: 'Could not load branch CI guard status',
  probeFailed: 'Branch CI check failed',
  saveFailed: 'Could not update branch CI guard settings',
  retry: 'Retry',
};

const ZH_COPY: Copy = {
  title: '主干 CI 守护',
  enable: '已关闭',
  disable: '已开启',
  checkNow: '立即检查',
  checking: '检查中…',
  settings: '配置',
  unavailable: '当前工作区未检测到 GitHub 仓库',
  unavailableNotRepo: '当前工作区不是 GitHub 仓库',
  unavailableNotRepoRoot: '请打开仓库或 worktree 根目录以使用 CI 守护',
  unavailableNoRemote: '此仓库未配置 GitHub remote',
  modeLabel: '模式',
  strategyLabel: '策略',
  intervalLabel: '间隔（分）',
  draftPr: '草稿 PR',
  health: {
    unknown: '未检查',
    healthy: '正常',
    failing: '异常',
    fixing: '修复中',
    waiting: '运行中',
  },
  modes: {
    triage_only: '仅诊断报告',
    draft_pr: '自动提 Draft PR',
    draft_pr_and_watch: '提 Draft PR 并跟进',
  },
  strategies: {
    fix_or_revert: '最小修复或回滚',
    fix_only: '仅前向修复',
    revert_only: '仅回滚止血',
  },
  loadFailed: '加载主干 CI 守护状态失败',
  probeFailed: '检查主干 CI 状态失败',
  saveFailed: '保存主干 CI 守护配置失败',
  retry: '重试',
};

const ZH_TW_COPY: Copy = {
  title: '主幹 CI 守護',
  enable: '已關閉',
  disable: '已開啟',
  checkNow: '立即檢查',
  checking: '檢查中…',
  settings: '設定',
  unavailable: '目前工作區未偵測到 GitHub 儲存庫',
  unavailableNotRepo: '目前工作區不是 GitHub 儲存庫',
  unavailableNotRepoRoot: '請開啟儲存庫或 worktree 根目錄以使用 CI 守護',
  unavailableNoRemote: '此儲存庫未設定 GitHub remote',
  modeLabel: '模式',
  strategyLabel: '策略',
  intervalLabel: '間隔（分）',
  draftPr: '草稿 PR',
  health: {
    unknown: '未檢查',
    healthy: '正常',
    failing: '異常',
    fixing: '修復中',
    waiting: '執行中',
  },
  modes: {
    triage_only: '僅診斷報告',
    draft_pr: '自動提草稿 PR',
    draft_pr_and_watch: '提草稿 PR 並跟進',
  },
  strategies: {
    fix_or_revert: '最小修復或回滾',
    fix_only: '僅前向修復',
    revert_only: '僅回滾止血',
  },
  loadFailed: '載入主幹 CI 守護狀態失敗',
  probeFailed: '檢查主幹 CI 狀態失敗',
  saveFailed: '儲存主幹 CI 守護設定失敗',
  retry: '重試',
};

const JA_COPY: Copy = {
  title: 'ブランチ CI ガード',
  enable: 'オフ',
  disable: 'オン',
  checkNow: '今すぐ確認',
  checking: '確認中…',
  settings: '設定',
  unavailable: 'このワークスペースに GitHub リポジトリが見つかりません',
  unavailableNotRepo: 'このワークスペースは GitHub リポジトリではありません',
  unavailableNotRepoRoot:
    'CI ガードを使うにはリポジトリまたは worktree のルートを開いてください',
  unavailableNoRemote: 'このリポジトリには GitHub remote が設定されていません',
  modeLabel: 'モード',
  strategyLabel: '戦略',
  intervalLabel: '間隔（分）',
  draftPr: 'ドラフト PR',
  health: {
    unknown: '未確認',
    healthy: '正常',
    failing: '異常',
    fixing: '修正中',
    waiting: '実行中',
  },
  modes: {
    triage_only: '診断のみ',
    draft_pr: 'ドラフト PR',
    draft_pr_and_watch: 'ドラフト PR + 監視',
  },
  strategies: {
    fix_or_revert: '修正またはロールバック',
    fix_only: '修正のみ',
    revert_only: 'ロールバックのみ',
  },
  loadFailed: 'ブランチ CI ガードの状態を読み込めませんでした',
  probeFailed: 'ブランチ CI の確認に失敗しました',
  saveFailed: 'ブランチ CI ガードの設定を更新できませんでした',
  retry: '再試行',
};

const RU_COPY: Copy = {
  title: 'Защита CI ветки',
  enable: 'Выкл.',
  disable: 'Вкл.',
  checkNow: 'Проверить',
  checking: 'Проверка…',
  settings: 'Настройки',
  unavailable: 'В этом рабочем пространстве нет репозитория GitHub',
  unavailableNotRepo:
    'Это рабочее пространство не является репозиторием GitHub',
  unavailableNotRepoRoot:
    'Откройте корень репозитория или worktree, чтобы использовать защиту CI',
  unavailableNoRemote: 'Для этого репозитория не настроен GitHub remote',
  modeLabel: 'Режим',
  strategyLabel: 'Стратегия',
  intervalLabel: 'Интервал (мин)',
  draftPr: 'Черновой PR',
  health: {
    unknown: 'Не проверено',
    healthy: 'В порядке',
    failing: 'Сбой',
    fixing: 'Исправление',
    waiting: 'Выполняется',
  },
  modes: {
    triage_only: 'Только диагностика',
    draft_pr: 'Черновой PR',
    draft_pr_and_watch: 'Черновой PR + наблюдение',
  },
  strategies: {
    fix_or_revert: 'Исправить или откатить',
    fix_only: 'Только исправление',
    revert_only: 'Только откат',
  },
  loadFailed: 'Не удалось загрузить состояние защиты CI ветки',
  probeFailed: 'Не удалось проверить CI ветки',
  saveFailed: 'Не удалось сохранить настройки защиты CI ветки',
  retry: 'Повторить',
};

const AR_COPY: Copy = {
  title: 'حماية CI للفرع',
  enable: 'متوقف',
  disable: 'مفعّل',
  checkNow: 'تحقق الآن',
  checking: 'جارٍ التحقق…',
  settings: 'الإعدادات',
  unavailable: 'لم يتم اكتشاف مستودع GitHub في مساحة العمل هذه',
  unavailableNotRepo: 'مساحة العمل هذه ليست مستودع GitHub',
  unavailableNotRepoRoot: 'افتح جذر المستودع أو worktree لاستخدام حماية CI',
  unavailableNoRemote: 'لم يتم تكوين GitHub remote لهذا المستودع',
  modeLabel: 'الوضع',
  strategyLabel: 'الاستراتيجية',
  intervalLabel: 'الفاصل (دقائق)',
  draftPr: 'PR مسودة',
  health: {
    unknown: 'غير مفحوص',
    healthy: 'سليم',
    failing: 'فاشل',
    fixing: 'قيد الإصلاح',
    waiting: 'قيد التشغيل',
  },
  modes: {
    triage_only: 'تشخيص فقط',
    draft_pr: 'PR مسودة',
    draft_pr_and_watch: 'PR مسودة + متابعة',
  },
  strategies: {
    fix_or_revert: 'إصلاح أو تراجع',
    fix_only: 'إصلاح فقط',
    revert_only: 'تراجع فقط',
  },
  loadFailed: 'تعذر تحميل حالة حماية CI للفرع',
  probeFailed: 'فشل فحص CI للفرع',
  saveFailed: 'تعذر تحديث إعدادات حماية CI للفرع',
  retry: 'إعادة المحاولة',
};

function copyForLocale(locale?: string): Copy {
  const normalized = locale?.toLowerCase().replace(/_/g, '-') ?? '';
  if (
    normalized === 'zh-tw' ||
    normalized.startsWith('zh-tw-') ||
    normalized === 'zh-hant' ||
    normalized.startsWith('zh-hant-') ||
    normalized === 'zh-hk' ||
    normalized.startsWith('zh-hk-') ||
    normalized === 'zh-mo' ||
    normalized.startsWith('zh-mo-')
  ) {
    return ZH_TW_COPY;
  }
  if (normalized === 'zh' || normalized.startsWith('zh-')) return ZH_COPY;
  if (normalized === 'ja' || normalized.startsWith('ja-')) return JA_COPY;
  if (normalized === 'ru' || normalized.startsWith('ru-')) return RU_COPY;
  if (normalized === 'ar' || normalized.startsWith('ar-')) return AR_COPY;
  return EN_COPY;
}

function safeExternalHref(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function healthBadgeClass(health: DaemonAutofixCiHealth): string {
  switch (health) {
    case 'healthy':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
    case 'failing':
      return 'bg-destructive/15 text-destructive';
    case 'fixing':
    case 'waiting':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
    default:
      return 'bg-muted text-muted-foreground';
  }
}

function mergeConfigPatch(
  config: DaemonAutofixCiConfig,
  patch: DaemonAutofixCiConfigPatch,
): DaemonAutofixCiConfig {
  const next: Record<string, unknown> = { ...config };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) next[key] = value;
  }
  return next as unknown as DaemonAutofixCiConfig;
}

/**
 * Compact workspace branch CI guard row mounted inside AutofixPrWatchesDialog
 * when the daemon advertises `autofix_ci_guard`. Renders nothing otherwise.
 */
export function MainCiGuardSection({
  enabledCapability,
  workspaceId,
  actions,
  locale,
  onError,
}: MainCiGuardSectionProps) {
  const openExternalLink = useExternalLinkOpener();
  const copy = copyForLocale(locale);
  const [statusState, setStatus] = useState<DaemonAutofixCiStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [optimisticConfig, setOptimisticConfig] =
    useState<DaemonAutofixCiConfig | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [intervalResetNonce, setIntervalResetNonce] = useState(0);
  const [reloadNonce, setReloadNonce] = useState(0);
  const reloadEpochRef = useRef(0);
  const contentVersionRef = useRef(0);
  const probeEpochRef = useRef(0);
  const saveEpochRef = useRef(0);
  const savingRef = useRef(false);
  const patchQueueRef = useRef<DaemonAutofixCiConfigPatch[]>([]);
  const optimisticConfigRef = useRef<DaemonAutofixCiConfig | null>(null);
  const statusWorkspaceRef = useRef<string | undefined>(workspaceId);
  const mountedRef = useRef(true);
  const status =
    statusState && statusWorkspaceRef.current === workspaceId
      ? statusState
      : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reloadEpochRef.current += 1;
      probeEpochRef.current += 1;
      saveEpochRef.current += 1;
    };
  }, []);

  const canQuery =
    enabledCapability && typeof actions.getAutofixCiStatus === 'function';

  useEffect(() => {
    reloadEpochRef.current += 1;
    probeEpochRef.current += 1;
    saveEpochRef.current += 1;
    const reloadEpoch = reloadEpochRef.current;
    const contentVersion = contentVersionRef.current;
    setProbing(false);
    setSaving(false);
    savingRef.current = false;
    patchQueueRef.current = [];
    optimisticConfigRef.current = null;
    setOptimisticConfig(null);
    if (!canQuery || !actions.getAutofixCiStatus) return;
    let cancelled = false;
    statusWorkspaceRef.current = undefined;
    setStatus(null);
    setLoadError(false);
    setLoading(true);
    const isCurrent = () =>
      !cancelled &&
      reloadEpoch === reloadEpochRef.current &&
      contentVersion === contentVersionRef.current;
    void actions
      .getAutofixCiStatus(workspaceId)
      .then((next) => {
        if (isCurrent()) {
          statusWorkspaceRef.current = workspaceId;
          setStatus(next);
        }
      })
      .catch((err) => {
        if (isCurrent()) {
          setLoadError(true);
          onError?.(err, copy.loadFailed);
        }
      })
      .finally(() => {
        if (!cancelled && reloadEpoch === reloadEpochRef.current) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canQuery, copy.loadFailed, onError, reloadNonce, workspaceId]);

  if (!canQuery) return null;

  const handlePatch = async (patch: DaemonAutofixCiConfigPatch) => {
    if (!actions.updateAutofixCiConfig) return;
    patchQueueRef.current.push(patch);
    const baseConfig = optimisticConfigRef.current ?? status?.config;
    if (baseConfig) {
      const merged = mergeConfigPatch(baseConfig, patch);
      optimisticConfigRef.current = merged;
      setOptimisticConfig(merged);
    }
    contentVersionRef.current += 1;
    if (savingRef.current) return;
    const reloadEpoch = reloadEpochRef.current;
    saveEpochRef.current += 1;
    const saveEpoch = saveEpochRef.current;
    savingRef.current = true;
    setSaving(true);
    let inFlight: DaemonAutofixCiConfigPatch | null = null;
    try {
      while (patchQueueRef.current.length > 0) {
        if (reloadEpoch !== reloadEpochRef.current) break;
        inFlight = patchQueueRef.current.shift()!;
        contentVersionRef.current += 1;
        const next = await actions.updateAutofixCiConfig(inFlight, workspaceId);
        if (reloadEpoch !== reloadEpochRef.current) break;
        contentVersionRef.current += 1;
        if (mountedRef.current) {
          statusWorkspaceRef.current = workspaceId;
          setStatus(next);
          if (
            inFlight.pollIntervalMinutes !== undefined &&
            next.config.pollIntervalMinutes !== inFlight.pollIntervalMinutes
          ) {
            setIntervalResetNonce((n) => n + 1);
          }
        }
        const remaining = patchQueueRef.current;
        const optimistic = remaining.length
          ? remaining.reduce<DaemonAutofixCiConfig>(
              (cfg, queued) => mergeConfigPatch(cfg, queued),
              next.config,
            )
          : null;
        optimisticConfigRef.current = optimistic;
        if (mountedRef.current) setOptimisticConfig(optimistic);
      }
    } catch (err) {
      if (reloadEpoch === reloadEpochRef.current) {
        patchQueueRef.current = [];
        contentVersionRef.current += 1;
        optimisticConfigRef.current = null;
        setOptimisticConfig(null);
        if (mountedRef.current) {
          if (inFlight?.pollIntervalMinutes !== undefined) {
            setIntervalResetNonce((n) => n + 1);
          }
          onError?.(err, copy.saveFailed);
        }
      }
    } finally {
      if (saveEpoch === saveEpochRef.current) {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  };

  const handleProbe = async () => {
    const currentConfig = optimisticConfigRef.current ?? status?.config;
    if (
      !actions.probeAutofixCi ||
      probing ||
      savingRef.current ||
      !currentConfig?.enabled
    ) {
      return;
    }
    contentVersionRef.current += 1;
    const reloadEpoch = reloadEpochRef.current;
    const contentVersion = contentVersionRef.current;
    probeEpochRef.current += 1;
    const probeEpoch = probeEpochRef.current;
    setProbing(true);
    const isCurrent = () =>
      mountedRef.current &&
      reloadEpoch === reloadEpochRef.current &&
      contentVersion === contentVersionRef.current;
    try {
      const res = await actions.probeAutofixCi(
        { applyRerun: false },
        workspaceId,
      );
      if (isCurrent()) {
        statusWorkspaceRef.current = workspaceId;
        setStatus(res.status);
      }
    } catch (err) {
      if (isCurrent()) onError?.(err, copy.probeFailed);
    } finally {
      if (mountedRef.current && probeEpoch === probeEpochRef.current) {
        setProbing(false);
      }
    }
  };

  const repoLabel =
    status?.available && status.owner && status.repo
      ? `${status.owner}/${status.repo}@${status.branch ?? 'main'}`
      : null;
  const effectiveConfig = status ? (optimisticConfig ?? status.config) : null;
  const unavailableCopy =
    status?.available === false
      ? status.reason === 'workspace-not-repo-root'
        ? copy.unavailableNotRepoRoot
        : status.reason === 'not-a-repository'
          ? copy.unavailableNotRepo
          : status.reason === 'unconfigured-remote'
            ? copy.unavailableNoRemote
            : copy.unavailable
      : copy.unavailable;

  return (
    <section
      aria-label={copy.title}
      data-testid="main-ci-guard-section"
      className="mb-3 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">{copy.title}</span>
        {repoLabel ? (
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {repoLabel}
          </span>
        ) : (
          !loading && (
            <>
              <span className="text-muted-foreground">
                {loadError ? copy.loadFailed : unavailableCopy}
              </span>
              {loadError && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-xs"
                  data-testid="main-ci-guard-retry"
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  {copy.retry}
                </Button>
              )}
            </>
          )
        )}
        {status?.available && (
          <span
            data-testid="main-ci-guard-health"
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${healthBadgeClass(status.health)}`}
          >
            {copy.health[status.health]}
          </span>
        )}
        {(() => {
          const openPr = status?.openFixPrs[0];
          const prHref = safeExternalHref(openPr?.url);
          if (!openPr || !prHref) return null;
          return (
            <a
              href={prHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => openExternalLink(event, prHref)}
              className="text-[11px] font-medium text-primary underline-offset-2 hover:underline"
            >
              {copy.draftPr} #{openPr.number}
            </a>
          );
        })()}
        {status?.available && effectiveConfig && (
          <div className="ms-auto flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={effectiveConfig.enabled ? 'default' : 'outline'}
              role="switch"
              aria-checked={effectiveConfig.enabled}
              aria-label={`${copy.title}: ${effectiveConfig.enabled ? copy.disable : copy.enable}`}
              data-testid="main-ci-guard-toggle"
              className="h-7 px-2 text-xs"
              onClick={() =>
                void handlePatch({ enabled: !effectiveConfig.enabled })
              }
            >
              {effectiveConfig.enabled ? copy.disable : copy.enable}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={probing || saving || !effectiveConfig.enabled}
              data-testid="main-ci-guard-probe"
              className="h-7 px-2 text-xs"
              onClick={() => void handleProbe()}
            >
              {probing ? copy.checking : copy.checkNow}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={expanded}
              data-testid="main-ci-guard-expand"
              className="h-7 px-2 text-xs"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {copy.settings}
            </Button>
          </div>
        )}
      </div>

      {expanded && status?.available && effectiveConfig && (
        <div
          data-testid="main-ci-guard-settings"
          className="mt-2 flex flex-wrap items-center gap-3 border-t border-border/60 pt-2"
        >
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <span>{copy.modeLabel}</span>
            <select
              aria-label={copy.modeLabel}
              value={effectiveConfig.mode}
              className="h-7 rounded border border-border bg-background px-1.5 text-xs text-foreground"
              onChange={(e) =>
                void handlePatch({
                  mode: e.target.value as DaemonAutofixCiMode,
                })
              }
            >
              {(['triage_only', 'draft_pr', 'draft_pr_and_watch'] as const).map(
                (m) => (
                  <option key={m} value={m}>
                    {copy.modes[m]}
                  </option>
                ),
              )}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <span>{copy.strategyLabel}</span>
            <select
              aria-label={copy.strategyLabel}
              value={effectiveConfig.fixStrategy}
              className="h-7 rounded border border-border bg-background px-1.5 text-xs text-foreground"
              onChange={(e) =>
                void handlePatch({
                  fixStrategy: e.target.value as DaemonAutofixCiFixStrategy,
                })
              }
            >
              {(['fix_or_revert', 'fix_only', 'revert_only'] as const).map(
                (s) => (
                  <option key={s} value={s}>
                    {copy.strategies[s]}
                  </option>
                ),
              )}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <span>{copy.intervalLabel}</span>
            <input
              key={`${workspaceId ?? 'primary'}:${effectiveConfig.pollIntervalMinutes}:${intervalResetNonce}`}
              type="number"
              min={5}
              max={1440}
              aria-label={copy.intervalLabel}
              defaultValue={effectiveConfig.pollIntervalMinutes}
              disabled={saving}
              className="h-7 w-16 rounded border border-border bg-background px-1.5 text-xs text-foreground"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.currentTarget.value = String(
                    effectiveConfig.pollIntervalMinutes,
                  );
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                const raw = e.target.value.trim();
                const parsed = Number.parseInt(raw, 10);
                const current = effectiveConfig.pollIntervalMinutes;
                if (
                  /^\d+$/.test(raw) &&
                  Number.isFinite(parsed) &&
                  parsed >= 5 &&
                  parsed <= 1440
                ) {
                  if (parsed !== current) {
                    void handlePatch({ pollIntervalMinutes: parsed });
                  } else if (raw !== String(current)) {
                    e.currentTarget.value = String(current);
                  }
                } else {
                  e.currentTarget.value = String(current);
                }
              }}
            />
          </label>
          {status.lastProbe?.reason && (
            <p
              className="w-full break-words text-[11px] text-muted-foreground"
              title={status.lastProbe.reason}
            >
              {status.lastProbe.reason}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
