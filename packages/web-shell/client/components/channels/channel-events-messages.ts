/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ruPlural } from '../../utils/plural.js';

type ChannelEventsMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const CHANNEL_EVENTS_MESSAGES_EN: Record<string, ChannelEventsMessage> =
  {
    'channelEvents.title': 'Channel events',
    'channelEvents.subtitle':
      'What each Channel did: what it accepted or skipped, what it published, how its tasks moved, and how its polls went.',
    'channelEvents.refresh': 'Refresh',
    'channelEvents.filterChannel': 'Channel',
    'channelEvents.allChannels': 'All channels',
    'channelEvents.filterType': 'Type',
    'channelEvents.filterResult': 'Result',
    'channelEvents.result.all': 'All results',
    'channelEvents.result.failed': 'Failed',
    'channelEvents.result.filtered': 'Filtered',
    'channelEvents.result.pending': 'Pending',
    'channelEvents.result.success': 'Successful',
    'channelEvents.window': (v) =>
      `Result filters apply only to loaded events (up to ${v?.limit ?? 0}).`,
    'channelEvents.noMatch': 'No matching results in the loaded events.',
    'channelEvents.truncatedEmpty': 'No events in this loaded window.',
    'channelEvents.hint.sender':
      'Compare the sender ID with the channel’s sender allowlist.',
    'channelEvents.hint.groupSender':
      'Compare the sender ID with the group or repository member allowlist.',
    'channelEvents.hint.senderPolicy':
      'Check the channel’s sender policy and allowlist.',
    'channelEvents.hint.group':
      'Check whether the group is on the channel’s allowlist.',
    'channelEvents.hint.policy':
      'Check the channel’s group and direct-message policies.',
    'channelEvents.hint.bindings':
      'Check the daemon’s PR bindings, session access, and worker credentials.',
    'channelEvents.hint.pairing':
      'Review the pairing request in channel settings.',
    'channelEvents.hint.pairingPolicy':
      'Check the channel’s group pairing policy; approve the group in channel settings or mention the bot to start pairing.',
    'channelEvents.hint.preflight':
      'Check the channel’s sender allowlist, group policy, and message routes.',
    'channelEvents.hint.mention': 'Mention the bot to trigger a reply.',
    'channelEvents.hint.boundWatch':
      'Make sure the bound review/verify session holds an active watch on this PR.',
    'channelEvents.hint.boundTargets':
      'Check the PR’s bound sessions, roles, action templates, active watches, and author exclusions.',
    'channelEvents.hint.commentWatch':
      'If a bound session authored this comment, this skip is expected; otherwise check the PR’s bound sessions and PR comment watch settings.',
    'channelEvents.hint.route':
      'Check the channel’s configured message routes.',
    'channelEvents.hint.github':
      'Check GitHub API limits, repository permissions, and the channel’s local state files.',
    'channelEvents.hint.localState':
      'Check the daemon’s disk space and the channel’s local state files.',
    'channelEvents.hint.deadLetter':
      'Check the bound session, recent delivery errors, and the channel’s dead-letter log.',
    'channelEvents.hint.budget':
      'Wait for the GitHub API quota to reset, then check the next poll.',
    'channelEvents.hint.cursorAgedOut':
      'Poll this repository more frequently or reduce its backlog so events are drained before the cursor ages out.',
    'channelEvents.hint.repoFailed':
      'Check the repository’s access, configuration, and error details.',
    'channelEvents.hint.ambiguous':
      'Check the destination for a reply before retrying.',
    'channelEvents.typeAll': 'All',
    'channelEvents.type.inbound': 'Inbound',
    'channelEvents.type.outbound': 'Outbound',
    'channelEvents.type.task': 'Task',
    'channelEvents.type.poll': 'Poll',
    'channelEvents.outcome.accepted': 'Accepted',
    'channelEvents.outcome.skipped': 'Skipped',
    'channelEvents.outcome.posted': 'Posted',
    'channelEvents.outcome.suppressed': 'Suppressed',
    'channelEvents.outcome.posting': 'Posting',
    'channelEvents.outcome.failed': 'Failed',
    'channelEvents.outcome.failed_ambiguous': 'Failed (may have posted)',
    'channelEvents.outcome.repo_failed': 'Repository poll failed',
    'channelEvents.outcome.cursor_aged_out': 'Cursor expired',
    'channelEvents.outcome.ok': 'OK',
    'channelEvents.outcome.degraded': 'Degraded',
    'channelEvents.outcome.recovered': 'Recovered',
    'channelEvents.outcome.running': 'Running',
    'channelEvents.outcome.delivered': 'Delivered',
    'channelEvents.outcome.retired': 'Retired',
    'channelEvents.outcome.reply_pending': 'Reply pending',
    'channelEvents.outcome.cancelled': 'Cancelled',
    'channelEvents.emptyTitle': 'No events yet',
    'channelEvents.emptyDescription':
      'Events appear as soon as a Channel polls, receives a message, or publishes a reply.',
    'channelEvents.errorTitle': 'Could not load Channel events',
    'channelEvents.channelsErrorTitle': 'Could not load the Channel list',
    'channelEvents.unavailable':
      'Channel events need Channel management in this workspace.',
    'channelEvents.truncated': 'Older events are not shown.',
    'channelEvents.loading': 'Loading events…',
    'channelEvents.duration': (v) => `${v?.ms ?? 0} ms`,
    'channelEvents.notifications': (v) =>
      `${v?.count ?? 0} notification${v?.count === 1 ? '' : 's'}`,
    'channelEvents.moreFiltered': (v) =>
      `${v?.count ?? 0} more filtered this poll`,
    'channelEvents.session': (v) => `session ${v?.id ?? ''}`,
    // The streak counts binding scans, not polls: a gone-session retry
    // refreshes the bindings again inside the same poll, so one poll can
    // advance it more than once.
    'channelEvents.streak': (v) =>
      `${v?.count ?? 0} consecutive binding scan${v?.count === 1 ? '' : 's'}`,
    'channelEvents.sessions': (v) =>
      `${v?.count ?? 0} session${v?.count === 1 ? '' : 's'} listed`,
    // Both numbers, not just the reason: 199/200 is a near-boundary trip on a
    // shared token while 12/200 means mentions are about to starve, and the
    // reserve confirms what is actually in force after an operator edits it.
    'channelEvents.budget': (v) =>
      `budget ${v?.remaining ?? 0} remaining, reserve ${v?.reserve ?? 0}`,
    'channelEvents.openTarget': (v) => `Open ${v?.target ?? ''} on GitHub`,
    'channelEvents.openSession': 'Open session',
    'channelEvents.copySenderId': 'Copy sender ID',
    'channelEvents.senderIdCopied': 'Sender ID copied',
  };
export const CHANNEL_EVENTS_MESSAGES_JA: Record<string, ChannelEventsMessage> =
  {
    'channelEvents.title': 'チャンネルイベント',
    'channelEvents.subtitle':
      '各チャネルの動作: 受け付けた項目やスキップした項目、公開した内容、タスクの進み具合、ポーリングの結果。',
    'channelEvents.refresh': '更新',
    'channelEvents.filterChannel': 'チャンネル',
    'channelEvents.allChannels': 'すべてのチャンネル',
    'channelEvents.filterType': '種類',
    'channelEvents.filterResult': '結果',
    'channelEvents.result.all': 'すべての結果',
    'channelEvents.result.failed': '失敗',
    'channelEvents.result.filtered': '除外',
    'channelEvents.result.pending': '処理待ち',
    'channelEvents.result.success': '成功',
    'channelEvents.window': (v) =>
      `結果の絞り込みは読み込み済みのイベント（最大 ${v?.limit ?? 0} 件）のみが対象です。`,
    'channelEvents.noMatch':
      '読み込み済みのイベントに一致する結果はありません。',
    'channelEvents.truncatedEmpty':
      '今回読み込まれた範囲にはイベントがありません。',
    'channelEvents.hint.sender':
      '送信者 ID をチャンネルの送信者許可リストと照合してください。',
    'channelEvents.hint.groupSender':
      '送信者 ID をグループまたはリポジトリのメンバー許可リストと照合してください。',
    'channelEvents.hint.senderPolicy':
      'チャンネルの送信者ポリシーと許可リストを確認してください。',
    'channelEvents.hint.group':
      'グループがチャンネルの許可リストにあるか確認してください。',
    'channelEvents.hint.policy':
      'チャンネルのグループポリシーとダイレクトメッセージポリシーを確認してください。',
    'channelEvents.hint.bindings':
      'デーモンの PR バインディング、セッションへのアクセス、ワーカーの認証情報を確認してください。',
    'channelEvents.hint.pairing':
      'チャンネル設定でペアリング要求を確認してください。',
    'channelEvents.hint.pairingPolicy':
      'チャンネルのグループペアリングポリシーを確認し、チャンネル設定でグループを承認するか、ボットにメンションしてペアリングを開始してください。',
    'channelEvents.hint.preflight':
      'チャンネルの送信者許可リスト、グループポリシー、メッセージルートを確認してください。',
    'channelEvents.hint.mention':
      'ボットにメンションして返信を求めてください。',
    'channelEvents.hint.boundWatch':
      'バインドされた review/verify セッションがこの PR をアクティブに監視しているか確認してください。',
    'channelEvents.hint.boundTargets':
      'この PR のバインドセッション、ロール、アクションテンプレート、アクティブな監視、作成者の除外を確認してください。',
    'channelEvents.hint.commentWatch':
      'コメントがバインドセッション自身によるものであれば、このスキップは想定どおりです。そうでない場合は、この PR のバインドセッションと PR コメント監視の設定を確認してください。',
    'channelEvents.hint.route':
      'チャンネルに設定されたメッセージルートを確認してください。',
    'channelEvents.hint.github':
      'GitHub API の制限、リポジトリの権限、チャンネルのローカル状態ファイルを確認してください。',
    'channelEvents.hint.localState':
      'デーモンのディスク容量とチャンネルのローカル状態ファイルを確認してください。',
    'channelEvents.hint.deadLetter':
      'バインドセッション、最近の配信エラー、チャンネルのデッドレターログを確認してください。',
    'channelEvents.hint.budget':
      'GitHub API の制限がリセットされたら、次のポーリング結果を確認してください。',
    'channelEvents.hint.cursorAgedOut':
      'カーソルが期限切れになる前にイベントを処理できるよう、このリポジトリのポーリング間隔を短くするか滞留を減らしてください。',
    'channelEvents.hint.repoFailed':
      'リポジトリのアクセス権限、設定、エラー詳細を確認してください。',
    'channelEvents.hint.ambiguous':
      '再試行する前に送信先に返信があるか確認してください。',
    'channelEvents.typeAll': 'すべて',
    'channelEvents.type.inbound': '受信',
    'channelEvents.type.outbound': '送信',
    'channelEvents.type.task': 'タスク',
    'channelEvents.type.poll': 'ポーリング',
    'channelEvents.outcome.accepted': '受理済み',
    'channelEvents.outcome.skipped': 'スキップ済み',
    'channelEvents.outcome.posted': '投稿済み',
    'channelEvents.outcome.suppressed': '抑制済み',
    'channelEvents.outcome.posting': '投稿中',
    'channelEvents.outcome.failed': '失敗',
    'channelEvents.outcome.failed_ambiguous':
      '失敗 (投稿された可能性があります)',
    'channelEvents.outcome.repo_failed': 'リポジトリのポーリング失敗',
    'channelEvents.outcome.cursor_aged_out': 'カーソルが期限切れ',
    'channelEvents.outcome.ok': 'OK',
    'channelEvents.outcome.degraded': '機能低下',
    'channelEvents.outcome.recovered': '復旧済み',
    'channelEvents.outcome.running': '実行中',
    'channelEvents.outcome.delivered': '配信済み',
    'channelEvents.outcome.retired': '廃止済み',
    'channelEvents.outcome.reply_pending': '返信保留中',
    'channelEvents.outcome.cancelled': 'キャンセル済み',
    'channelEvents.emptyTitle': 'イベントはまだありません',
    'channelEvents.emptyDescription':
      'チャンネルがポーリング、メッセージ受信、または返信の公開を行うと、すぐにイベントが表示されます。',
    'channelEvents.errorTitle': 'Channel のイベントを読み込めませんでした',
    'channelEvents.channelsErrorTitle': 'チャンネル一覧を読み込めませんでした',
    'channelEvents.unavailable':
      'チャンネルイベントには、このワークスペースでのチャンネル管理が必要です。',
    'channelEvents.truncated': '古いイベントは表示されません。',
    'channelEvents.loading': 'イベントを読み込み中…',
    'channelEvents.duration': (v) => `${v?.ms ?? 0} ms`,
    'channelEvents.notifications': (v) => `${v?.count ?? 0} 件の通知`,
    'channelEvents.moreFiltered': (v) =>
      `${v?.count ?? 0} 件を今回のポーリングで除外`,
    'channelEvents.session': (v) => `セッション ${v?.id ?? ''}`,
    'channelEvents.streak': (v) =>
      `${v?.count ?? 0} 回の連続バインディングスキャン`,
    'channelEvents.sessions': (v) =>
      `${v?.count ?? 0} 件のセッションを一覧表示`,
    'channelEvents.budget': (v) =>
      `予算 ${v?.remaining ?? 0} 残り、予備 ${v?.reserve ?? 0}`,
    'channelEvents.openTarget': (v) => `開く ${v?.target ?? ''} 件 (GitHub)`,
    'channelEvents.openSession': 'セッションを開く',
    'channelEvents.copySenderId': '送信者 ID をコピー',
    'channelEvents.senderIdCopied': '送信者 ID をコピーしました',
  };

export const CHANNEL_EVENTS_MESSAGES_ZH: Record<string, ChannelEventsMessage> =
  {
    'channelEvents.title': '频道事件',
    'channelEvents.subtitle':
      '每个频道做了什么：接收或跳过了什么、发表了什么、入站任务如何流转、轮询是否正常。',
    'channelEvents.refresh': '刷新',
    'channelEvents.filterChannel': '频道',
    'channelEvents.allChannels': '全部频道',
    'channelEvents.filterType': '类型',
    'channelEvents.filterResult': '结果',
    'channelEvents.result.all': '全部结果',
    'channelEvents.result.failed': '失败',
    'channelEvents.result.filtered': '被过滤',
    'channelEvents.result.pending': '待处理',
    'channelEvents.result.success': '成功',
    'channelEvents.window': (v) =>
      `结果筛选仅限本次加载的事件（最多 ${v?.limit ?? 0} 条）。`,
    'channelEvents.noMatch': '本次加载的事件中没有匹配的结果。',
    'channelEvents.truncatedEmpty': '本次加载窗口中没有事件。',
    'channelEvents.hint.sender': '请对照频道的发信人白名单核对发信人 ID。',
    'channelEvents.hint.groupSender':
      '请对照群组或仓库的成员白名单核对发信人 ID。',
    'channelEvents.hint.senderPolicy': '请检查频道的发信人策略和白名单。',
    'channelEvents.hint.group': '请检查该群组是否在频道白名单中。',
    'channelEvents.hint.policy': '请检查频道的群组和私聊策略。',
    'channelEvents.hint.bindings':
      '请检查守护进程的 PR 绑定、会话访问权限及 Worker 凭据。',
    'channelEvents.hint.pairing': '请在频道设置中查看配对请求。',
    'channelEvents.hint.pairingPolicy':
      '请检查频道的群组配对策略；在频道设置中批准该群组，或 @ 机器人发起配对。',
    'channelEvents.hint.preflight':
      '请检查频道的发信人白名单、群组策略和消息路由。',
    'channelEvents.hint.mention': '请 @ 机器人以触发回复。',
    'channelEvents.hint.boundWatch':
      '请确认绑定的 review/verify 会话对该 PR 持有活跃监视。',
    'channelEvents.hint.boundTargets':
      '请检查该 PR 的绑定会话、角色、动作模板、活跃监视和作者排除设置。',
    'channelEvents.hint.commentWatch':
      '若评论由绑定会话自身发表，此跳过属于预期；否则请检查该 PR 的绑定会话和 PR 评论监视设置。',
    'channelEvents.hint.route': '请检查频道配置的消息路由。',
    'channelEvents.hint.github':
      '请检查 GitHub API 限额、仓库访问权限及频道本地状态文件。',
    'channelEvents.hint.localState':
      '请检查守护进程的磁盘空间和频道的本地状态文件。',
    'channelEvents.hint.deadLetter':
      '请检查绑定会话、最近的投递错误和频道的死信日志。',
    'channelEvents.hint.budget':
      '请等待 GitHub API 配额重置，再查看下一次轮询结果。',
    'channelEvents.hint.cursorAgedOut':
      '请缩短该仓库的轮询间隔或减少积压，确保在游标过期前处理完事件。',
    'channelEvents.hint.repoFailed': '请检查该仓库的访问权限、配置和错误详情。',
    'channelEvents.hint.ambiguous': '重试前请先检查目标位置是否已有回复。',
    'channelEvents.typeAll': '全部',
    'channelEvents.type.inbound': '入站',
    'channelEvents.type.outbound': '出站',
    'channelEvents.type.task': '任务',
    'channelEvents.type.poll': '轮询',
    'channelEvents.outcome.accepted': '已接收',
    'channelEvents.outcome.skipped': '已跳过',
    'channelEvents.outcome.posted': '已发表',
    'channelEvents.outcome.suppressed': '已抑制',
    'channelEvents.outcome.posting': '发表中',
    'channelEvents.outcome.failed': '失败',
    'channelEvents.outcome.failed_ambiguous': '失败（可能已发表）',
    'channelEvents.outcome.repo_failed': '仓库轮询失败',
    'channelEvents.outcome.cursor_aged_out': '游标已过期',
    'channelEvents.outcome.ok': '正常',
    'channelEvents.outcome.degraded': '降级',
    'channelEvents.outcome.recovered': '已恢复',
    'channelEvents.outcome.running': '执行中',
    'channelEvents.outcome.delivered': '已投递',
    'channelEvents.outcome.retired': '已终止',
    'channelEvents.outcome.reply_pending': '等待发表',
    'channelEvents.outcome.cancelled': '已取消',
    'channelEvents.emptyTitle': '还没有事件',
    'channelEvents.emptyDescription':
      '频道轮询、收到消息或发表回复后，事件会出现在这里。',
    'channelEvents.errorTitle': '无法加载频道事件',
    'channelEvents.channelsErrorTitle': '无法加载频道列表',
    'channelEvents.unavailable': '当前工作区未启用频道管理，无法查看频道事件。',
    'channelEvents.truncated': '更早的事件未显示。',
    'channelEvents.loading': '正在加载事件…',
    'channelEvents.duration': (v) => `${v?.ms ?? 0} 毫秒`,
    'channelEvents.notifications': (v) => `${v?.count ?? 0} 条通知`,
    'channelEvents.moreFiltered': (v) => `本轮另有 ${v?.count ?? 0} 条被过滤`,
    'channelEvents.session': (v) => `会话 ${v?.id ?? ''}`,
    'channelEvents.streak': (v) => `连续 ${v?.count ?? 0} 次绑定扫描`,
    'channelEvents.sessions': (v) => `列出 ${v?.count ?? 0} 个会话`,
    'channelEvents.budget': (v) =>
      `预算剩余 ${v?.remaining ?? 0}，预留 ${v?.reserve ?? 0}`,
    'channelEvents.openTarget': (v) => `在 GitHub 上打开 ${v?.target ?? ''}`,
    'channelEvents.openSession': '打开会话',
    'channelEvents.copySenderId': '复制发信人 ID',
    'channelEvents.senderIdCopied': '已复制发信人 ID',
  };

export const CHANNEL_EVENTS_MESSAGES_RU: Record<string, ChannelEventsMessage> =
  {
    'channelEvents.title': 'События Channel',
    'channelEvents.subtitle':
      'Что сделал каждый Channel: что принял или пропустил, что опубликовал, как двигались его задачи и как прошли опросы.',
    'channelEvents.refresh': 'Обновить',
    'channelEvents.filterChannel': 'Channel',
    'channelEvents.allChannels': 'Все каналы',
    'channelEvents.filterType': 'Тип',
    'channelEvents.filterResult': 'Результат',
    'channelEvents.result.all': 'Все результаты',
    'channelEvents.result.failed': 'Ошибка',
    'channelEvents.result.filtered': 'Отфильтровано',
    'channelEvents.result.pending': 'В ожидании',
    'channelEvents.result.success': 'Успешно',
    'channelEvents.window': (v) =>
      `Фильтр результатов применяется только к загруженным событиям (до ${v?.limit ?? 0}).`,
    'channelEvents.noMatch':
      'Среди загруженных событий нет подходящих результатов.',
    'channelEvents.truncatedEmpty': 'В загруженном окне событий нет.',
    'channelEvents.hint.sender':
      'Сверьте ID отправителя со списком разрешённых отправителей канала.',
    'channelEvents.hint.groupSender':
      'Сверьте ID отправителя со списком разрешённых участников группы или репозитория.',
    'channelEvents.hint.senderPolicy':
      'Проверьте политику отправителей и список разрешённых отправителей канала.',
    'channelEvents.hint.group':
      'Проверьте, есть ли группа в списке разрешённых групп канала.',
    'channelEvents.hint.policy':
      'Проверьте политики групп и личных сообщений канала.',
    'channelEvents.hint.bindings':
      'Проверьте привязки PR, доступ к сессиям и учётные данные воркера в daemon.',
    'channelEvents.hint.pairing':
      'Проверьте запрос на сопряжение в настройках канала.',
    'channelEvents.hint.pairingPolicy':
      'Проверьте политику группового сопряжения канала; подтвердите группу в настройках канала или упомяните бота, чтобы начать сопряжение.',
    'channelEvents.hint.preflight':
      'Проверьте список разрешённых отправителей, политику групп и маршруты сообщений канала.',
    'channelEvents.hint.mention': 'Упомяните бота, чтобы получить ответ.',
    'channelEvents.hint.boundWatch':
      'Убедитесь, что привязанная сессия review/verify активно наблюдает за этим PR.',
    'channelEvents.hint.boundTargets':
      'Проверьте привязанные сессии PR, их роли, шаблоны действий, активные наблюдения и исключения авторов.',
    'channelEvents.hint.commentWatch':
      'Если комментарий опубликован самой привязанной сессией, этот пропуск ожидаем; иначе проверьте привязанные сессии PR и настройки наблюдения за комментариями PR.',
    'channelEvents.hint.route':
      'Проверьте настроенные маршруты сообщений канала.',
    'channelEvents.hint.github':
      'Проверьте лимиты GitHub API, права доступа к репозиторию и локальные файлы состояния канала.',
    'channelEvents.hint.localState':
      'Проверьте свободное место на диске daemon и локальные файлы состояния канала.',
    'channelEvents.hint.deadLetter':
      'Проверьте привязанную сессию, недавние ошибки доставки и журнал dead-letter канала.',
    'channelEvents.hint.budget':
      'Дождитесь обновления квоты GitHub API и проверьте следующий опрос.',
    'channelEvents.hint.cursorAgedOut':
      'Сократите интервал опроса этого репозитория или уменьшите накопившийся объём, чтобы обрабатывать события до устаревания курсора.',
    'channelEvents.hint.repoFailed':
      'Проверьте доступ к репозиторию, его конфигурацию и сведения об ошибке.',
    'channelEvents.hint.ambiguous':
      'Перед повторной попыткой проверьте, опубликован ли ответ.',
    'channelEvents.typeAll': 'Все',
    'channelEvents.type.inbound': 'Входящие',
    'channelEvents.type.outbound': 'Исходящие',
    'channelEvents.type.task': 'Задача',
    'channelEvents.type.poll': 'Опрос',
    'channelEvents.outcome.accepted': 'Принято',
    'channelEvents.outcome.skipped': 'Пропущено',
    'channelEvents.outcome.posted': 'Опубликовано',
    'channelEvents.outcome.suppressed': 'Подавлено',
    'channelEvents.outcome.posting': 'Публикация',
    'channelEvents.outcome.failed': 'Ошибка',
    'channelEvents.outcome.failed_ambiguous':
      'Ошибка (возможно, уже опубликовано)',
    'channelEvents.outcome.repo_failed': 'Ошибка опроса репозитория',
    'channelEvents.outcome.cursor_aged_out': 'Курсор устарел',
    'channelEvents.outcome.ok': 'OK',
    'channelEvents.outcome.degraded': 'С ограничениями',
    'channelEvents.outcome.recovered': 'Восстановлено',
    'channelEvents.outcome.running': 'Выполняется',
    'channelEvents.outcome.delivered': 'Доставлено',
    'channelEvents.outcome.retired': 'Снято',
    'channelEvents.outcome.reply_pending': 'Ответ ожидает',
    'channelEvents.outcome.cancelled': 'Отменено',
    'channelEvents.emptyTitle': 'Событий пока нет',
    'channelEvents.emptyDescription':
      'События появляются, как только Channel опрашивает, получает сообщение или публикует ответ.',
    'channelEvents.errorTitle': 'Не удалось загрузить события Channel',
    'channelEvents.channelsErrorTitle': 'Не удалось загрузить список каналов',
    'channelEvents.unavailable':
      'События Channel требуют управления Channel в этой рабочей области.',
    'channelEvents.truncated': 'Более ранние события не показаны.',
    'channelEvents.loading': 'Загрузка событий…',
    'channelEvents.duration': (v) => `${v?.ms ?? 0} мс`,
    'channelEvents.notifications': (v) =>
      `${v?.count ?? 0} ${ruPlural(v?.count, 'уведомление', 'уведомления', 'уведомлений')}`,
    'channelEvents.moreFiltered': (v) =>
      `ещё ${v?.count ?? 0} отфильтровано в этом опросе`,
    'channelEvents.session': (v) => `сессия ${v?.id ?? ''}`,
    'channelEvents.streak': (v) =>
      `${v?.count ?? 0} ${ruPlural(v?.count, 'последовательное сканирование привязок', 'последовательных сканирования привязок', 'последовательных сканирований привязок')}`,
    'channelEvents.sessions': (v) =>
      `${v?.count ?? 0} ${ruPlural(v?.count, 'сессия в списке', 'сессии в списке', 'сессий в списке')}`,
    'channelEvents.budget': (v) =>
      `бюджет: осталось ${v?.remaining ?? 0}, резерв ${v?.reserve ?? 0}`,
    'channelEvents.openTarget': (v) => `Открыть ${v?.target ?? ''} на GitHub`,
    'channelEvents.openSession': 'Открыть сессию',
    'channelEvents.copySenderId': 'Скопировать ID отправителя',
    'channelEvents.senderIdCopied': 'ID отправителя скопирован',
  };
