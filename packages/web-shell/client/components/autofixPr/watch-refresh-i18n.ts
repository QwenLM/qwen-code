/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

const en = {
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  retry: 'Retry',
  retrying: 'Retrying…',
  refreshAria: 'Refresh PR watch list',
  statusLoading: 'Loading watch list…',
  statusPreparing: 'Preparing watch data…',
  statusNeverSynced: 'Not synced yet',
  statusSynced: 'List synced {time}',
  statusFailedWithLastSync: 'Refresh failed: {error} · Last synced {time}',
  statusFailedNoSync: 'Refresh failed: {error} · Never synced',
  scopeHint:
    'List sync only — PR updates, watch checks, and session activity update separately.',
};
const ja = {
  refresh: '更新',
  refreshing: '更新中…',
  retry: '再試行',
  retrying: '再試行中…',
  refreshAria: 'PR ウォッチリストを更新',
  statusLoading: 'ウォッチリストを読み込み中…',
  statusPreparing: 'ウォッチデータを準備中…',
  statusNeverSynced: '未同期',
  statusSynced: 'リスト同期済み {time}',
  statusFailedWithLastSync: '更新に失敗しました: {error} · 最終同期 {time}',
  statusFailedNoSync: '更新に失敗しました: {error} · 未同期',
  scopeHint:
    'リストのみの同期 — PR の更新、ウォッチチェック、セッションのアクティビティは個別に更新されます。',
};

export const watchRefresh: Record<WebShellLanguage, typeof en> = {
  en,
  'zh-CN': {
    refresh: '刷新',
    refreshing: '正在刷新…',
    retry: '重试',
    retrying: '正在重试…',
    refreshAria: '刷新 PR 监视列表',
    statusLoading: '正在加载监视列表…',
    statusPreparing: '正在准备监视数据…',
    statusNeverSynced: '尚未同步',
    statusSynced: '列表同步于 {time}',
    statusFailedWithLastSync: '刷新失败：{error} · 上次同步 {time}',
    statusFailedNoSync: '刷新失败：{error} · 尚无成功同步',
    scopeHint: '仅表示监视列表读取时间，PR 更新、巡检与会话活动各自独立刷新。',
  },
  'zh-TW': {
    refresh: '重新整理',
    refreshing: '正在重新整理…',
    retry: '重試',
    retrying: '正在重試…',
    refreshAria: '重新整理 PR 監視清單',
    statusLoading: '正在載入監視清單…',
    statusPreparing: '正在準備監視資料…',
    statusNeverSynced: '尚未同步',
    statusSynced: '清單同步於 {time}',
    statusFailedWithLastSync: '重新整理失敗：{error} · 上次同步 {time}',
    statusFailedNoSync: '重新整理失敗：{error} · 尚無成功同步',
    scopeHint:
      '僅表示監視清單讀取時間，PR 更新、巡檢與工作階段活動各自獨立更新。',
  },
  ru: {
    refresh: 'Обновить',
    refreshing: 'Обновление…',
    retry: 'Повторить',
    retrying: 'Повтор…',
    refreshAria: 'Обновить список наблюдений PR',
    statusLoading: 'Загрузка списка наблюдений…',
    statusPreparing: 'Подготовка данных наблюдения…',
    statusNeverSynced: 'Ещё не синхронизировано',
    statusSynced: 'Список синхронизирован {time}',
    statusFailedWithLastSync:
      'Ошибка обновления: {error} · Последняя синхронизация {time}',
    statusFailedNoSync:
      'Ошибка обновления: {error} · Успешных синхронизаций нет',
    scopeHint:
      'Время синхронизации списка — только время чтения списка; обновления PR, проверки наблюдений и активность сеанса обновляются отдельно.',
  },
  ar: {
    refresh: 'تحديث',
    refreshing: 'جارٍ التحديث…',
    retry: 'إعادة المحاولة',
    retrying: 'جارٍ إعادة المحاولة…',
    refreshAria: 'تحديث قائمة مراقبات طلبات السحب',
    statusLoading: 'جارٍ تحميل قائمة المراقبات…',
    statusPreparing: 'جارٍ تجهيز بيانات المراقبة…',
    statusNeverSynced: 'لم تتم المزامنة بعد',
    statusSynced: 'تمت مزامنة القائمة {time}',
    statusFailedWithLastSync: 'فشل التحديث: {error} · آخر مزامنة ناجحة {time}',
    statusFailedNoSync: 'فشل التحديث: {error} · لا توجد مزامنة ناجحة بعد',
    scopeHint:
      'وقت مزامنة القائمة يخص قراءة القائمة فقط؛ تحديثات طلب السحب وفحوصات المراقبة ونشاط الجلسة تُحدَّث بشكل مستقل.',
  },

  ja,
};
