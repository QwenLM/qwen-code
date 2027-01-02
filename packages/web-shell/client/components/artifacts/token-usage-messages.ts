/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../../utils/plural.js';

function ruMainRequests(count: string | number | undefined): string {
  return `${ruPlural(count, 'основной', 'основных', 'основных')} ${ruPlural(count, 'запрос', 'запроса', 'запросов')}`;
}

function ruLatest(count: string | number | undefined): string {
  return ruPlural(count, 'Последний', 'Последние', 'Последние');
}

function ruTokenCount(count: string | number | undefined): string {
  return ruPlural(
    String(count ?? '').replace(/\D/g, ''),
    'токен',
    'токена',
    'токенов',
  );
}

function arMainRequests(count: string | number | undefined): string {
  return arPlural(
    count,
    '0 طلبات رئيسية',
    '1 طلب رئيسي',
    'طلبين رئيسيين',
    `${Number(count ?? 0)} طلبات رئيسية`,
    `${Number(count ?? 0)} طلباً رئيسياً`,
    `${Number(count ?? 0)} طلب رئيسي`,
  );
}

type TokenUsageMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const TOKEN_USAGE_MESSAGES_EN: Record<string, TokenUsageMessage> = {
  'contextUsage.accessibleUsage': (v) =>
    `${v?.used} of ${v?.total} tokens used`,
  'contextUsage.viewInConversation':
    'Click to view the breakdown in the conversation.',
  'tokenUsage.total': 'Total tokens',
  'tokenUsage.avgLatency': 'Avg latency',
  'tokenUsage.firstToken': 'First token',
  'tokenUsage.generation': 'Generation',
  'tokenUsage.outputSpeed': 'Output speed',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} tok/s`,
  'tokenUsage.cachedDetail': (v) =>
    `Cache: ${v?.count ?? 0} (${v?.percent ?? '0.0'}%)`,
  'tokenUsage.input': 'Input',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0} (cache rate: ${v?.percent ?? '0.0'}%)`,
  'tokenUsage.loadError': 'Failed to load usage.',
  'tokenUsage.models': 'By model',
  'tokenUsage.noData': 'No API calls in this session yet.',
  'tokenUsage.open': 'Session usage and time',
  'tokenUsage.output': 'Total output',
  'tokenUsage.refresh': 'Refresh',
  'tokenUsage.retry': 'Retry',
  'tokenUsage.agents': 'By agent',
  'tokenUsage.mainAgent': 'Main Agent',
  'timeline.title': 'Execution timeline',
  'timeline.start': 'Start',
  'timeline.end': 'End',
  'timeline.pin': 'Pin for comparison',
  'timeline.zoom': 'Zoom to selection',
  'timeline.reset': 'Reset',
  'timeline.selection': 'Selection',
  'timeline.reference': 'Reference',
  'timeline.elapsed': 'Elapsed',
  'timeline.work': 'Cumulative work',
  'timeline.wait': 'Wait',
  'timeline.model': 'Model',
  'timeline.tool': 'Tool',
  'timeline.agent': 'Agent',
  'timeline.gap': 'No recorded activity',
  'timeline.summary': (v) => `${v?.spans ?? 0} spans · ${v?.duration ?? ''}`,
  'timeline.backgroundMemory': (v) =>
    `Background memory · ${v?.runs ?? 0} runs · ${v?.spans ?? 0} spans`,
  'timeline.truncated': 'The timeline shows only recent execution intervals.',
  'timeline.note':
    'Work adds model and tool times, including parallel calls and possible approvals. Explicit waits count once and can overlap work. Gaps are unknown.',
  'tokenUsage.thoughts': 'Reasoning',
  'tokenUsage.title': 'Usage & Time',
  'tokenUsage.updatedAt': (v) => `Updated ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `All ${v?.requests ?? 0} requests succeeded`
      : `${v?.failed} of ${v?.requests ?? 0} requests failed`,
  'tokenUsage.totalTime': 'Total time',
  'tokenUsage.attributedTime': 'Attributed time',
  'tokenUsage.tokens': 'Tokens',
  'tokenUsage.inputTotal': (v) => `Input: ${v?.count ?? 0}`,
  'tokenUsage.time': 'Time',
  'tokenUsage.performance': 'Models',
  'tokenUsage.timeTotal': (v) => `${v?.duration ?? ''} total`,
  'tokenUsage.attributedTimeTotal': (v) => `${v?.duration ?? ''} attributed`,
  'tokenUsage.tokenComposition': (v) =>
    `Input ${v?.input ?? 0} (cache rate: ${v?.percent ?? '0.0'}%) · Output ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) => `Uncached input: ${v?.count ?? 0}`,
  'tokenUsage.unknownCacheInput': (v) =>
    `Input (cache unavailable): ${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `Output: ${v?.count ?? 0} (reasoning ${v?.thoughts ?? 0})`,
  'tokenUsage.rowCacheRate': (v) => `cache ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · Tools ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `Tools ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) =>
    `API · ${v?.count ?? 0} ${String(v?.count) === '1' ? 'request' : 'requests'}`,
  'tokenUsage.calls': (v) =>
    `${v?.count ?? 0} ${String(v?.count) === '1' ? 'call' : 'calls'}`,
  'tokenUsage.unsuccessfulCount': (v) => `${v?.count ?? 0} unsuccessful`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · avg ${v?.duration ?? ''} · ${v?.success ?? 0}/${v?.count ?? 0} succeeded`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · ${v?.duration ?? ''} average per full call · ${v?.success ?? 0}/${v?.count ?? 0} succeeded`,
  'tokenUsage.showMore': (v) =>
    `Show ${v?.count ?? 0} more · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': 'Show fewer',
  'tokenUsage.approvalTimeNote':
    'Tool durations include time spent waiting for approval.',
  'tokenUsage.executionOnlyTimeNote':
    'Tool durations measure execution time only and exclude approval waits.',
  'tokenUsage.toolTimingPartialNote':
    'Tool timing covers only part of the recorded tool executions.',
  'tokenUsage.excludedTime': 'Excluded tool time',
  'tokenUsage.overlapTime': (v) => `Overlap: ${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) => `Unallocated: ${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote':
    'Overlapping time also appears in nested tool or API calls.',
  'tokenUsage.unallocatedTimeNote':
    'Unallocated time may include work already counted elsewhere or work missing from the total.',
  'tokenUsage.cached': 'Cache',
  'tokenUsage.speedDetails': 'Speed trend',
  'tokenUsage.cacheHit': 'Cache hit',
  'tokenUsage.modelCount': (v) =>
    `${v?.count ?? 0} ${String(v?.count) === '1' ? 'model' : 'models'}`,
  'tokenUsage.tools': 'Tools',
  'tokenUsage.toolAverage': (v) => `avg ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `${v?.count ?? 0} timed requests`,
  'tokenUsage.trendWindow': (v) =>
    `showing the last ${Number(v?.count ?? 0).toLocaleString('en-US')} ${Number(v?.count) === 1 ? 'observation' : 'observations'}`,
  'tokenUsage.trendTitle': 'Speed over time',
  'tokenUsage.trendMode': 'Speed metric',
  'tokenUsage.trendSeconds': 'seconds',
  'tokenUsage.trendRange': 'Time range ending at latest event',
  'tokenUsage.trendAll': 'All',
  'tokenUsage.effective': 'Effective speed',
  'tokenUsage.generationSpeed': 'Generation speed',
  'tokenUsage.previous': 'vs previous window',
  'tokenUsage.legacyTrend': 'Legacy: generation only (≥100 ms).',
  'tokenUsage.timingLimit': (v) =>
    `Timing history may be incomplete (${v?.count ?? 0}/model). No comparison.`,
  'tokenUsage.failureLimit': (v) =>
    `Failure history may be incomplete (${v?.count ?? 0}/model).`,
  'tokenUsage.trendNote': (v) =>
    `${v?.count ?? 0} bins to latest · sample window · × failed · — no data`,
  'tokenUsage.trendTooltipHint':
    'Hover or scrub the chart to inspect a bucket.',
  'tokenUsage.trendNoSamplesInBin': 'No samples in this interval.',
  'tokenUsage.trendFailure': (v) => `Failed · ${v?.kind ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `First token ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `${v?.count ?? 0} output tokens in ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} tok/s`,
  'tokenUsage.failuresByKind': (v) => `Failed: ${v?.kinds ?? ''}`,
  'tokenUsage.unknown': 'Unavailable',
  'tokenUsage.apiTimeOnly': 'API time',
  'tokenUsage.toolTimeUnavailable':
    'Tool time is unavailable from this backend.',
  'tokenUsage.allModels': 'All models',
  'tokenUsage.otherModels': 'Other models',
  'tokenUsage.otherTools': 'Other tools',
  'tokenUsage.timelineSetupQueue': 'Setup & queue',
  'tokenUsage.timelineApprovalWait': 'Approval wait',
  'tokenUsage.timelineModelHook': 'Hook call',
  'tokenUsage.timelineModelCompression': 'Context compression',
  'tokenUsage.timelineChildAgent': 'Sub-agent',
  'tokenUsage.timelineWorkflow': 'Workflow',
  'tokenUsage.cachedDetailMeasured': (v) =>
    `Cache: ${v?.count ?? 0} (${v?.percent ?? '0.0'}% of ${v?.measured ?? 0})`,
  'tokenUsage.tokenCompositionPartialCache': (v) =>
    `Input ${v?.input ?? 0} (${v?.cached ?? 0} cached of ${v?.measured ?? 0} measured, ${v?.percent ?? '0.0'}%; ${v?.unknown ?? 0} cache unavailable) · Output ${v?.output ?? 0}`,
  'tokenUsage.tokenCompositionNoCache': (v) =>
    `Input ${v?.input ?? 0} · Output ${v?.output ?? 0}`,
  'tokenUsage.unavailable': 'Usage is unavailable for this session.',
  'tokenUsage.bar.turns': (v) =>
    `${v?.count ?? 0} ${Number(v?.count) === 1 ? 'turn' : 'turns'}`,
  'tokenUsage.bar.tokens': (v) => `${v?.count ?? 0} ${v?.unit ?? 'tok'} total`,
  'tokenUsage.bar.tokenUnit': 'tok',
  'tokenUsage.bar.cacheHit': (v) => `${v?.percent ?? 0}% cached`,
  'tokenUsage.bar.detailTokens': (v) =>
    `Total ${v?.total ?? 0} · Input ${v?.input ?? 0} (cache ${v?.cached ?? 0}) · Output ${v?.output ?? 0}`,
  'tokenUsage.bar.detailBreakdown': (v) =>
    `Input ${v?.input ?? 0} (cache ${v?.cached ?? 0}) · Output ${v?.output ?? 0}`,
  'tokenUsage.bar.speedRecentEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}Recent ${v?.count ?? 0} ${Number(v?.count) === 1 ? 'main request' : 'main requests'} (incl. TTFT): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedRecentGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}Recent ${v?.count ?? 0} ${Number(v?.count) === 1 ? 'main request' : 'main requests'} (generation only): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}Model cumulative (incl. TTFT): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}Model cumulative (generation only): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedGenDetail': (v) => `Generation ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvg': (v) => `Session avg ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvgGeneration': (v) =>
    `Session avg (generation only) ${v?.speed ?? ''}`,
  'tokenUsage.history.title': 'Live history · 1 min',
  'tokenUsage.history.minutesSection': 'By minute',
  'tokenUsage.history.cache': 'Cache hit',
  'tokenUsage.history.context': 'Last input',
  'tokenUsage.history.avg': 'Avg',
  'tokenUsage.history.requests': 'Calls',
  'tokenUsage.history.errors': 'Errors',
  'tokenUsage.history.tools': 'Tools',
  'tokenUsage.history.turns': 'User turns',
  'tokenUsage.history.slow': 'Slowest',
  'tokenUsage.history.truncated': 'Older data omitted',
  'tokenUsage.history.retry': 'Retry',
  'tokenUsage.history.compression': 'Compression',
  'tokenUsage.history.modelChange': 'Model switch',
  'tokenUsage.history.jump': 'Go to turn',
};
export const TOKEN_USAGE_MESSAGES_JA: Record<string, TokenUsageMessage> = {
  'contextUsage.accessibleUsage': (v) =>
    `${v?.used} / ${v?.total} トークン使用`,
  'contextUsage.viewInConversation':
    'クリックすると会話内で内訳を表示できます。',
  'tokenUsage.total': '合計トークン数',
  'tokenUsage.avgLatency': '平均レイテンシ',
  'tokenUsage.firstToken': '最初のトークン',
  'tokenUsage.generation': '生成',
  'tokenUsage.outputSpeed': '出力速度',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''}tok/s`,
  'tokenUsage.cachedDetail': (v) =>
    `キャッシュ: ${v?.count ?? 0} (${v?.percent ?? '0.0'}%)`,
  'tokenUsage.input': '入力',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0} (キャッシュ率: ${v?.percent ?? '0.0'}%)`,
  'tokenUsage.loadError': '使用量の読み込みに失敗しました。',
  'tokenUsage.models': 'モデル別',
  'tokenUsage.noData': 'このセッションにはまだ API 呼び出しがありません。',
  'tokenUsage.open': 'セッションの使用量と時間',
  'tokenUsage.output': '合計出力',
  'tokenUsage.refresh': '更新',
  'tokenUsage.retry': '再試行',
  'tokenUsage.agents': 'エージェント別',
  'tokenUsage.mainAgent': 'メインエージェント',
  'timeline.title': '実行タイムライン',
  'timeline.start': '開始',
  'timeline.end': '終了',
  'timeline.pin': '比較用にピン留め',
  'timeline.zoom': '選択範囲にズーム',
  'timeline.reset': 'リセット',
  'timeline.selection': '選択',
  'timeline.reference': '参照',
  'timeline.elapsed': '経過時間',
  'timeline.work': '累計作業',
  'timeline.wait': '待機',
  'timeline.model': 'モデル',
  'timeline.tool': 'ツール',
  'timeline.agent': 'エージェント',
  'timeline.gap': '記録されたアクティビティはありません',
  'timeline.summary': (v) => `${v?.spans ?? 0} スパン · ${v?.duration ?? ''}`,
  'timeline.backgroundMemory': (v) =>
    `バックグラウンドメモリ · ${v?.runs ?? 0} 回の実行 · ${v?.spans ?? 0} スパン`,
  'timeline.truncated': 'タイムラインには最近の実行区間のみが表示されます。',
  'timeline.note':
    '作業時間はモデルとツールの時間を合算したもので、並列呼び出しや承認にかかる時間も含みます。明示的な待機は 1 回だけ計上され、作業時間と重なる場合があります。空白期間は不明です。',
  'tokenUsage.thoughts': '推論',
  'tokenUsage.title': '使用量と時間',
  'tokenUsage.updatedAt': (v) => `更新: ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `すべて ${v?.requests ?? 0} 件のリクエストが成功`
      : `${v?.failed} / ${v?.requests ?? 0} 件のリクエストが失敗`,
  'tokenUsage.totalTime': '合計時間',
  'tokenUsage.attributedTime': '割り当て時間',
  'tokenUsage.tokens': 'トークン',
  'tokenUsage.inputTotal': (v) => `入力: ${v?.count ?? 0}`,
  'tokenUsage.time': '時間',
  'tokenUsage.performance': 'モデル',
  'tokenUsage.timeTotal': (v) => `${v?.duration ?? ''} 合計`,
  'tokenUsage.attributedTimeTotal': (v) => `${v?.duration ?? ''} 割り当て済み`,
  'tokenUsage.tokenComposition': (v) =>
    `入力 ${v?.input ?? 0} (キャッシュ率: ${v?.percent ?? '0.0'}%) · 出力 ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) =>
    `キャッシュされていない入力: ${v?.count ?? 0}`,
  'tokenUsage.unknownCacheInput': (v) =>
    `入力（キャッシュ利用不可）: ${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `出力: ${v?.count ?? 0} (推論 ${v?.thoughts ?? 0})`,
  'tokenUsage.rowCacheRate': (v) => `キャッシュ ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · ツール ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `ツール ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) => `API · ${v?.count ?? 0} 件のリクエスト`,
  'tokenUsage.calls': (v) => `${v?.count ?? 0} 件の呼び出し`,
  'tokenUsage.unsuccessfulCount': (v) => `${v?.count ?? 0}失敗`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · 平均 ${v?.duration ?? ''} · ${v?.success ?? 0}/${v?.count ?? 0} 成功`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · ${v?.duration ?? ''} 呼び出し 1 回あたりの平均 · ${v?.success ?? 0}/${v?.count ?? 0} 成功`,
  'tokenUsage.showMore': (v) =>
    `表示 ${v?.count ?? 0} 件 · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': '表示件数を減らす',
  'tokenUsage.approvalTimeNote':
    'ツールの所要時間には承認待ちの時間が含まれます。',
  'tokenUsage.executionOnlyTimeNote':
    'ツールの所要時間は実行時間のみを計測し、承認待ちは含みません。',
  'tokenUsage.toolTimingPartialNote':
    'ツールの計測は、記録されたツール実行の一部のみを対象としています。',
  'tokenUsage.excludedTime': '除外されたツール時間',
  'tokenUsage.overlapTime': (v) => `重複: ${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) => `未割り当て: ${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote':
    '重複した時間は、ネストされたツール呼び出しや API 呼び出しにも表示されます。',
  'tokenUsage.unallocatedTimeNote':
    '未割り当ての時間には、他の項目で既にカウントされた作業や、合計に含まれていない作業が含まれる場合があります。',
  'tokenUsage.cached': 'キャッシュ',
  'tokenUsage.speedDetails': '速度のトレンド',
  'tokenUsage.cacheHit': 'キャッシュヒット',
  'tokenUsage.modelCount': (v) => `${v?.count ?? 0} 件のモデル`,
  'tokenUsage.tools': 'ツール',
  'tokenUsage.toolAverage': (v) => `平均 ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) =>
    `${v?.count ?? 0} 件のタイムアウトリクエスト`,
  'tokenUsage.trendWindow': (v) =>
    `表示中: 直近 ${Number(v?.count ?? 0).toLocaleString('en-US')} 件の観測`,
  'tokenUsage.trendTitle': '速度の推移',
  'tokenUsage.trendMode': '速度メトリクス',
  'tokenUsage.trendSeconds': '秒',
  'tokenUsage.trendRange': '最新のイベントで終わる時間範囲',
  'tokenUsage.trendAll': 'すべて',
  'tokenUsage.effective': '実効速度',
  'tokenUsage.generationSpeed': '生成速度',
  'tokenUsage.previous': '前の期間との比較',
  'tokenUsage.legacyTrend': 'レガシー: 生成のみ（≥100 ms）。',
  'tokenUsage.timingLimit': (v) =>
    `計測履歴が不完全な可能性があります (${v?.count ?? 0}/model). 比較は行われません。`,
  'tokenUsage.failureLimit': (v) =>
    `失敗履歴が不完全な可能性があります (${v?.count ?? 0}/model).`,
  'tokenUsage.trendNote': (v) =>
    `${v?.count ?? 0} ビンから最新まで · サンプルウィンドウ · × 失敗 · — データなし`,
  'tokenUsage.trendTooltipHint':
    'グラフをホバーまたはスクラブすると、バケットの詳細を確認できます。',
  'tokenUsage.trendNoSamplesInBin': 'この区間にはサンプルがありません。',
  'tokenUsage.trendFailure': (v) => `失敗 · ${v?.kind ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `最初のトークン ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `${v?.count ?? 0} 出力トークン、所要 ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''}tok/s`,
  'tokenUsage.failuresByKind': (v) => `失敗: ${v?.kinds ?? ''}`,
  'tokenUsage.unknown': '利用不可',
  'tokenUsage.apiTimeOnly': 'API 時間',
  'tokenUsage.toolTimeUnavailable':
    'このバックエンドではツール時間を取得できません。',
  'tokenUsage.allModels': 'すべてのモデル',
  'tokenUsage.otherModels': 'その他のモデル',
  'tokenUsage.otherTools': 'その他のツール',
  'tokenUsage.timelineSetupQueue': 'セットアップとキュー',
  'tokenUsage.timelineApprovalWait': '承認待ち',
  'tokenUsage.timelineModelHook': 'フック呼び出し',
  'tokenUsage.timelineModelCompression': 'コンテキスト圧縮',
  'tokenUsage.timelineChildAgent': 'サブエージェント',
  'tokenUsage.timelineWorkflow': 'ワークフロー',
  'tokenUsage.cachedDetailMeasured': (v) =>
    `キャッシュ: ${v?.count ?? 0} (${v?.percent ?? '0.0'}% / ${v?.measured ?? 0})`,
  'tokenUsage.tokenCompositionPartialCache': (v) =>
    `入力 ${v?.input ?? 0} (${v?.cached ?? 0} キャッシュ済み / ${v?.measured ?? 0} 計測済み、${v?.percent ?? '0.0'}%; ${v?.unknown ?? 0} キャッシュ利用不可) · 出力 ${v?.output ?? 0}`,
  'tokenUsage.tokenCompositionNoCache': (v) =>
    `入力 ${v?.input ?? 0} · 出力 ${v?.output ?? 0}`,
  'tokenUsage.unavailable': 'このセッションでは使用量を取得できません。',
  'tokenUsage.bar.turns': (v) =>
    `${v?.count ?? 0} ${Number(v?.count) === 1 ? 'ターン' : 'ターン'}`,
  'tokenUsage.bar.tokens': (v) => `累計 ${v?.count ?? 0} ${v?.unit ?? 'tok'}`,
  'tokenUsage.bar.tokenUnit': 'tok',
  'tokenUsage.bar.cacheHit': (v) => `キャッシュ ${v?.percent ?? 0}%`,
  'tokenUsage.bar.detailTokens': (v) =>
    `合計 ${v?.total ?? 0} · 入力 ${v?.input ?? 0} (キャッシュ ${v?.cached ?? 0}) · 出力 ${v?.output ?? 0}`,
  'tokenUsage.bar.detailBreakdown': (v) =>
    `入力 ${v?.input ?? 0} (キャッシュ ${v?.cached ?? 0}) · 出力 ${v?.output ?? 0}`,
  'tokenUsage.bar.speedRecentEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}最近 ${v?.count ?? 0} ${Number(v?.count) === 1 ? 'メインリクエスト' : 'メインリクエスト'} (TTFT を含む): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedRecentGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}最近 ${v?.count ?? 0} ${Number(v?.count) === 1 ? 'メインリクエスト' : 'メインリクエスト'} (生成のみ): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}モデル累計 (TTFT を含む): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}モデル累計 (生成のみ): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedGenDetail': (v) => `生成 ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvg': (v) => `セッション平均 ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvgGeneration': (v) =>
    `セッション平均（生成のみ） ${v?.speed ?? ''}`,
  'tokenUsage.history.title': 'ライブ履歴 · 1 分',
  'tokenUsage.history.minutesSection': '分別',
  'tokenUsage.history.cache': 'キャッシュヒット',
  'tokenUsage.history.context': '最終入力',
  'tokenUsage.history.avg': '平均',
  'tokenUsage.history.requests': '呼び出し',
  'tokenUsage.history.errors': 'エラー',
  'tokenUsage.history.tools': 'ツール',
  'tokenUsage.history.turns': 'ユーザーターン数',
  'tokenUsage.history.slow': '最も遅い',
  'tokenUsage.history.truncated': '古いデータは省略されています',
  'tokenUsage.history.retry': '再試行',
  'tokenUsage.history.compression': '圧縮',
  'tokenUsage.history.modelChange': 'モデル切り替え',
  'tokenUsage.history.jump': 'ターンへ移動',
};

export const TOKEN_USAGE_MESSAGES_ZH: Record<string, TokenUsageMessage> = {
  'contextUsage.accessibleUsage': (v) => `已用 ${v?.used} / ${v?.total} tokens`,
  'contextUsage.viewInConversation': '点击在对话中查看上下文组成。',
  'tokenUsage.total': '总 Token',
  'tokenUsage.avgLatency': '平均延迟',
  'tokenUsage.firstToken': '首 token',
  'tokenUsage.generation': '生成',
  'tokenUsage.outputSpeed': '输出速度',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} tok/s`,
  'tokenUsage.cachedDetail': (v) =>
    `缓存：${v?.count ?? 0}（${v?.percent ?? '0.0'}%）`,
  'tokenUsage.input': '输入',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0}（缓存率：${v?.percent ?? '0.0'}%）`,
  'tokenUsage.loadError': '用量加载失败。',
  'tokenUsage.models': '按模型',
  'tokenUsage.noData': '本会话还没有 API 调用。',
  'tokenUsage.open': '会话用量与耗时',
  'tokenUsage.output': '总输出',
  'tokenUsage.refresh': '刷新',
  'tokenUsage.retry': '重试',
  'tokenUsage.agents': '按agent',
  'tokenUsage.mainAgent': '主Agent',
  'timeline.title': '执行时间线',
  'timeline.start': '开始',
  'timeline.end': '结束',
  'timeline.pin': '固定为对比区间',
  'timeline.zoom': '放大选区',
  'timeline.reset': '重置',
  'timeline.selection': '选区',
  'timeline.reference': '对比区间',
  'timeline.elapsed': '经过时间',
  'timeline.work': '累计工作时间',
  'timeline.wait': '等待',
  'timeline.model': '模型',
  'timeline.tool': '工具',
  'timeline.agent': 'Agent',
  'timeline.gap': '无活动记录',
  'timeline.summary': (v) => `${v?.spans ?? 0} 个区间 · ${v?.duration ?? ''}`,
  'timeline.backgroundMemory': (v) =>
    `后台记忆整理 · ${v?.runs ?? 0} 个任务 · ${v?.spans ?? 0} 个区间`,
  'timeline.truncated': '时间线仅显示近期的执行区间。',
  'timeline.note':
    '工作时间累加模型与工具耗时，包括并行调用，可能含审批。显式等待去重计算，可与工作重叠。空档状态未知。',
  'tokenUsage.thoughts': '思考',
  'tokenUsage.title': '用量与耗时',
  'tokenUsage.updatedAt': (v) => `更新于 ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `${v?.requests ?? 0} 次请求全部成功`
      : `${v?.requests ?? 0} 次请求中 ${v?.failed} 次失败`,
  'tokenUsage.totalTime': '累计耗时',
  'tokenUsage.attributedTime': '已归类耗时',
  'tokenUsage.tokens': 'Token',
  'tokenUsage.inputTotal': (v) => `输入：${v?.count ?? 0}`,
  'tokenUsage.time': '耗时',
  'tokenUsage.performance': '模型',
  'tokenUsage.timeTotal': (v) => `累计 ${v?.duration ?? ''}`,
  'tokenUsage.attributedTimeTotal': (v) => `已归类 ${v?.duration ?? ''}`,
  'tokenUsage.tokenComposition': (v) =>
    `输入 ${v?.input ?? 0}（缓存率 ${v?.percent ?? '0.0'}%） · 输出 ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) => `未命中输入：${v?.count ?? 0}`,
  'tokenUsage.unknownCacheInput': (v) => `输入（缓存未知）：${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `输出：${v?.count ?? 0}（思考 ${v?.thoughts ?? 0}）`,
  'tokenUsage.rowCacheRate': (v) => `缓存 ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · 工具 ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `工具 ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) => `API · ${v?.count ?? 0} 次`,
  'tokenUsage.calls': (v) => `${v?.count ?? 0} 次`,
  'tokenUsage.unsuccessfulCount': (v) => `${v?.count ?? 0} 次未成功`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · 平均 ${v?.duration ?? ''} · 成功 ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · 全程平均 ${v?.duration ?? ''} · 成功 ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.showMore': (v) =>
    `显示其余 ${v?.count ?? 0} 项 · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': '收起',
  'tokenUsage.approvalTimeNote': '工具耗时包含等待审批的时间。',
  'tokenUsage.executionOnlyTimeNote':
    '工具耗时仅统计执行阶段，不含等待审批的时间。',
  'tokenUsage.toolTimingPartialNote': '工具耗时仅覆盖部分已记录的工具执行。',
  'tokenUsage.excludedTime': '未计入的工具耗时',
  'tokenUsage.overlapTime': (v) => `重叠：${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) => `未归类：${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote': '重叠耗时也记录在嵌套工具调用或 API 请求中。',
  'tokenUsage.unallocatedTimeNote':
    '未归类耗时可能包含已计入其他项目的工作，也可能包含累计耗时中没有记录的工作。',
  'tokenUsage.cached': '缓存',
  'tokenUsage.speedDetails': '速度趋势',
  'tokenUsage.cacheHit': '缓存命中',
  'tokenUsage.modelCount': (v) => `${v?.count ?? 0} 个`,
  'tokenUsage.tools': '工具',
  'tokenUsage.toolAverage': (v) => `平均 ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `${v?.count ?? 0} 次计时请求`,
  'tokenUsage.trendWindow': (v) => `仅显示最近 ${v?.count ?? 0} 次观测`,
  'tokenUsage.trendTitle': '速度趋势',
  'tokenUsage.trendMode': '速度指标',
  'tokenUsage.trendSeconds': '秒',
  'tokenUsage.trendRange': '截至最新事件的时间范围',
  'tokenUsage.trendAll': '全部',
  'tokenUsage.effective': '有效速度',
  'tokenUsage.generationSpeed': '生成速度',
  'tokenUsage.previous': '较上一时段',
  'tokenUsage.legacyTrend': '旧版仅计算生成速度（≥100 ms）。',
  'tokenUsage.timingLimit': (v) =>
    `计时可能不完整（每模型 ${v?.count ?? 0} 条），不显示环比。`,
  'tokenUsage.failureLimit': (v) =>
    `失败记录可能不完整（每模型 ${v?.count ?? 0} 条）。`,
  'tokenUsage.trendNote': (v) =>
    `${v?.count ?? 0} 段截至最新 · 样本窗口口径 · × 失败 · — 暂无样本`,
  'tokenUsage.trendTooltipHint': '悬停或拖动时间轴查看单段明细。',
  'tokenUsage.trendNoSamplesInBin': '该时段暂无样本。',
  'tokenUsage.trendFailure': (v) => `失败 · ${v?.kind ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `首 token ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `输出 ${v?.count ?? 0} token，耗时 ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} tok/s`,
  'tokenUsage.failuresByKind': (v) => `失败：${v?.kinds ?? ''}`,
  'tokenUsage.unknown': '不可用',
  'tokenUsage.apiTimeOnly': 'API 耗时',
  'tokenUsage.toolTimeUnavailable': '此后端不提供工具耗时。',
  'tokenUsage.allModels': '全部模型',
  'tokenUsage.otherModels': '其他模型',
  'tokenUsage.otherTools': '其他工具',
  'tokenUsage.timelineSetupQueue': '准备与排队',
  'tokenUsage.timelineApprovalWait': '等待审批',
  'tokenUsage.timelineModelHook': 'Hook 调用',
  'tokenUsage.timelineModelCompression': '上下文压缩',
  'tokenUsage.timelineChildAgent': '子智能体',
  'tokenUsage.timelineWorkflow': '工作流',
  'tokenUsage.cachedDetailMeasured': (v) =>
    `缓存：${v?.count ?? 0}（已统计 ${v?.measured ?? 0} 的 ${v?.percent ?? '0.0'}%）`,
  'tokenUsage.tokenCompositionPartialCache': (v) =>
    `输入 ${v?.input ?? 0}（已统计 ${v?.measured ?? 0} 中缓存 ${v?.cached ?? 0}，${v?.percent ?? '0.0'}%；${v?.unknown ?? 0} 缓存未知） · 输出 ${v?.output ?? 0}`,
  'tokenUsage.tokenCompositionNoCache': (v) =>
    `输入 ${v?.input ?? 0} · 输出 ${v?.output ?? 0}`,
  'tokenUsage.unavailable': '当前会话无法读取用量。',
  'tokenUsage.bar.turns': (v) => `${v?.count ?? 0} 轮`,
  'tokenUsage.bar.tokens': (v) => `累计 ${v?.count ?? 0} ${v?.unit ?? 'tok'}`,
  'tokenUsage.bar.tokenUnit': 'tok',
  'tokenUsage.bar.cacheHit': (v) => `缓存 ${v?.percent ?? 0}%`,
  'tokenUsage.bar.detailTokens': (v) =>
    `总计 ${v?.total ?? 0} · 输入 ${v?.input ?? 0}（缓存 ${v?.cached ?? 0}） · 输出 ${v?.output ?? 0}`,
  'tokenUsage.bar.detailBreakdown': (v) =>
    `输入 ${v?.input ?? 0}（缓存 ${v?.cached ?? 0}） · 输出 ${v?.output ?? 0}`,
  'tokenUsage.bar.speedRecentEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}最近 ${v?.count ?? 0} 次主对话有效速度（含首 token）：${v?.speed ?? ''}`,
  'tokenUsage.bar.speedRecentGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}最近 ${v?.count ?? 0} 次主对话生成速度（不含首 token）：${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}该模型累计有效速度（含首 token）：${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}该模型累计生成速度（不含首 token）：${v?.speed ?? ''}`,
  'tokenUsage.bar.speedGenDetail': (v) => `纯生成 ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvg': (v) => `会话均值 ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvgGeneration': (v) =>
    `会话均值（纯生成） ${v?.speed ?? ''}`,
  'tokenUsage.history.title': '实时历史 · 分钟',
  'tokenUsage.history.minutesSection': '按分钟',
  'tokenUsage.history.cache': '缓存命中',
  'tokenUsage.history.context': '末次输入',
  'tokenUsage.history.avg': '平均',
  'tokenUsage.history.requests': '请求',
  'tokenUsage.history.errors': '失败',
  'tokenUsage.history.tools': '工具',
  'tokenUsage.history.turns': '用户轮次',
  'tokenUsage.history.slow': '最慢',
  'tokenUsage.history.truncated': '较早数据已截断',
  'tokenUsage.history.retry': '重试',
  'tokenUsage.history.compression': '压缩',
  'tokenUsage.history.modelChange': '模型切换',
  'tokenUsage.history.jump': '跳转到轮次',
};

export const TOKEN_USAGE_MESSAGES_RU: Record<string, TokenUsageMessage> = {
  'contextUsage.accessibleUsage': (v) =>
    `Использовано ${v?.used} из ${v?.total} ${ruTokenCount(v?.total)}`,
  'contextUsage.viewInConversation':
    'Нажмите, чтобы открыть разбивку в разговоре.',
  'timeline.title': 'Хронология выполнения',
  'timeline.start': 'Начало',
  'timeline.end': 'Конец',
  'timeline.pin': 'Закрепить для сравнения',
  'timeline.zoom': 'Увеличить выделение',
  'timeline.reset': 'Сбросить',
  'timeline.selection': 'Выделение',
  'timeline.reference': 'Для сравнения',
  'timeline.elapsed': 'Прошло',
  'timeline.work': 'Суммарное время работы',
  'timeline.wait': 'Ожидание',
  'timeline.model': 'Модель',
  'timeline.tool': 'Инструмент',
  'timeline.agent': 'Агент',
  'timeline.gap': 'Нет записей',
  'timeline.summary': (v) => `${v?.spans ?? 0} отрезков · ${v?.duration ?? ''}`,
  'timeline.backgroundMemory': (v) =>
    `Фоновая память · ${v?.runs ?? 0} задач · ${v?.spans ?? 0} отрезков`,
  'timeline.truncated': 'Показаны только недавние интервалы выполнения.',
  'timeline.note':
    'Работа суммирует время моделей и инструментов, включая параллельные вызовы и возможные согласования. Явное ожидание учитывается один раз и может совпадать с работой. Пробелы означают отсутствие данных.',
  'tokenUsage.total': 'Всего токенов',
  'tokenUsage.avgLatency': 'Средняя задержка',
  'tokenUsage.firstToken': 'Первый токен',
  'tokenUsage.generation': 'Генерация',
  'tokenUsage.outputSpeed': 'Скорость вывода',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} ток/с`,
  'tokenUsage.cachedDetail': (v) =>
    `Кэш: ${v?.count ?? 0} (${v?.percent ?? '0.0'}%)`,
  'tokenUsage.input': 'Ввод',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0} (доля кэша: ${v?.percent ?? '0.0'}%)`,
  'tokenUsage.loadError': 'Не удалось загрузить расход.',
  'tokenUsage.models': 'По моделям',
  'tokenUsage.noData': 'В этой сессии ещё не было вызовов API.',
  'tokenUsage.open': 'Расход и время сессии',
  'tokenUsage.output': 'Всего вывода',
  'tokenUsage.refresh': 'Обновить',
  'tokenUsage.retry': 'Повторить',
  'tokenUsage.agents': 'По агентам',
  'tokenUsage.mainAgent': 'Основной Agent',
  'tokenUsage.thoughts': 'Рассуждение',
  'tokenUsage.title': 'Расход и время',
  'tokenUsage.updatedAt': (v) => `Обновлено ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `Все ${v?.requests ?? 0} ${ruPlural(v?.requests, 'запрос успешен', 'запроса успешны', 'запросов успешны')}`
      : `${v?.failed} из ${v?.requests ?? 0} ${ruPlural(v?.requests, 'запроса', 'запросов', 'запросов')} не удались`,
  'tokenUsage.totalTime': 'Общее время',
  'tokenUsage.attributedTime': 'Учтённое время',
  'tokenUsage.tokens': 'Токены',
  'tokenUsage.inputTotal': (v) => `Ввод: ${v?.count ?? 0}`,
  'tokenUsage.time': 'Время',
  'tokenUsage.performance': 'Модели',
  'tokenUsage.timeTotal': (v) => `всего ${v?.duration ?? ''}`,
  'tokenUsage.attributedTimeTotal': (v) => `учтено ${v?.duration ?? ''}`,
  'tokenUsage.tokenComposition': (v) =>
    `Ввод ${v?.input ?? 0} (доля кэша: ${v?.percent ?? '0.0'}%) · Вывод ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) => `Ввод без кэша: ${v?.count ?? 0}`,
  'tokenUsage.unknownCacheInput': (v) =>
    `Ввод (кэш недоступен): ${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `Вывод: ${v?.count ?? 0} (рассуждение ${v?.thoughts ?? 0})`,
  'tokenUsage.rowCacheRate': (v) => `кэш ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · Инструменты ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `Инструменты ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) =>
    `API · ${v?.count ?? 0} ${ruPlural(v?.count, 'запрос', 'запроса', 'запросов')}`,
  'tokenUsage.calls': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'вызов', 'вызова', 'вызовов')}`,
  'tokenUsage.unsuccessfulCount': (v) => `безуспешно: ${v?.count ?? 0}`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · в среднем ${v?.duration ?? ''} · успешно ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · в среднем ${v?.duration ?? ''} за полный вызов · успешно ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.showMore': (v) =>
    `Показать ещё ${v?.count ?? 0} · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': 'Свернуть',
  'tokenUsage.approvalTimeNote':
    'Время инструментов включает ожидание подтверждения.',
  'tokenUsage.executionOnlyTimeNote':
    'Время инструментов учитывает только выполнение и не включает ожидание подтверждения.',
  'tokenUsage.toolTimingPartialNote':
    'Время инструментов охватывает только часть записанных запусков.',
  'tokenUsage.excludedTime': 'Время инструментов вне итога',
  'tokenUsage.overlapTime': (v) => `Пересечение: ${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) => `Не распределено: ${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote':
    'Пересекающееся время также учтено во вложенных вызовах инструментов или API.',
  'tokenUsage.unallocatedTimeNote':
    'Нераспределённое время может включать операции, уже учтённые в других строках, или операции, отсутствующие в итоге.',
  'tokenUsage.cached': 'Кэш',
  'tokenUsage.speedDetails': 'Динамика скорости',
  'tokenUsage.cacheHit': 'Попадания в кэш',
  'tokenUsage.modelCount': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'модель', 'модели', 'моделей')}`,
  'tokenUsage.tools': 'Инструменты',
  'tokenUsage.toolAverage': (v) => `в среднем ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `запросов с замером: ${v?.count ?? 0}`,
  'tokenUsage.trendWindow': (v) =>
    `показаны последние ${v?.count ?? 0} ${ruPlural(v?.count, 'наблюдение', 'наблюдения', 'наблюдений')}`,
  'tokenUsage.trendTitle': 'Скорость во времени',
  'tokenUsage.trendMode': 'Показатель скорости',
  'tokenUsage.trendSeconds': 'секунды',
  'tokenUsage.trendRange': 'Интервал до последнего события',
  'tokenUsage.trendAll': 'Все',
  'tokenUsage.effective': 'Эффективная скорость',
  'tokenUsage.generationSpeed': 'Скорость генерации',
  'tokenUsage.previous': 'К предыдущему периоду',
  'tokenUsage.legacyTrend': 'Старая версия: только генерация (≥100 мс).',
  'tokenUsage.timingLimit': (v) =>
    `Замеры могут быть неполными (${v?.count ?? 0} на модель). Без сравнения.`,
  'tokenUsage.failureLimit': (v) =>
    `Ошибки могут быть неполными (${v?.count ?? 0} на модель).`,
  'tokenUsage.trendNote': (v) =>
    `${v?.count ?? 0} интервалов · окно замеров · × ошибка · — нет данных`,
  'tokenUsage.trendTooltipHint':
    'Наведите или перетащите для просмотра интервала.',
  'tokenUsage.trendNoSamplesInBin': 'В этом интервале нет замеров.',
  'tokenUsage.trendFailure': (v) => `Ошибка · ${v?.kind ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `Первый токен ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `${v?.count ?? 0} выходных токенов за ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} ток/с`,
  'tokenUsage.failuresByKind': (v) => `Ошибки: ${v?.kinds ?? ''}`,
  'tokenUsage.unknown': 'Недоступно',
  'tokenUsage.apiTimeOnly': 'Время API',
  'tokenUsage.toolTimeUnavailable':
    'Время инструментов для этого бэкенда недоступно.',
  'tokenUsage.allModels': 'Все модели',
  'tokenUsage.otherModels': 'Другие модели',
  'tokenUsage.otherTools': 'Другие инструменты',
  'tokenUsage.timelineSetupQueue': 'Подготовка и очередь',
  'tokenUsage.timelineApprovalWait': 'Ожидание подтверждения',
  'tokenUsage.timelineModelHook': 'Вызов хука',
  'tokenUsage.timelineModelCompression': 'Сжатие контекста',
  'tokenUsage.timelineChildAgent': 'Субагент',
  'tokenUsage.timelineWorkflow': 'Рабочий процесс',
  'tokenUsage.cachedDetailMeasured': (v) =>
    `Кэш: ${v?.count ?? 0} (${v?.percent ?? '0.0'}% из ${v?.measured ?? 0})`,
  'tokenUsage.tokenCompositionPartialCache': (v) =>
    `Ввод ${v?.input ?? 0} (кэш ${v?.cached ?? 0} из ${v?.measured ?? 0} измеренных, ${v?.percent ?? '0.0'}%; ${v?.unknown ?? 0} — кэш недоступен) · Вывод ${v?.output ?? 0}`,
  'tokenUsage.tokenCompositionNoCache': (v) =>
    `Ввод ${v?.input ?? 0} · Вывод ${v?.output ?? 0}`,
  'tokenUsage.unavailable': 'Расход для этой сессии недоступен.',
  'tokenUsage.bar.turns': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'ход', 'хода', 'ходов')}`,
  'tokenUsage.bar.tokens': (v) => `Всего ${v?.count ?? 0} ${v?.unit ?? 'ток'}`,
  'tokenUsage.bar.tokenUnit': 'ток',
  'tokenUsage.bar.cacheHit': (v) => `Кэш ${v?.percent ?? 0}%`,
  'tokenUsage.bar.detailTokens': (v) =>
    `Всего ${v?.total ?? 0} · Ввод ${v?.input ?? 0} (кэш ${v?.cached ?? 0}) · Вывод ${v?.output ?? 0}`,
  'tokenUsage.bar.detailBreakdown': (v) =>
    `Ввод ${v?.input ?? 0} (кэш ${v?.cached ?? 0}) · Вывод ${v?.output ?? 0}`,
  'tokenUsage.bar.speedRecentEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}${ruLatest(v?.count)} ${v?.count ?? 0} ${ruMainRequests(v?.count)} (с учётом TTFT): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedRecentGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}${ruLatest(v?.count)} ${v?.count ?? 0} ${ruMainRequests(v?.count)} (только генерация): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}Накопленная скорость модели (с учётом TTFT): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}Накопленная скорость модели (только генерация): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedGenDetail': (v) => `Генерация ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvg': (v) =>
    `Среднее за сессию ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvgGeneration': (v) =>
    `Среднее за сессию (только генерация) ${v?.speed ?? ''}`,
  'tokenUsage.history.title': 'История в реальном времени · 1 мин',
  'tokenUsage.history.minutesSection': 'По минутам',
  'tokenUsage.history.cache': 'Попадания в кэш',
  'tokenUsage.history.context': 'Последний ввод',
  'tokenUsage.history.avg': 'Сред.',
  'tokenUsage.history.requests': 'Запросы',
  'tokenUsage.history.errors': 'Ошибки',
  'tokenUsage.history.tools': 'Инструменты',
  'tokenUsage.history.turns': 'Ходы',
  'tokenUsage.history.slow': 'Самый долгий',
  'tokenUsage.history.truncated': 'Ранние данные опущены',
  'tokenUsage.history.retry': 'Повтор',
  'tokenUsage.history.compression': 'Сжатие',
  'tokenUsage.history.modelChange': 'Смена модели',
  'tokenUsage.history.jump': 'Перейти к ходу',
};

export const TOKEN_USAGE_MESSAGES_AR: Record<string, TokenUsageMessage> = {
  'contextUsage.accessibleUsage': (v) =>
    `تم استخدام ${v?.['used'] ?? 0} من أصل ${v?.['total'] ?? 0} رمز`,
  'contextUsage.viewInConversation': 'انقر لعرض التفصيل في المحادثة.',
  'timeline.title': 'المخطط الزمني للتنفيذ',
  'timeline.start': 'البداية',
  'timeline.end': 'النهاية',
  'timeline.pin': 'تثبيت للمقارنة',
  'timeline.zoom': 'تكبير التحديد',
  'timeline.reset': 'إعادة ضبط',
  'timeline.selection': 'التحديد',
  'timeline.reference': 'المرجع',
  'timeline.elapsed': 'الوقت المنقضي',
  'timeline.work': 'وقت العمل التراكمي',
  'timeline.wait': 'الانتظار',
  'timeline.model': 'النموذج',
  'timeline.tool': 'الأداة',
  'timeline.agent': 'الوكيل',
  'timeline.gap': 'لا نشاط مسجل',
  'timeline.summary': (v) => `${v?.spans ?? 0} مقاطع · ${v?.duration ?? ''}`,
  'timeline.backgroundMemory': (v) =>
    `ذاكرة الخلفية · ${v?.runs ?? 0} مهام · ${v?.spans ?? 0} مقاطع`,
  'timeline.truncated': 'يعرض المخطط الزمني فترات التنفيذ الأخيرة فقط.',
  'timeline.note':
    'يجمع وقت العمل أوقات النماذج والأدوات بما فيها الاستدعاءات المتوازية وقد يشمل الموافقات. يحسب الانتظار الصريح مرة واحدة وقد يتداخل مع العمل. الفجوات مجهولة.',
  'tokenUsage.total': 'إجمالي الرموز',
  'tokenUsage.avgLatency': 'متوسط الكمون',
  'tokenUsage.firstToken': 'أول رمز',
  'tokenUsage.generation': 'التوليد',
  'tokenUsage.outputSpeed': 'سرعة الإخراج',
  'tokenUsage.tokensPerSecond': (v) => `${v?.rate ?? ''} رمز/ث`,
  'tokenUsage.cachedDetail': (v) =>
    `الذاكرة المؤقتة: ${v?.count ?? 0} (${v?.percent ?? '0.0'}%)`,
  'tokenUsage.input': 'الإدخال',
  'tokenUsage.inputWithCacheRate': (v) =>
    `${v?.count ?? 0} (نسبة التخزين المؤقت: ${v?.percent ?? '0.0'}%)`,
  'tokenUsage.loadError': 'تعذّر تحميل بيانات الاستخدام.',
  'tokenUsage.models': 'حسب النموذج',
  'tokenUsage.noData': 'لا توجد استدعاءات API في هذه الجلسة بعد.',
  'tokenUsage.open': 'استخدام الجلسة ووقتها',
  'tokenUsage.output': 'إجمالي الإخراج',
  'tokenUsage.refresh': 'تحديث',
  'tokenUsage.retry': 'إعادة المحاولة',
  'tokenUsage.agents': 'حسب الوكيل',
  'tokenUsage.mainAgent': 'الوكيل الرئيسي',
  'tokenUsage.thoughts': 'الاستدلال',
  'tokenUsage.title': 'الاستخدام والوقت',
  'tokenUsage.updatedAt': (v) => `تم التحديث ${v?.time ?? ''}`,
  'tokenUsage.successDetail': (v) =>
    String(v?.failed ?? '0') === '0'
      ? `نجحت جميع الطلبات البالغة ${v?.requests ?? 0}`
      : `فشل ${v?.failed} من أصل ${v?.requests ?? 0} طلبات`,
  'tokenUsage.totalTime': 'إجمالي الوقت',
  'tokenUsage.attributedTime': 'الوقت المحتسب',
  'tokenUsage.tokens': 'الرموز',
  'tokenUsage.inputTotal': (v) => `الإدخال: ${v?.count ?? 0}`,
  'tokenUsage.time': 'الوقت',
  'tokenUsage.performance': 'النماذج',
  'tokenUsage.timeTotal': (v) => `الإجمالي ${v?.duration ?? ''}`,
  'tokenUsage.attributedTimeTotal': (v) => `الوقت المحتسب ${v?.duration ?? ''}`,
  'tokenUsage.tokenComposition': (v) =>
    `الإدخال ${v?.input ?? 0} (نسبة التخزين المؤقت: ${v?.percent ?? '0.0'}%) · الإخراج ${v?.output ?? 0}`,
  'tokenUsage.uncachedDetail': (v) =>
    `الإدخال غير المخزّن مؤقتاً: ${v?.count ?? 0}`,
  'tokenUsage.unknownCacheInput': (v) =>
    `الإدخال (التخزين المؤقت غير متاح): ${v?.count ?? 0}`,
  'tokenUsage.outputDetail': (v) =>
    `الإخراج: ${v?.count ?? 0} (الاستدلال ${v?.thoughts ?? 0})`,
  'tokenUsage.rowCacheRate': (v) => `تخزين مؤقت ${v?.percent ?? '0.0'}%`,
  'tokenUsage.timeComposition': (v) =>
    `API ${v?.api ?? '0.0'}% · الأدوات ${v?.tools ?? '0.0'}%`,
  'tokenUsage.apiTime': (v) =>
    `API ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.toolTime': (v) =>
    `الأدوات ${v?.duration ?? ''} · ${v?.percent ?? '0.0'}%`,
  'tokenUsage.apiRequests': (v) => `API · عدد الطلبات ${v?.count ?? 0}`,
  'tokenUsage.calls': (v) => `عدد الاستدعاءات ${v?.count ?? 0}`,
  'tokenUsage.unsuccessfulCount': (v) =>
    `الاستدعاءات غير الناجحة ${v?.count ?? 0}`,
  'tokenUsage.toolDetail': (v) =>
    `${v?.name ?? ''} · المتوسط ${v?.duration ?? ''} · نجح ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.fullToolDetail': (v) =>
    `${v?.name ?? ''} · متوسط مدة الاستدعاء الكامل ${v?.duration ?? ''} · نجح ${v?.success ?? 0}/${v?.count ?? 0}`,
  'tokenUsage.showMore': (v) =>
    `عرض ${v?.count ?? 0} إضافية · ${v?.duration ?? ''}`,
  'tokenUsage.showFewer': 'عرض أقل',
  'tokenUsage.approvalTimeNote':
    'تشمل مدة استدعاء الأدوات وقت انتظار الموافقة.',
  'tokenUsage.executionOnlyTimeNote':
    'تقيس مدد الأدوات وقت التنفيذ فقط ولا تشمل وقت انتظار الموافقة.',
  'tokenUsage.toolTimingPartialNote':
    'يغطي توقيت الأدوات جزءاً فقط من عمليات تنفيذ الأدوات المسجّلة.',
  'tokenUsage.excludedTime': 'الوقت المستبعد من حساب الأدوات',
  'tokenUsage.overlapTime': (v) => `الوقت المتداخل: ${v?.duration ?? ''}`,
  'tokenUsage.unallocatedTime': (v) =>
    `الوقت غير المنسوب: ${v?.duration ?? ''}`,
  'tokenUsage.overlapTimeNote':
    'يظهر الوقت المتداخل أيضاً ضمن استدعاءات الأدوات المتداخلة أو طلبات API.',
  'tokenUsage.unallocatedTimeNote':
    'قد يتضمن الوقت غير المنسوب عملاً احتُسب في موضع آخر أو لم يُحتسب في الإجمالي.',
  'tokenUsage.cached': 'الذاكرة المؤقتة',
  'tokenUsage.speedDetails': 'اتجاه السرعة',
  'tokenUsage.cacheHit': 'نسبة التخزين المؤقت',
  'tokenUsage.modelCount': (v) => `عدد النماذج ${v?.count ?? 0}`,
  'tokenUsage.tools': 'الأدوات',
  'tokenUsage.toolAverage': (v) => `المتوسط ${v?.duration ?? ''}`,
  'tokenUsage.timedRequests': (v) => `طلبات مسجّلة المدة: ${v?.count ?? 0}`,
  'tokenUsage.trendWindow': (v) => `يعرض آخر ${v?.count ?? 0} مشاهدة`,
  'tokenUsage.trendTitle': 'السرعة عبر الزمن',
  'tokenUsage.trendMode': 'مقياس السرعة',
  'tokenUsage.trendSeconds': 'ثوانٍ',
  'tokenUsage.trendRange': 'الفترة حتى آخر حدث',
  'tokenUsage.trendAll': 'الكل',
  'tokenUsage.effective': 'السرعة الفعلية',
  'tokenUsage.generationSpeed': 'سرعة التوليد',
  'tokenUsage.previous': 'مقارنة بالفترة السابقة',
  'tokenUsage.legacyTrend': 'الإصدار القديم: التوليد فقط (≥100 مللي ثانية).',
  'tokenUsage.timingLimit': (v) =>
    `قد تنقص القياسات (${v?.count ?? 0} لكل نموذج). لا مقارنة.`,
  'tokenUsage.failureLimit': (v) =>
    `قد تنقص الأخطاء (${v?.count ?? 0} لكل نموذج).`,
  'tokenUsage.trendNote': (v) =>
    `${v?.count ?? 0} فترة · نافذة العينات · × فشل · — لا بيانات`,
  'tokenUsage.trendTooltipHint': 'مرّر أو اسحب المخطط لمعاينة الفترة.',
  'tokenUsage.trendNoSamplesInBin': 'لا توجد عينات في هذه الفترة.',
  'tokenUsage.trendFailure': (v) => `فشل · ${v?.kind ?? ''}`,
  'tokenUsage.trendTtftOnly': (v) => `أول رمز ${v?.ttft ?? ''}`,
  'tokenUsage.trendOutput': (v) =>
    `${v?.count ?? 0} رمز إخراج خلال ${v?.duration ?? ''}`,
  'tokenUsage.speedSpread': (v) =>
    `p50 ${v?.p50 ?? ''} · p10–p90 ${v?.p10 ?? ''}–${v?.p90 ?? ''} رمز/ث`,
  'tokenUsage.failuresByKind': (v) => `فشل: ${v?.kinds ?? ''}`,
  'tokenUsage.unknown': 'غير متوفر',
  'tokenUsage.apiTimeOnly': 'وقت API',
  'tokenUsage.toolTimeUnavailable': 'وقت الأدوات غير متوفر من هذا الخادم.',
  'tokenUsage.allModels': 'جميع النماذج',
  'tokenUsage.otherModels': 'نماذج أخرى',
  'tokenUsage.otherTools': 'أدوات أخرى',
  'tokenUsage.timelineSetupQueue': 'التهيئة والانتظار',
  'tokenUsage.timelineApprovalWait': 'انتظار الموافقة',
  'tokenUsage.timelineModelHook': 'استدعاء Hook',
  'tokenUsage.timelineModelCompression': 'ضغط السياق',
  'tokenUsage.timelineChildAgent': 'وكيل فرعي',
  'tokenUsage.timelineWorkflow': 'سير العمل',
  'tokenUsage.cachedDetailMeasured': (v) =>
    `التخزين المؤقت: ${v?.count ?? 0} (${v?.percent ?? '0.0'}% من ${v?.measured ?? 0})`,
  'tokenUsage.tokenCompositionPartialCache': (v) =>
    `الإدخال ${v?.input ?? 0} (تخزين مؤقت ${v?.cached ?? 0} من ${v?.measured ?? 0} مُقاسة، ${v?.percent ?? '0.0'}%؛ ${v?.unknown ?? 0} غير متاح) · الإخراج ${v?.output ?? 0}`,
  'tokenUsage.tokenCompositionNoCache': (v) =>
    `الإدخال ${v?.input ?? 0} · الإخراج ${v?.output ?? 0}`,
  'tokenUsage.unavailable': 'بيانات الاستخدام غير متوفرة لهذه الجلسة.',
  'tokenUsage.bar.turns': (v) => {
    const count = v?.count ?? 0;
    return arPlural(
      count,
      '0 جولات',
      'جولة واحدة',
      'جولتان',
      `${count} جولات`,
      `${count} جولة`,
      `${count} جولة`,
    );
  },
  'tokenUsage.bar.tokens': (v) =>
    `الإجمالي ${v?.count ?? 0} ${v?.unit ?? 'رمز'}`,
  'tokenUsage.bar.tokenUnit': 'رمز',
  'tokenUsage.bar.cacheHit': (v) => `المخزّن مؤقتًا ${v?.percent ?? 0}%`,
  'tokenUsage.bar.detailTokens': (v) =>
    `الإجمالي ${v?.total ?? 0} · الإدخال ${v?.input ?? 0} (الذاكرة المؤقتة ${v?.cached ?? 0}) · الإخراج ${v?.output ?? 0}`,
  'tokenUsage.bar.detailBreakdown': (v) =>
    `الإدخال ${v?.input ?? 0} (الذاكرة المؤقتة ${v?.cached ?? 0}) · الإخراج ${v?.output ?? 0}`,
  'tokenUsage.bar.speedRecentEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}آخر ${arMainRequests(v?.count)} (شامل أول رمز): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedRecentGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}آخر ${arMainRequests(v?.count)} (التوليد فقط): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelEffective': (v) =>
    `${v?.model ? `${v.model} · ` : ''}السرعة التراكمية للنموذج (شامل أول رمز): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedModelGeneration': (v) =>
    `${v?.model ? `${v.model} · ` : ''}السرعة التراكمية للنموذج (التوليد فقط): ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedGenDetail': (v) => `التوليد ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvg': (v) => `متوسط الجلسة ${v?.speed ?? ''}`,
  'tokenUsage.bar.speedSessionAvgGeneration': (v) =>
    `متوسط الجلسة (التوليد فقط) ${v?.speed ?? ''}`,
  'tokenUsage.history.title': 'السجل المباشر · دقيقة',
  'tokenUsage.history.minutesSection': 'حسب الدقيقة',
  'tokenUsage.history.cache': 'إصابة التخزين المؤقت',
  'tokenUsage.history.context': 'آخر إدخال',
  'tokenUsage.history.avg': 'المتوسط',
  'tokenUsage.history.requests': 'الطلبات',
  'tokenUsage.history.errors': 'الأخطاء',
  'tokenUsage.history.tools': 'الأدوات',
  'tokenUsage.history.turns': 'جولات المستخدم',
  'tokenUsage.history.slow': 'الأبطأ',
  'tokenUsage.history.truncated': 'تم حذف البيانات الأقدم',
  'tokenUsage.history.retry': 'إعادة محاولة',
  'tokenUsage.history.compression': 'ضغط السياق',
  'tokenUsage.history.modelChange': 'تبديل النموذج',
  'tokenUsage.history.jump': 'الانتقال إلى الجولة',
};
