/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../i18n-language';
import { arPlural, ruPlural } from '../utils/plural.js';
import type {
  WatchFixRoundChip,
  WatchFixStageId,
} from './watch-fix-round-progress';

export interface WatchFixRoundMessages {
  stageShort: Record<WatchFixStageId, string>;
  stageActive: Record<WatchFixStageId, string>;
  expand: (count: number) => string;
  collapse: (count: number) => string;
  stepCount: (count: number) => string;
  prLabel: (pr: number) => string;
  chip: (chip: WatchFixRoundChip) => string;
}

const en: WatchFixRoundMessages = {
  stageShort: {
    sync: 'Sync',
    fix: 'Fix',
    publish: 'Publish',
    watch: 'Watch',
  },
  stageActive: {
    sync: 'Syncing & checking…',
    fix: 'Fixing & verifying…',
    publish: 'Pushing & replying…',
    watch: 'Updating watch…',
  },
  expand: (count) =>
    `Show ${count} orchestration ${count === 1 ? 'tool' : 'tools'}`,
  collapse: (count) =>
    `Hide ${count} orchestration ${count === 1 ? 'tool' : 'tools'}`,
  stepCount: (count) => `${count} ${count === 1 ? 'step' : 'steps'}`,
  prLabel: (pr) => `PR #${pr}`,
  chip: (chip) => {
    switch (chip.kind) {
      case 'pushed':
        return `pushed ${chip.sha}`;
      case 'threads_resolved':
        return `${chip.count} ${chip.count === 1 ? 'thread' : 'threads'} resolved`;
      case 'replied':
        return chip.count > 0
          ? `${chip.count} ${chip.count === 1 ? 'reply' : 'replies'} posted`
          : 'replied';
      case 'rerun_ci':
        return chip.deferred ? 'rerun CI queued' : 'rerun CI';
      case 'needs_human':
        return `${chip.count} needs human`;
      case 'watching':
        return chip.everyMinutes !== undefined
          ? `watching · ${chip.everyMinutes}m`
          : 'watching';
      case 'watch_stopped':
        if (chip.state === 'merged') return 'merged';
        if (chip.state === 'closed') return 'closed';
        return 'watch stopped';
      case 'blocked':
        return chip.reason ? `blocked: ${chip.reason}` : 'blocked';
      case 'error':
        return chip.reason ? `error: ${chip.reason}` : 'failed';
    }
  },
};
const ja: WatchFixRoundMessages = {
  stageShort: {
    sync: '同期',
    fix: '修正',
    publish: '公開',
    watch: '監視',
  },
  stageActive: {
    sync: '同期と確認中…',
    fix: '修正と検証中…',
    publish: 'プッシュして返信しています…',
    watch: '監視を更新中…',
  },
  expand: (count) => `${count} 件のオーケストレーションツールを表示`,
  collapse: (count) => `${count} 件のオーケストレーションツールを非表示`,
  stepCount: (count) => `${count} ステップ`,
  prLabel: (pr) => `PR #${pr}`,
  chip: (chip) => {
    switch (chip.kind) {
      case 'pushed':
        return `プッシュ済み ${chip.sha}`;
      case 'threads_resolved':
        return `${chip.count} 件のスレッドを解決`;
      case 'replied':
        return chip.count > 0 ? `${chip.count} 件の返信を投稿` : '返信済み';
      case 'rerun_ci':
        return chip.deferred ? 'CI 再実行をキューに追加' : 'CI を再実行';
      case 'needs_human':
        return `${chip.count} 件が人手確認待ち`;
      case 'watching':
        return chip.everyMinutes !== undefined
          ? `監視中 · ${chip.everyMinutes}分`
          : '監視中';
      case 'watch_stopped':
        if (chip.state === 'merged') return 'マージ済み';
        if (chip.state === 'closed') return 'クローズ済み';
        return '監視を停止';
      case 'blocked':
        return chip.reason ? `ブロック: ${chip.reason}` : 'ブロック';
      case 'error':
        return chip.reason ? `エラー: ${chip.reason}` : '失敗';
    }
  },
};

const zhCN: WatchFixRoundMessages = {
  stageShort: {
    sync: '同步',
    fix: '修复',
    publish: '推送',
    watch: '看守',
  },
  stageActive: {
    sync: '正在同步与检查…',
    fix: '正在修复与验证…',
    publish: '正在推送与回复…',
    watch: '正在更新看守…',
  },
  expand: (count) => `展开 ${count} 个编排步骤`,
  collapse: (count) => `收起 ${count} 个编排步骤`,
  stepCount: (count) => `${count} 步`,
  prLabel: (pr) => `PR #${pr}`,
  chip: (chip) => {
    switch (chip.kind) {
      case 'pushed':
        return `已推送 ${chip.sha}`;
      case 'threads_resolved':
        return `已解决 ${chip.count} 条讨论`;
      case 'replied':
        return chip.count > 0 ? `已回复 ${chip.count} 条` : '已回复';
      case 'rerun_ci':
        return chip.deferred ? '已排队重跑 CI' : '已重跑 CI';
      case 'needs_human':
        return `${chip.count} 项需人工`;
      case 'watching':
        return chip.everyMinutes !== undefined
          ? `看守中 · 每 ${chip.everyMinutes} 分钟`
          : '看守中';
      case 'watch_stopped':
        if (chip.state === 'merged') return '已合入';
        if (chip.state === 'closed') return '已关闭';
        return '已停止看守';
      case 'blocked':
        return chip.reason ? `阻塞：${chip.reason}` : '已阻塞';
      case 'error':
        return chip.reason ? `出错：${chip.reason}` : '执行失败';
    }
  },
};

const zhTW: WatchFixRoundMessages = {
  stageShort: {
    sync: '同步',
    fix: '修復',
    publish: '推送',
    watch: '看守',
  },
  stageActive: {
    sync: '正在同步與檢查…',
    fix: '正在修復與驗證…',
    publish: '正在推送與回覆…',
    watch: '正在更新看守…',
  },
  expand: (count) => `展開 ${count} 個編排步驟`,
  collapse: (count) => `摺疊 ${count} 個編排步驟`,
  stepCount: (count) => `${count} 步`,
  prLabel: (pr) => `PR #${pr}`,
  chip: (chip) => {
    switch (chip.kind) {
      case 'pushed':
        return `已推送 ${chip.sha}`;
      case 'threads_resolved':
        return `已解決 ${chip.count} 條討論`;
      case 'replied':
        return chip.count > 0 ? `已回覆 ${chip.count} 條` : '已回覆';
      case 'rerun_ci':
        return chip.deferred ? '已排程重跑 CI' : '已重跑 CI';
      case 'needs_human':
        return `${chip.count} 項需人工`;
      case 'watching':
        return chip.everyMinutes !== undefined
          ? `看守中 · 每 ${chip.everyMinutes} 分鐘`
          : '看守中';
      case 'watch_stopped':
        if (chip.state === 'merged') return '已合入';
        if (chip.state === 'closed') return '已關閉';
        return '已停止看守';
      case 'blocked':
        return chip.reason ? `阻塞：${chip.reason}` : '已阻塞';
      case 'error':
        return chip.reason ? `錯誤：${chip.reason}` : '執行失敗';
    }
  },
};

const ru: WatchFixRoundMessages = {
  stageShort: {
    sync: 'Синхр.',
    fix: 'Правка',
    publish: 'Публик.',
    watch: 'Наблюд.',
  },
  stageActive: {
    sync: 'Синхронизация и проверка…',
    fix: 'Исправление и проверка…',
    publish: 'Отправка и ответы…',
    watch: 'Обновление наблюдения…',
  },
  expand: (count) =>
    `Показать ${count} ${ruPlural(count, 'шаг', 'шага', 'шагов')}`,
  collapse: (count) =>
    `Скрыть ${count} ${ruPlural(count, 'шаг', 'шага', 'шагов')}`,
  stepCount: (count) => `${count} ${ruPlural(count, 'шаг', 'шага', 'шагов')}`,
  prLabel: (pr) => `PR #${pr}`,
  chip: (chip) => {
    switch (chip.kind) {
      case 'pushed':
        return `отправлено ${chip.sha}`;
      case 'threads_resolved':
        return `закрыто ${chip.count} ${ruPlural(chip.count, 'обсуждение', 'обсуждения', 'обсуждений')}`;
      case 'replied':
        return chip.count > 0
          ? `${chip.count} ${ruPlural(chip.count, 'ответ', 'ответа', 'ответов')}`
          : 'отвечено';
      case 'rerun_ci':
        return chip.deferred ? 'перезапуск CI в очереди' : 'CI перезапущен';
      case 'needs_human':
        return `нужно участие: ${chip.count}`;
      case 'watching':
        return chip.everyMinutes !== undefined
          ? `наблюдение · ${chip.everyMinutes}м`
          : 'наблюдение';
      case 'watch_stopped':
        if (chip.state === 'merged') return 'слит';
        if (chip.state === 'closed') return 'закрыт';
        return 'наблюдение остановлено';
      case 'blocked':
        return chip.reason ? `заблокировано: ${chip.reason}` : 'заблокировано';
      case 'error':
        return chip.reason ? `ошибка: ${chip.reason}` : 'ошибка';
    }
  },
};

const ar: WatchFixRoundMessages = {
  stageShort: {
    sync: 'مزامنة',
    fix: 'إصلاح',
    publish: 'نشر',
    watch: 'مراقبة',
  },
  stageActive: {
    sync: 'جارٍ المزامنة والفحص…',
    fix: 'جارٍ الإصلاح والتحقق…',
    publish: 'جارٍ الدفع والرد…',
    watch: 'جارٍ تحديث المراقبة…',
  },
  expand: (count) =>
    `عرض ${arPlural(count, '0 خطوات', 'خطوة واحدة', 'خطوتين', `${count} خطوات`, `${count} خطوة`, `${count} خطوة`)}`,
  collapse: (count) =>
    `إخفاء ${arPlural(count, '0 خطوات', 'خطوة واحدة', 'خطوتين', `${count} خطوات`, `${count} خطوة`, `${count} خطوة`)}`,
  stepCount: (count) =>
    arPlural(
      count,
      '0 خطوات',
      'خطوة واحدة',
      'خطوتان',
      `${count} خطوات`,
      `${count} خطوة`,
      `${count} خطوة`,
    ),
  prLabel: (pr) => `PR #${pr}`,
  chip: (chip) => {
    switch (chip.kind) {
      case 'pushed':
        return `تم الدفع ${chip.sha}`;
      case 'threads_resolved':
        return `تم حل ${arPlural(chip.count, '0 محادثات', 'محادثة واحدة', 'محادثتين', `${chip.count} محادثات`, `${chip.count} محادثة`, `${chip.count} محادثة`)}`;
      case 'replied':
        return chip.count > 0
          ? `تم نشر ${arPlural(chip.count, '0 ردود', 'رد واحد', 'ردين', `${chip.count} ردود`, `${chip.count} ردًا`, `${chip.count} رد`)}`
          : 'تم الرد';
      case 'rerun_ci':
        return chip.deferred ? 'إعادة تشغيل CI مجدولة' : 'إعادة تشغيل CI';
      case 'needs_human':
        return `${chip.count} يحتاج تدخلاً`;
      case 'watching':
        return chip.everyMinutes !== undefined
          ? `قيد المراقبة · ${chip.everyMinutes}د`
          : 'قيد المراقبة';
      case 'watch_stopped':
        if (chip.state === 'merged') return 'تم الدمج';
        if (chip.state === 'closed') return 'مغلق';
        return 'توقفت المراقبة';
      case 'blocked':
        return chip.reason ? `محجوب: ${chip.reason}` : 'محجوب';
      case 'error':
        return chip.reason ? `خطأ: ${chip.reason}` : 'فشل';
    }
  },
};

export const WATCH_FIX_ROUND_MESSAGES: Record<
  WebShellLanguage,
  WatchFixRoundMessages
> = {
  en,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  ru,
  ar,

  ja,
};

export function getWatchFixRoundMessages(
  language: string | undefined,
): WatchFixRoundMessages {
  if (language && language in WATCH_FIX_ROUND_MESSAGES) {
    return WATCH_FIX_ROUND_MESSAGES[language as WebShellLanguage];
  }
  return en;
}
