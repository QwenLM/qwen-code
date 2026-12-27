/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import type {
  AutofixPrResult,
  AutofixPrToolCommand,
  AutofixPrToolView,
} from './autofix-pr-tool';

export interface AutofixPrToolCopy {
  actions: Record<AutofixPrToolCommand, string>;
  prepare: {
    prepared: string;
    resumed: string;
    tookOver: string;
    worktree: string;
    inPlace: string;
    autonomous: string;
  };
  schedule: {
    every: (minutes: number) => string;
    repliesOff: string;
  };
  roundAction: {
    fix: string;
    wait: string;
    stop: string;
    resync: string;
    blocked: string;
    budget: string;
    skip: string;
    events: (count: number) => string;
    autoDiscarded: string;
    abandonedFix: string;
    resyncAttempts: (count: number) => string;
    timedOut: string;
  };
  roundFinish: {
    pushed: (sha: string | null) => string;
    notPushed: string;
    adopted: string;
    replied: string;
    notReplied: string;
    sync: string;
    push: string;
    discard: string;
    replyFailed: (code: string | null, message: string | null) => string;
    maxPushesReached: string;
    resolveRetryFailed: (reason: string) => string;
  };
  push: {
    pushed: (sha: string | null) => string;
    nothing: string;
  };
  sync: {
    synced: string;
    headMoved: string;
    unpushed: (count: number) => string;
    dropped: (count: number) => string;
    needsMerge: string;
    blocked: string;
    discardedChanges: string;
  };
  reply: {
    posted: (count: number) => string;
    skipped: (count: number) => string;
    nothing: string;
    resolved: (count: number) => string;
    leftOpen: (count: number) => string;
  };
  ciLog: {
    captured: (count: number) => string;
  };
  rerun: {
    requested: (count: number) => string;
    deferred: string;
    notRequested: string;
  };
  cleanup: {
    removed: string;
    kept: string;
  };
  fixEnd: {
    claimed: string;
    completed: string;
    failed: string;
    cancelled: string;
    lostSnapshot: string;
  };
  status: {
    needsHuman: (count: number) => string;
    ended: string;
    merged: string;
    closed: string;
    fixing: string;
    watching: string;
    notScheduled: string;
    noWatch: string;
    watches: (count: number) => string;
    unreadable: (count: number) => string;
  };
  unattended: {
    allowed: string;
    already: string;
  };
  attended: string;
  cancelled: string;
  error: (code: string | null, message: string | null) => string;
  withDetail: (label: string, detail: string) => string;
}

const en: AutofixPrToolCopy = {
  actions: {
    prepare: 'Prepare',
    snapshot: 'Snapshot',
    'ci-log': 'CI log',
    push: 'Push',
    sync: 'Sync',
    reply: 'Reply',
    rerun: 'Rerun CI',
    'round-begin': 'Round check',
    'round-finish': 'Finish round',
    schedule: 'Schedule',
    'fix-end': 'Fix result',
    status: 'Status',
    cleanup: 'Cleanup',
    unattended: 'Unattended fixes',
    attended: 'Attended fixes',
  },
  prepare: {
    prepared: 'prepared',
    resumed: 'resumed',
    tookOver: 'took over',
    worktree: 'worktree',
    inPlace: 'in-place',
    autonomous: 'autonomous',
  },
  schedule: {
    every: (minutes) => `every ${minutes} min`,
    repliesOff: 'replies off',
  },
  roundAction: {
    fix: 'needs fix',
    wait: 'waiting',
    stop: 'stopped',
    resync: 'needs resync',
    blocked: 'blocked',
    budget: 'time budget reached',
    skip: 'skipped',
    events: (count) => (count === 1 ? '1 event' : `${count} events`),
    autoDiscarded: 'worktree changes discarded automatically',
    abandonedFix: 'abandoned fix discarded',
    resyncAttempts: (count) => `resync attempts: ${count}`,
    timedOut: 'timed out',
  },
  roundFinish: {
    pushed: (sha) => (sha ? `pushed ${sha}` : 'pushed'),
    notPushed: 'not pushed',
    adopted: 'already on remote',
    replied: 'replied',
    notReplied: 'not replied',
    sync: 'stopped at sync',
    push: 'stopped at push',
    discard: 'stopped at discard',
    replyFailed: (code, message) =>
      `reply refused${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`,
    maxPushesReached: 'max pushes reached',
    resolveRetryFailed: (reason) => `resolve retry failed: ${reason}`,
  },
  push: {
    pushed: (sha) => (sha ? `pushed ${sha}` : 'pushed'),
    nothing: 'nothing to push',
  },
  sync: {
    synced: 'synced',
    headMoved: 'head moved',
    unpushed: (count) => `${count} unpushed`,
    dropped: (count) => `${count} dropped`,
    needsMerge: 'needs merge',
    blocked: 'sync blocked',
    discardedChanges: 'discarded uncommitted changes',
  },
  reply: {
    posted: (count) =>
      count === 1 ? 'posted 1 reply' : `posted ${count} replies`,
    skipped: (count) => (count === 1 ? 'skipped 1' : `skipped ${count}`),
    nothing: 'nothing to post',
    resolved: (count) =>
      count === 1 ? 'resolved 1 thread' : `resolved ${count} threads`,
    leftOpen: (count) =>
      count === 1 ? 'left open 1 thread' : `left open ${count} threads`,
  },
  ciLog: {
    captured: (count) => (count === 1 ? '1 job' : `${count} jobs`),
  },
  rerun: {
    requested: (count) => `rerun requested${count ? ` (${count} checks)` : ''}`,
    deferred: 'rerun deferred',
    notRequested: 'not rerun',
  },
  cleanup: {
    removed: 'removed',
    kept: 'kept',
  },
  fixEnd: {
    claimed: 'fix claimed',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'cancelled',
    lostSnapshot: 'snapshot lost',
  },
  status: {
    needsHuman: (count) => `needs human: ${count}`,
    ended: 'watch ended',
    merged: 'PR merged',
    closed: 'PR closed',
    fixing: 'fixing',
    watching: 'watching',
    notScheduled: 'not scheduled',
    noWatch: 'no watch',
    watches: (count) => (count === 1 ? '1 watch' : `${count} watches`),
    unreadable: (count) => `unreadable: ${count}`,
  },
  unattended: {
    allowed: 'unattended fixes allowed',
    already: 'already allowed',
  },
  attended: 'fixes require approval',
  cancelled: 'cancelled',
  error: (code, message) =>
    `${code ? `refused (${code})` : 'failed'}${message ? `: ${message}` : ''}`,
  withDetail: (label, detail) => `${label}: ${detail}`,
};
const ja: AutofixPrToolCopy = {
  actions: {
    prepare: '準備',
    snapshot: 'スナップショット',
    'ci-log': 'CI ログ',
    push: 'プッシュ',
    sync: '同期',
    reply: '返信',
    rerun: 'CI を再実行',
    'round-begin': 'ラウンドチェック',
    'round-finish': 'ラウンドを終了',
    schedule: 'スケジュール',
    'fix-end': '修正結果',
    status: 'ステータス',
    cleanup: 'クリーンアップ',
    unattended: '自動修正',
    attended: '有人型の修正',
  },
  prepare: {
    prepared: '準備完了',
    resumed: '再開済み',
    tookOver: '引き継ぎました',
    worktree: 'ワークツリー',
    inPlace: 'in-place',
    autonomous: '自律',
  },
  schedule: {
    every: (minutes) => `毎 ${minutes} 分`,
    repliesOff: '返信オフ',
  },
  roundAction: {
    fix: '要修正',
    wait: '待機中',
    stop: '停止済み',
    resync: '要再同期',
    blocked: 'ブロック済み',
    budget: '時間制限に達しました',
    skip: 'スキップ済み',
    events: (count) =>
      count === 1 ? '1 件のイベント' : `${count} 件のイベント`,
    autoDiscarded: 'worktree の変更は自動的に破棄されました',
    abandonedFix: '放棄された修正を破棄しました',
    resyncAttempts: (count) => `再同期の試行回数: ${count}`,
    timedOut: 'タイムアウトしました',
  },
  roundFinish: {
    pushed: (sha) => (sha ? `プッシュ済み ${sha}` : 'プッシュ済み'),
    notPushed: '未プッシュ',
    adopted: 'すでにリモートに存在します',
    replied: '返信済み',
    notReplied: '未返信',
    sync: '同期で停止',
    push: 'プッシュで停止',
    discard: '破棄で停止',
    replyFailed: (code, message) =>
      `返信拒否${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`,
    maxPushesReached: 'プッシュ回数の上限に達しました',
    resolveRetryFailed: (reason) => `解決の再試行に失敗しました: ${reason}`,
  },
  push: {
    pushed: (sha) => (sha ? `プッシュ済み ${sha}` : 'プッシュ済み'),
    nothing: 'プッシュするものがありません',
  },
  sync: {
    synced: '同期済み',
    headMoved: 'HEAD が移動しました',
    unpushed: (count) => `${count} 未プッシュ`,
    dropped: (count) => `${count} 破棄済み`,
    needsMerge: '要マージ',
    blocked: '同期がブロックされています',
    discardedChanges: '未コミットの変更を破棄しました',
  },
  reply: {
    posted: (count) =>
      count === 1 ? '1 件の返信を投稿' : `投稿 ${count} 件の返信`,
    skipped: (count) => (count === 1 ? 'スキップ 1' : `スキップ ${count}`),
    nothing: '投稿するものがありません',
    resolved: (count) =>
      count === 1
        ? '1 件のスレッドを解決しました'
        : `解決済み ${count} スレッド`,
    leftOpen: (count) =>
      count === 1
        ? '1 件のスレッドを開いたまま'
        : `開いたまま ${count} スレッド`,
  },
  ciLog: {
    captured: (count) => (count === 1 ? '1 件のジョブ' : `${count} 件のジョブ`),
  },
  rerun: {
    requested: (count) =>
      `再実行をリクエストしました${count ? ` (${count} チェック)` : ''}`,
    deferred: '再実行を延期しました',
    notRequested: '未再実行',
  },
  cleanup: {
    removed: '削除済み',
    kept: '保持済み',
  },
  fixEnd: {
    claimed: '修正を主張',
    completed: '完了済み',
    failed: '失敗',
    cancelled: 'キャンセル済み',
    lostSnapshot: 'スナップショット消失',
  },
  status: {
    needsHuman: (count) => `要人手対応: ${count}`,
    ended: 'ウォッチが終了しました',
    merged: 'PR マージ済み',
    closed: 'PR クローズ済み',
    fixing: '修正中',
    watching: '監視中',
    notScheduled: '未スケジュール',
    noWatch: '監視なし',
    watches: (count) =>
      count === 1 ? '1 件のウォッチ' : `${count} 件のウォッチ`,
    unreadable: (count) => `読み取り不可: ${count}`,
  },
  unattended: {
    allowed: '自動修正を許可',
    already: '許可済み',
  },
  attended: '修正には承認が必要です',
  cancelled: 'キャンセル済み',
  error: (code, message) =>
    `${code ? `拒否 (${code})` : '失敗'}${message ? `: ${message}` : ''}`,
  withDetail: (label, detail) => `${label}: ${detail}`,
};

const zhCN: AutofixPrToolCopy = {
  actions: {
    prepare: '准备',
    snapshot: '快照',
    'ci-log': 'CI 日志',
    push: '推送',
    sync: '同步',
    reply: '回复',
    rerun: '重跑 CI',
    'round-begin': '轮次检查',
    'round-finish': '收尾轮次',
    schedule: '定时计划',
    'fix-end': '修复结果',
    status: '状态',
    cleanup: '清理',
    unattended: '无人值守修复',
    attended: '逐次确认修复',
  },
  prepare: {
    prepared: '已准备',
    resumed: '已恢复',
    tookOver: '已接管',
    worktree: '工作树',
    inPlace: '原地',
    autonomous: '自动执行',
  },
  schedule: {
    every: (minutes) => `每 ${minutes} 分钟`,
    repliesOff: '不回复',
  },
  roundAction: {
    fix: '需要修复',
    wait: '等待中',
    stop: '已停止',
    resync: '需要重新同步',
    blocked: '已阻塞',
    budget: '时间预算用尽',
    skip: '已跳过',
    events: (count) => `${count} 个事件`,
    autoDiscarded: '已自动丢弃工作区改动',
    abandonedFix: '已丢弃遗留修复',
    resyncAttempts: (count) => `重同步尝试：${count} 次`,
    timedOut: '已超时',
  },
  roundFinish: {
    pushed: (sha) => (sha ? `已推送 ${sha}` : '已推送'),
    notPushed: '未推送',
    adopted: '已在远端',
    replied: '已回复',
    notReplied: '未回复',
    sync: '停在同步',
    push: '停在推送',
    discard: '停在丢弃',
    replyFailed: (code, message) =>
      `回复被拒绝${code ? `（${code}）` : ''}${message ? `：${message}` : ''}`,
    maxPushesReached: '已达推送上限',
    resolveRetryFailed: (reason) => `解决重试失败：${reason}`,
  },
  push: {
    pushed: (sha) => (sha ? `已推送 ${sha}` : '已推送'),
    nothing: '无内容可推送',
  },
  sync: {
    synced: '已同步',
    headMoved: 'PR 头部已更新',
    unpushed: (count) => `${count} 个未推送`,
    dropped: (count) => `丢弃 ${count} 个`,
    needsMerge: '需要合并',
    blocked: '同步受阻',
    discardedChanges: '已丢弃未提交改动',
  },
  reply: {
    posted: (count) => `已发布 ${count} 条回复`,
    skipped: (count) => `跳过 ${count} 条`,
    nothing: '无需发布',
    resolved: (count) => `已解决 ${count} 个线程`,
    leftOpen: (count) => `保留 ${count} 个线程`,
  },
  ciLog: {
    captured: (count) => `${count} 个任务`,
  },
  rerun: {
    requested: (count) => `已请求重跑${count ? `（${count} 项检查）` : ''}`,
    deferred: '重跑已延后',
    notRequested: '未重跑',
  },
  cleanup: {
    removed: '已清理',
    kept: '已保留',
  },
  fixEnd: {
    claimed: '已认领修复',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
    lostSnapshot: '快照已丢失',
  },
  status: {
    needsHuman: (count) => `需人工处理：${count}`,
    ended: '看守已结束',
    merged: 'PR 已合入',
    closed: 'PR 已关闭',
    fixing: '修复中',
    watching: '看守中',
    notScheduled: '未定时',
    noWatch: '没有看守',
    watches: (count) => `${count} 个看守`,
    unreadable: (count) => `无法读取：${count}`,
  },
  unattended: {
    allowed: '已允许无人值守修复',
    already: '本就无需确认',
  },
  attended: '修复命令需逐次确认',
  cancelled: '已取消',
  error: (code, message) =>
    `${code ? `已拒绝（${code}）` : '失败'}${message ? `：${message}` : ''}`,
  withDetail: (label, detail) => `${label}：${detail}`,
};

const zhTW: AutofixPrToolCopy = {
  actions: {
    prepare: '準備',
    snapshot: '快照',
    'ci-log': 'CI 日誌',
    push: '推送',
    sync: '同步',
    reply: '回覆',
    rerun: '重跑 CI',
    'round-begin': '輪次檢查',
    'round-finish': '收尾輪次',
    schedule: '定時計畫',
    'fix-end': '修復結果',
    status: '狀態',
    cleanup: '清理',
    unattended: '無人值守修復',
    attended: '逐次確認修復',
  },
  prepare: {
    prepared: '已準備',
    resumed: '已恢復',
    tookOver: '已接管',
    worktree: '工作樹',
    inPlace: '原地',
    autonomous: '自動執行',
  },
  schedule: {
    every: (minutes) => `每 ${minutes} 分鐘`,
    repliesOff: '不回覆',
  },
  roundAction: {
    fix: '需要修復',
    wait: '等待中',
    stop: '已停止',
    resync: '需要重新同步',
    blocked: '已阻塞',
    budget: '時間預算用盡',
    skip: '已略過',
    events: (count) => `${count} 個事件`,
    autoDiscarded: '已自動捨棄工作區改動',
    abandonedFix: '已捨棄遺留修復',
    resyncAttempts: (count) => `重同步嘗試：${count} 次`,
    timedOut: '已逾時',
  },
  roundFinish: {
    pushed: (sha) => (sha ? `已推送 ${sha}` : '已推送'),
    notPushed: '未推送',
    adopted: '已在遠端',
    replied: '已回覆',
    notReplied: '未回覆',
    sync: '停在同步',
    push: '停在推送',
    discard: '停在丟棄',
    replyFailed: (code, message) =>
      `回覆被拒絕${code ? `（${code}）` : ''}${message ? `：${message}` : ''}`,
    maxPushesReached: '已達推送上限',
    resolveRetryFailed: (reason) => `解決重試失敗：${reason}`,
  },
  push: {
    pushed: (sha) => (sha ? `已推送 ${sha}` : '已推送'),
    nothing: '無內容可推送',
  },
  sync: {
    synced: '已同步',
    headMoved: 'PR 頭部已更新',
    unpushed: (count) => `${count} 個未推送`,
    dropped: (count) => `丟棄 ${count} 個`,
    needsMerge: '需要合併',
    blocked: '同步受阻',
    discardedChanges: '已捨棄未提交改動',
  },
  reply: {
    posted: (count) => `已發佈 ${count} 則回覆`,
    skipped: (count) => `跳過 ${count} 則`,
    nothing: '無需發佈',
    resolved: (count) => `已解決 ${count} 個討論串`,
    leftOpen: (count) => `保留 ${count} 個討論串`,
  },
  ciLog: {
    captured: (count) => `${count} 個任務`,
  },
  rerun: {
    requested: (count) => `已請求重跑${count ? `（${count} 項檢查）` : ''}`,
    deferred: '重跑已延後',
    notRequested: '未重跑',
  },
  cleanup: {
    removed: '已清理',
    kept: '已保留',
  },
  fixEnd: {
    claimed: '已認領修復',
    completed: '已完成',
    failed: '失敗',
    cancelled: '已取消',
    lostSnapshot: '快照已遺失',
  },
  status: {
    needsHuman: (count) => `需人工處理：${count}`,
    ended: '監視已結束',
    merged: 'PR 已合併',
    closed: 'PR 已關閉',
    fixing: '修復中',
    watching: '監視中',
    notScheduled: '未定時',
    noWatch: '沒有監視',
    watches: (count) => `${count} 個監視`,
    unreadable: (count) => `無法讀取：${count}`,
  },
  unattended: {
    allowed: '已允許無人值守修復',
    already: '原本即無需確認',
  },
  attended: '修復命令需逐次確認',
  cancelled: '已取消',
  error: (code, message) =>
    `${code ? `已拒絕（${code}）` : '失敗'}${message ? `：${message}` : ''}`,
  withDetail: (label, detail) => `${label}：${detail}`,
};

const ru: AutofixPrToolCopy = {
  actions: {
    prepare: 'Подготовка',
    snapshot: 'Снимок',
    'ci-log': 'Журнал CI',
    push: 'Отправка',
    sync: 'Синхронизация',
    reply: 'Ответ',
    rerun: 'Перезапуск CI',
    'round-begin': 'Проверка раунда',
    'round-finish': 'Завершение раунда',
    schedule: 'Расписание',
    'fix-end': 'Итог исправления',
    status: 'Статус',
    cleanup: 'Очистка',
    unattended: 'Без подтверждений',
    attended: 'С подтверждением',
  },
  prepare: {
    prepared: 'подготовлено',
    resumed: 'возобновлено',
    tookOver: 'перехвачено',
    worktree: 'рабочее дерево',
    inPlace: 'на месте',
    autonomous: 'автономно',
  },
  schedule: {
    every: (minutes) => `каждые ${minutes} мин`,
    repliesOff: 'без ответов',
  },
  roundAction: {
    fix: 'нужно исправить',
    wait: 'ожидание',
    stop: 'остановлено',
    resync: 'нужна повторная синхронизация',
    blocked: 'заблокировано',
    budget: 'бюджет времени исчерпан',
    skip: 'пропущено',
    events: (count) => `Событий: ${count}`,
    autoDiscarded: 'изменения в рабочей копии отброшены автоматически',
    abandonedFix: 'брошенное исправление отброшено',
    resyncAttempts: (count) => `попыток повторной синхронизации: ${count}`,
    timedOut: 'тайм-аут',
  },
  roundFinish: {
    pushed: (sha) => (sha ? `отправлено ${sha}` : 'отправлено'),
    notPushed: 'не отправлено',
    adopted: 'уже на сервере',
    replied: 'ответ опубликован',
    notReplied: 'ответ не опубликован',
    sync: 'остановлено на синхронизации',
    push: 'остановлено на отправке',
    discard: 'остановлено на сбросе',
    replyFailed: (code, message) =>
      `ответ отклонён${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`,
    maxPushesReached: 'достигнут лимит отправок',
    resolveRetryFailed: (reason) => `ошибка повтора разрешения: ${reason}`,
  },
  push: {
    pushed: (sha) => (sha ? `отправлено ${sha}` : 'отправлено'),
    nothing: 'нечего отправлять',
  },
  sync: {
    synced: 'синхронизировано',
    headMoved: 'ветка обновлена',
    unpushed: (count) => `Не отправлено: ${count}`,
    dropped: (count) => `Отброшено: ${count}`,
    needsMerge: 'нужно слить',
    blocked: 'синхронизация заблокирована',
    discardedChanges: 'несохранённые изменения отброшены',
  },
  reply: {
    posted: (count) => `Опубликовано ответов: ${count}`,
    skipped: (count) => `Пропущено: ${count}`,
    nothing: 'нечего публиковать',
    resolved: (count) => `Разрешено тем: ${count}`,
    leftOpen: (count) => `Оставлено открытыми: ${count}`,
  },
  ciLog: {
    captured: (count) => `Задач: ${count}`,
  },
  rerun: {
    requested: (count) =>
      `Перезапуск запрошен${count ? ` (проверок: ${count})` : ''}`,
    deferred: 'перезапуск отложен',
    notRequested: 'не перезапущено',
  },
  cleanup: {
    removed: 'удалено',
    kept: 'сохранено',
  },
  fixEnd: {
    claimed: 'исправление принято',
    completed: 'завершено',
    failed: 'ошибка',
    cancelled: 'отменено',
    lostSnapshot: 'снимок потерян',
  },
  status: {
    needsHuman: (count) => `Требуется человек: ${count}`,
    ended: 'наблюдение завершено',
    merged: 'PR слит',
    closed: 'PR закрыт',
    fixing: 'идёт исправление',
    watching: 'наблюдение',
    notScheduled: 'не запланировано',
    noWatch: 'наблюдения нет',
    watches: (count) => `Наблюдений: ${count}`,
    unreadable: (count) => `Нечитаемо: ${count}`,
  },
  unattended: {
    allowed: 'разрешены исправления без подтверждений',
    already: 'уже разрешено',
  },
  attended: 'исправления требуют подтверждения',
  cancelled: 'отменено',
  error: (code, message) =>
    `${code ? `отклонено (${code})` : 'ошибка'}${message ? `: ${message}` : ''}`,
  withDetail: (label, detail) => `${label}: ${detail}`,
};

const ar: AutofixPrToolCopy = {
  actions: {
    prepare: 'تجهيز',
    snapshot: 'لقطة',
    'ci-log': 'سجل CI',
    push: 'دفع',
    sync: 'مزامنة',
    reply: 'رد',
    rerun: 'إعادة تشغيل CI',
    'round-begin': 'فحص الجولة',
    'round-finish': 'إنهاء الجولة',
    schedule: 'جدولة',
    'fix-end': 'نتيجة الإصلاح',
    status: 'الحالة',
    cleanup: 'تنظيف',
    unattended: 'إصلاح دون تأكيد',
    attended: 'إصلاح بتأكيد',
  },
  prepare: {
    prepared: 'تم التجهيز',
    resumed: 'تمت الاستعادة',
    tookOver: 'تم الاستلام',
    worktree: 'شجرة عمل',
    inPlace: 'في المكان',
    autonomous: 'تلقائي',
  },
  schedule: {
    every: (minutes) => `كل ${minutes} دقيقة`,
    repliesOff: 'دون ردود',
  },
  roundAction: {
    fix: 'يحتاج إلى إصلاح',
    wait: 'قيد الانتظار',
    stop: 'متوقف',
    resync: 'يحتاج إلى إعادة مزامنة',
    blocked: 'محظور',
    budget: 'انتهت ميزانية الوقت',
    skip: 'تم التخطي',
    events: (count) => `الأحداث: ${count}`,
    autoDiscarded: 'تم تجاهل تغييرات مساحة العمل تلقائيًا',
    abandonedFix: 'تم تجاهل إصلاح متروك',
    resyncAttempts: (count) => `محاولات إعادة المزامنة: ${count}`,
    timedOut: 'انتهت المهلة',
  },
  roundFinish: {
    pushed: (sha) => (sha ? `تم الدفع ${sha}` : 'تم الدفع'),
    notPushed: 'لم يُدفع',
    adopted: 'موجود على الخادم',
    replied: 'تم الرد',
    notReplied: 'لم يتم الرد',
    sync: 'توقف عند المزامنة',
    push: 'توقف عند الدفع',
    discard: 'توقف عند الإسقاط',
    replyFailed: (code, message) =>
      `تم رفض الرد${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`,
    maxPushesReached: 'تم بلوغ حد الدفع',
    resolveRetryFailed: (reason) => `فشل إعادة محاولة الحل: ${reason}`,
  },
  push: {
    pushed: (sha) => (sha ? `تم الدفع ${sha}` : 'تم الدفع'),
    nothing: 'لا شيء للدفع',
  },
  sync: {
    synced: 'تمت المزامنة',
    headMoved: 'تغير رأس PR',
    unpushed: (count) => `غير مدفوع: ${count}`,
    dropped: (count) => `تم إسقاط: ${count}`,
    needsMerge: 'يحتاج إلى دمج',
    blocked: 'المزامنة محظورة',
    discardedChanges: 'تم تجاهل التغييرات غير الملتزمة',
  },
  reply: {
    posted: (count) => `تم نشر ${count} ردود`,
    skipped: (count) => `تم التخطي: ${count}`,
    nothing: 'لا شيء للنشر',
    resolved: (count) => `تم حل ${count} مواضيع`,
    leftOpen: (count) => `تُركت مفتوحة: ${count}`,
  },
  ciLog: {
    captured: (count) => `عدد المهام: ${count}`,
  },
  rerun: {
    requested: (count) =>
      `طُلب إعادة التشغيل${count ? ` (فحوص: ${count})` : ''}`,
    deferred: 'أُجّل إعادة التشغيل',
    notRequested: 'لم تتم إعادة التشغيل',
  },
  cleanup: {
    removed: 'تمت الإزالة',
    kept: 'تم الإبقاء',
  },
  fixEnd: {
    claimed: 'تم استلام الإصلاح',
    completed: 'اكتمل',
    failed: 'فشل',
    cancelled: 'أُلغي',
    lostSnapshot: 'فُقدت اللقطة',
  },
  status: {
    needsHuman: (count) => `يحتاج إلى تدخل بشري: ${count}`,
    ended: 'انتهت المراقبة',
    merged: 'تم دمج PR',
    closed: 'تم إغلاق PR',
    fixing: 'جارٍ الإصلاح',
    watching: 'قيد المراقبة',
    notScheduled: 'غير مجدول',
    noWatch: 'لا توجد مراقبة',
    watches: (count) => `المراقبات: ${count}`,
    unreadable: (count) => `غير قابل للقراءة: ${count}`,
  },
  unattended: {
    allowed: 'مسموح بإصلاحات دون تأكيد',
    already: 'مسموح مسبقًا',
  },
  attended: 'الإصلاحات تتطلب موافقة',
  cancelled: 'ملغى',
  error: (code, message) =>
    `${code ? `مرفوض (${code})` : 'فشل'}${message ? `: ${message}` : ''}`,
  withDetail: (label, detail) => `${label}: ${detail}`,
};

export const AUTOFIX_PR_TOOL_MESSAGES: Record<
  WebShellLanguage,
  AutofixPrToolCopy
> = {
  en,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  ru,
  ar,

  ja,
};

const MAX_DETAIL_LENGTH = 120;
const SHORT_SHA_LENGTH = 7;

function isBidiControl(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function singleLine(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (isBidiControl(code)) continue;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function clipDetail(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = singleLine(value);
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > MAX_DETAIL_LENGTH
    ? `${chars.slice(0, MAX_DETAIL_LENGTH - 1).join('')}…`
    : cleaned;
}

function shortSha(sha: string | null): string | null {
  if (!sha) return null;
  const cleaned = singleLine(sha);
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > SHORT_SHA_LENGTH
    ? chars.slice(0, SHORT_SHA_LENGTH).join('')
    : cleaned;
}

function formatResult(
  result: AutofixPrResult,
  copy: AutofixPrToolCopy,
): string {
  const join = (parts: Array<string | null | undefined>) =>
    parts.filter((part): part is string => Boolean(part)).join(' · ');

  switch (result.kind) {
    case 'prepare':
      return join([
        result.tookOver
          ? copy.prepare.tookOver
          : result.resumed
            ? copy.prepare.resumed
            : copy.prepare.prepared,
        result.mode === 'worktree'
          ? copy.prepare.worktree
          : result.mode === 'in_place'
            ? copy.prepare.inPlace
            : null,
        result.autonomous ? copy.prepare.autonomous : null,
      ]);
    case 'schedule':
      return join([
        copy.schedule.every(result.every),
        result.repliesOff ? copy.schedule.repliesOff : null,
      ]);
    case 'round-action': {
      const summary = join([
        copy.roundAction[result.action],
        result.eventCount !== null && result.eventCount > 0
          ? copy.roundAction.events(result.eventCount)
          : null,
        result.autoDiscarded ? copy.roundAction.autoDiscarded : null,
        result.dropped != null && result.dropped > 0
          ? copy.sync.dropped(result.dropped)
          : null,
        result.unpushed != null && result.unpushed > 0
          ? copy.sync.unpushed(result.unpushed)
          : null,
        result.abandonedFix ? copy.roundAction.abandonedFix : null,
        result.moved ? copy.sync.headMoved : null,
        result.resyncAttempts !== undefined && result.resyncAttempts > 1
          ? copy.roundAction.resyncAttempts(result.resyncAttempts)
          : null,
        result.syncAction === 'merge' ? copy.sync.needsMerge : null,
        result.timedOut ? copy.roundAction.timedOut : null,
      ]);
      const reason = clipDetail(result.reason);
      return reason &&
        (result.action === 'blocked' ||
          result.action === 'budget' ||
          result.action === 'skip')
        ? copy.withDetail(summary, reason)
        : summary;
    }
    case 'round-finish': {
      const pushedPart = result.pushed
        ? copy.roundFinish.pushed(shortSha(result.sha))
        : result.adopted
          ? copy.roundFinish.adopted
          : copy.roundFinish.notPushed;
      const resolveError = clipDetail(result.resolveRetryError);
      const notes = join([
        result.discardedChanges ? copy.sync.discardedChanges : null,
        result.dropped != null && result.dropped > 0
          ? copy.sync.dropped(result.dropped)
          : null,
        result.reachedMaxPushes ? copy.roundFinish.maxPushesReached : null,
        resolveError ? copy.roundFinish.resolveRetryFailed(resolveError) : null,
        result.abandonedFix ? copy.roundAction.abandonedFix : null,
        result.timedOut ? copy.roundAction.timedOut : null,
      ]);
      if (result.phase === 'done') {
        return join([
          pushedPart,
          notes,
          result.replied
            ? copy.roundFinish.replied
            : copy.roundFinish.notReplied,
        ]);
      }
      if (result.phase === 'reply_failed') {
        return join([
          result.pushed || result.adopted ? pushedPart : null,
          notes,
          copy.roundFinish.replyFailed(
            clipDetail(result.replyErrorCode),
            clipDetail(result.replyErrorMessage),
          ),
        ]);
      }
      const phaseLabel =
        result.phase === 'sync'
          ? copy.roundFinish.sync
          : result.phase === 'push'
            ? copy.roundFinish.push
            : result.phase === 'discard'
              ? copy.roundFinish.discard
              : copy.roundAction.budget;
      const reason = clipDetail(result.reason);
      return join([
        result.pushed || result.adopted ? pushedPart : null,
        notes,
        reason ? copy.withDetail(phaseLabel, reason) : phaseLabel,
      ]);
    }
    case 'push': {
      if (result.pushed) {
        return copy.push.pushed(shortSha(result.sha));
      }
      if (result.adopted) {
        const sha = shortSha(result.sha);
        return sha
          ? copy.withDetail(copy.roundFinish.adopted, sha)
          : copy.roundFinish.adopted;
      }
      const label =
        result.action === 'resync'
          ? copy.roundAction.resync
          : result.action === 'stop'
            ? copy.roundAction.stop
            : result.action === 'budget'
              ? copy.roundAction.budget
              : null;
      if (!label) return copy.push.nothing;
      const reason = clipDetail(result.reason);
      return reason ? copy.withDetail(label, reason) : label;
    }
    case 'sync': {
      const extras = [
        result.abandonedFix ? copy.roundAction.abandonedFix : null,
        result.timedOut ? copy.roundAction.timedOut : null,
      ];
      if (result.synced) {
        return join([
          copy.sync.synced,
          result.moved ? copy.sync.headMoved : null,
          result.unpushed !== null && result.unpushed > 0
            ? copy.sync.unpushed(result.unpushed)
            : null,
          result.dropped !== null && result.dropped > 0
            ? copy.sync.dropped(result.dropped)
            : null,
          result.discardedChanges ? copy.sync.discardedChanges : null,
          ...extras,
        ]);
      }
      const label =
        result.action === 'merge' ? copy.sync.needsMerge : copy.sync.blocked;
      const base = join([
        label,
        result.unpushed !== null && result.unpushed > 0
          ? copy.sync.unpushed(result.unpushed)
          : null,
        result.dropped !== null && result.dropped > 0
          ? copy.sync.dropped(result.dropped)
          : null,
        result.discardedChanges ? copy.sync.discardedChanges : null,
        ...extras,
      ]);
      const reason = clipDetail(result.reason);
      return reason ? copy.withDetail(base, reason) : base;
    }
    case 'reply':
      return join([
        result.postedCount > 0
          ? copy.reply.posted(result.postedCount)
          : result.skipped > 0
            ? copy.reply.skipped(result.skipped)
            : copy.reply.nothing,
        result.resolvedCount > 0
          ? copy.reply.resolved(result.resolvedCount)
          : null,
        result.resolveSkippedCount > 0
          ? copy.reply.leftOpen(result.resolveSkippedCount)
          : null,
      ]);
    case 'ci-log':
      return copy.ciLog.captured(result.jobCount);
    case 'rerun': {
      if (result.deferred) return copy.rerun.deferred;
      if (result.rerun) return copy.rerun.requested(result.checksCount);
      const reason = clipDetail(result.reason);
      if (result.action === 'resync') {
        return reason
          ? copy.withDetail(copy.roundAction.resync, reason)
          : copy.roundAction.resync;
      }
      return reason
        ? copy.withDetail(copy.rerun.notRequested, reason)
        : copy.rerun.notRequested;
    }
    case 'cleanup':
      return result.removed ? copy.cleanup.removed : copy.cleanup.kept;
    case 'fix-end':
      if (result.lostSnapshot) return copy.fixEnd.lostSnapshot;
      return join([
        copy.fixEnd.claimed,
        result.agentStatus ? copy.fixEnd[result.agentStatus] : null,
      ]);
    case 'cancelled':
      return copy.cancelled;
    case 'status': {
      if (result.selected === 'needsHuman') {
        return copy.status.needsHuman(result.needsHumanCount);
      }
      if (result.selected === 'unreadable') {
        return copy.status.unreadable(1);
      }
      if (result.selected === 'missing') {
        return join([
          copy.status.noWatch,
          result.unreadableCount > 0
            ? copy.status.unreadable(result.unreadableCount)
            : null,
        ]);
      }
      if (result.selected) return copy.status[result.selected];
      return join([
        result.watchCount > 0
          ? copy.status.watches(result.watchCount)
          : copy.status.noWatch,
        result.needsHumanCount > 0
          ? copy.status.needsHuman(result.needsHumanCount)
          : null,
        result.unreadableCount > 0
          ? copy.status.unreadable(result.unreadableCount)
          : null,
      ]);
    }
    case 'unattended':
      return result.alreadyAllowed
        ? copy.unattended.already
        : copy.unattended.allowed;
    case 'attended':
      return copy.attended;
    case 'error':
      return copy.error(clipDetail(result.code), clipDetail(result.message));
  }
}

export function formatAutofixPrToolView(
  view: AutofixPrToolView,
  language: WebShellLanguage,
): { description: string; result: string } {
  const copy = AUTOFIX_PR_TOOL_MESSAGES[language];
  const action = copy.actions[view.command];
  const description = view.pr === null ? action : `${action} PR #${view.pr}`;
  const result = view.result ? formatResult(view.result, copy) : '';
  return { description, result };
}
