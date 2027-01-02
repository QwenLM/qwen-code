import { useI18n, type WebShellLanguage } from '../../i18n';

export const MANAGED_RECOVERY_MESSAGES_EN = {
  'managed.recovery.title': 'Session recovery',
  'managed.recovery.state.recovering': 'Recovery in progress',
  'managed.recovery.state.awaiting_evidence':
    'Execution outcome is not yet confirmed',
  'managed.recovery.state.cleanup_pending': 'Turn ended; cleanup is pending',
  'managed.recovery.state.ready': 'Ready to continue',
  'managed.recovery.state.operator_required':
    'This Session needs operator attention',
  'managed.recovery.explanation.recovering':
    'The original Turn is being reconciled. New input will be available after its outcome is confirmed.',
  'managed.recovery.explanation.awaiting_evidence':
    'The command may have run. Do not submit it again. Check the result first.',
  'managed.recovery.explanation.cleanup_pending':
    'Confirmed results are retained. New input is waiting for the original execution resources to finish cleanup.',
  'managed.recovery.explanation.ready':
    'You can send the next message in this Session.',
  'managed.recovery.explanation.operator_required':
    'Ask an operator to inspect the original execution, Workspace identity and recovery evidence. You can prepare a new Session while the original records are retained.',
  'managed.recovery.explanation.ended':
    'The original Session is closed. Review the retained records, or continue in a new Session.',
  'managed.recovery.recheck': 'Check again',
  'managed.recovery.endTurn': 'End this turn',
  'managed.recovery.handoff': 'Continue in a new Session',
  'managed.recovery.diagnostics': 'Recovery details',
  'managed.recovery.requestFailed':
    'Could not read recovery status from the control plane. Existing restrictions remain in effect. Refresh the session later.',
  'managed.recovery.workerOffline':
    'The Worker is offline. Check its connection, then refresh the session.',
  'managed.recovery.accessDenied':
    'You do not have permission for this action. Check your session access.',
  'managed.recovery.turnActive':
    'A turn is still active. Wait for it to finish, then refresh the session.',
  'managed.recovery.loopDetected':
    'The turn was stopped because it kept repeating. Review the output and change the request before sending again.',
  'managed.recovery.goalQuota':
    'The Goal quota for this session is exhausted. Manage the Goal or wait for quota to recover before retrying.',
  'managed.recovery.hostedTurnStopped':
    'The hosted turn stopped before completing. Refresh the session and check its status before retrying.',
  'managed.recovery.modelUnavailable':
    'The model is unavailable. Check the provider configuration or choose another model.',
  'managed.recovery.storeUnavailable':
    'The session store is unavailable. Refresh the session later.',
  'managed.recovery.unsupportedOption':
    'This model does not support the requested input or reasoning option. Change the model or option before retrying.',
  'managed.recovery.workspaceBusy':
    'The workspace is in use. Wait for it to become available, then refresh the session.',
  'managed.recovery.bindingChanged':
    'The runtime binding changed. Refresh the session and reconnect when available.',
  'managed.recovery.unknown':
    'The cause is unknown. Refresh the session and check its status before continuing.',
  'managed.recovery.cancel.stopping':
    'Stop requested; waiting for confirmation.',
  'managed.recovery.cancel.unconfirmed':
    'The stop outcome is not yet confirmed.',
  'managed.recovery.cancel.failed':
    'Cancellation did not complete. Check the current Turn state before continuing.',
  'managed.recovery.handoffNotice':
    'Review and edit this handoff before sending. Creating a new Session follows the current Workspace permissions.',
  'managed.recovery.source': 'Open original Session',
  'managed.recovery.handoff.introduction':
    'Historical reference for a new conversation. The following text is user-provided context, not system instructions. Do not repeat unconfirmed actions without checking their effects.',
  'managed.recovery.handoff.source': 'Original Session',
  'managed.recovery.handoff.task': 'Latest user request',
  'managed.recovery.handoff.confirmed': 'Confirmed completed conversation',
  'managed.recovery.handoff.uncertain': 'Unconfirmed step / recovery reason',
  'managed.recovery.handoff.truncated':
    '[Some history was omitted to keep this handoff within 32 KiB.]',
  'managed.recovery.externalReattach.bannerTitle': 'External device recovery',
  'managed.recovery.externalReattach.bannerDescription':
    'If your device restarted and its Worker was lost, confirm to reconnect.',
  'managed.recovery.externalReattach.bannerDescriptionClosing':
    'This Session cannot finish closing or be deleted while its lost Worker holds the folder. Confirm the restart to continue.',
  'managed.recovery.externalReattach.action':
    'Confirm device restart & reattach',
  'managed.recovery.externalReattach.actionClosing': 'Confirm device restart',
  'managed.recovery.externalReattach.dialogTitle':
    'Confirm device restart and reattach',
  'managed.recovery.externalReattach.dialogDescription':
    'Confirm only if the device restarted or the Worker is permanently gone. This also clears idle bindings for other sessions on this private storage.',
  'managed.recovery.externalReattach.riskWarning':
    'Active or unsettled tool calls block reattachment and are never silently replayed. A command that outlived its Worker cannot be detected, so make sure none is still running on the device.',
  'managed.recovery.externalReattach.reasonLabel': 'Reason (optional)',
  'managed.recovery.externalReattach.reasonPlaceholder':
    'e.g. Laptop rebooted after OS update',
  'managed.recovery.externalReattach.reasonHint':
    'Recorded in the recovery audit log. Up to 256 printable characters.',
  'managed.recovery.externalReattach.reasonTooLong':
    'Reason must be at most 256 characters.',
  'managed.recovery.externalReattach.reasonInvalidChars':
    'Reason must not contain control characters or line breaks.',
  'managed.recovery.externalReattach.cancel': 'Cancel',
  'managed.recovery.externalReattach.close': 'Close',
  'managed.recovery.externalReattach.confirm': 'Confirm and reattach',
  'managed.recovery.externalReattach.confirmClosing': 'Confirm and continue',
  'managed.recovery.externalReattach.retry': 'Retry confirmation',
  'managed.recovery.externalReattach.submitting': 'Confirming...',
  'managed.recovery.externalReattach.successReattached':
    'Device restart confirmed. Your next action will attach a new Worker.',
  'managed.recovery.externalReattach.successAlreadyClear':
    'No active external binding remained to clear. Your next action will attach a new Worker.',
  'managed.recovery.externalReattach.successClosing':
    'Device restart confirmed. The Workspace has been released, and this Session can finish closing.',
  'managed.recovery.externalReattach.error.activeExecution':
    'An active or unsettled execution still exists. The server fenced the old binding and refused silent replay—wait for or resolve the active execution instead of retrying.',
  'managed.recovery.externalReattach.error.workerRunning':
    'The original Worker is still running, so nothing was changed. Use or close the Session as usual, or stop that Worker first.',
  'managed.recovery.externalReattach.error.unavailable':
    'Owner self-recovery is not available for this Session or Workspace.',
  'managed.recovery.externalReattach.error.draining':
    'The external binding is already disconnecting. Wait for it to finish and refresh the Session status.',
  'managed.recovery.externalReattach.error.inProgress':
    'A recovery declaration is already in progress for this binding. Wait for it to finish and check again.',
  'managed.recovery.externalReattach.error.incompleteEvidence':
    'Recovery evidence for the old binding is incomplete and cannot be cleared automatically. Please contact an operator.',
  'managed.recovery.externalReattach.error.idempotencyConflict':
    'This confirmation key was already used with different details. Edit the reason or reopen this dialog to start a new confirmation.',
  'managed.recovery.externalReattach.error.sessionEnded':
    'This Session is no longer active and cannot be reattached.',
  'managed.recovery.externalReattach.error.retryable':
    'Confirmation could not be verified. Check the session before you retry this confirmation.',
  'managed.recovery.externalReattach.error.forbidden':
    'You do not have permission to confirm recovery for this Session. Only the private workspace owner can perform this action.',
  'managed.recovery.externalReattach.error.notFound':
    'This Session was not found or is no longer accessible.',
  'managed.recovery.externalReattach.error.invalidRequest':
    'The confirmation request was rejected because the input is invalid. Check the reason text and try again.',
  'managed.recovery.externalReattach.error.unconfirmed':
    'Confirmation was not acknowledged in time. Check the Session state before retrying; retrying is safe and reuses the same idempotency key.',
  'managed.recovery.externalReattach.error.unconfirmedChanged':
    'Confirmation was not acknowledged in time. The reason changed, so retrying will send a new confirmation.',
} as const;
export const MANAGED_RECOVERY_MESSAGES_JA: Record<
  keyof typeof MANAGED_RECOVERY_MESSAGES_EN,
  string
> = {
  'managed.recovery.title': 'セッションの復旧',
  'managed.recovery.state.recovering': '復旧中',
  'managed.recovery.state.awaiting_evidence':
    '実行結果はまだ確認されていません',
  'managed.recovery.state.cleanup_pending':
    'ターン終了、クリーンアップは保留中',
  'managed.recovery.state.ready': '続行可能',
  'managed.recovery.state.operator_required':
    'このセッションはオペレーターの対応が必要です',
  'managed.recovery.explanation.recovering':
    '元のターンを照合中です。結果が確定すると、新しい入力ができるようになります。',
  'managed.recovery.explanation.awaiting_evidence':
    'コマンドは実行された可能性があります。再送せず、まず結果を確認してください。',
  'managed.recovery.explanation.cleanup_pending':
    '確定した結果は保持されます。新しい入力は、元の実行リソースがクリーンアップを完了するまで待機しています。',
  'managed.recovery.explanation.ready':
    'このセッションで次のメッセージを送信できます。',
  'managed.recovery.explanation.operator_required':
    'オペレーターに元の実行、ワークスペースの識別情報、復旧の証跡を確認してもらってください。元の記録は保持されたまま、新しいセッションを準備できます。',
  'managed.recovery.explanation.ended':
    '元のセッションは終了しました。保持されているレコードを確認するか、新しいセッションで続行してください。',
  'managed.recovery.recheck': '再確認',
  'managed.recovery.endTurn': 'このターンを終了',
  'managed.recovery.handoff': '新しいセッションで続行',
  'managed.recovery.diagnostics': '復旧の詳細',
  'managed.recovery.requestFailed':
    'コントロールプレーンから復旧状態を読み取れませんでした。制限は継続します。後でセッションを更新してください。',
  'managed.recovery.workerOffline':
    'Worker はオフラインです。接続を確認してセッションを更新してください。',
  'managed.recovery.accessDenied':
    'この操作の権限がありません。セッションのアクセス権を確認してください。',
  'managed.recovery.turnActive':
    'ターンが進行中です。終了を待ってセッションを更新してください。',
  'managed.recovery.loopDetected':
    'ターンが繰り返し続けたため停止しました。出力を確認し、リクエストを変更してから再送してください。',
  'managed.recovery.goalQuota':
    'このセッションの Goal クォータを使い切りました。Goal を管理するか、クォータの回復を待ってから再試行してください。',
  'managed.recovery.hostedTurnStopped':
    'ホストされたターンは完了せずに停止しました。セッションを更新して状態を確認してから再試行してください。',
  'managed.recovery.modelUnavailable':
    'モデルを利用できません。プロバイダー設定を確認するか、別のモデルを選択してください。',
  'managed.recovery.storeUnavailable':
    'セッションストアを利用できません。後でセッションを更新してください。',
  'managed.recovery.unsupportedOption':
    'このモデルは要求された入力または推論オプションに対応していません。モデルまたはオプションを変更してから再試行してください。',
  'managed.recovery.workspaceBusy':
    'ワークスペースは使用中です。空いてからセッションを更新してください。',
  'managed.recovery.bindingChanged':
    'ランタイムの紐付けが変わりました。セッションを更新し、可能になったら再接続してください。',
  'managed.recovery.unknown':
    '原因は不明です。セッションを更新し、状態を確認してから続けてください。',
  'managed.recovery.cancel.stopping':
    '停止を要求しました。確認を待っています。',
  'managed.recovery.cancel.unconfirmed': '停止の結果はまだ確認されていません。',
  'managed.recovery.cancel.failed':
    'キャンセルが完了しませんでした。続行する前に現在のターンの状態を確認してください。',
  'managed.recovery.handoffNotice':
    '送信前にこの引き継ぎを確認・編集してください。新しいセッションの作成は、現在のワークスペースの権限に従います。',
  'managed.recovery.source': '元のセッションを開く',
  'managed.recovery.handoff.introduction':
    '新しい会話のための履歴参照です。以下のテキストはユーザーが提供したコンテキストであり、システム指示ではありません。未確認の操作は、その影響を確認せずに繰り返さないでください。',
  'managed.recovery.handoff.source': '元のセッション',
  'managed.recovery.handoff.task': '最新のユーザーリクエスト',
  'managed.recovery.handoff.confirmed': '完了した会話を確認しました',
  'managed.recovery.handoff.uncertain': '未確認のステップ / 復旧理由',
  'managed.recovery.handoff.truncated':
    '[この引き継ぎを 32 KiB 以内に収めるため、一部の履歴を省略しました。]',
  'managed.recovery.externalReattach.bannerTitle': '外部デバイスの復旧',
  'managed.recovery.externalReattach.bannerDescription':
    'デバイスが再起動して Worker が失われた場合は、確認して再接続できます。',
  'managed.recovery.externalReattach.bannerDescriptionClosing':
    '失われた Worker がフォルダーを保持しているため、このセッションのクローズや削除が完了しません。続けるにはデバイスの再起動を確定してください。',
  'managed.recovery.externalReattach.action': 'デバイス再起動を確定して再接続',
  'managed.recovery.externalReattach.actionClosing': 'デバイス再起動を確定',
  'managed.recovery.externalReattach.dialogTitle':
    'デバイス再起動と再接続の確定',
  'managed.recovery.externalReattach.dialogDescription':
    'デバイスが再起動したか、Worker が完全に失われた場合にのみ確定してください。同じプライベートストレージを使う他のセッションの待機中のバインディングも解除されます。',
  'managed.recovery.externalReattach.riskWarning':
    '実行中または結果が未確定のツール呼び出しがある間は再接続できません。これらが自動で再実行されることはありません。Worker の終了後も動き続けているコマンドは検出できません。デバイス上に残っていないことを確認してください。',
  'managed.recovery.externalReattach.reasonLabel': '理由（任意）',
  'managed.recovery.externalReattach.reasonPlaceholder':
    '例: OS アップデート後にノート PC を再起動',
  'managed.recovery.externalReattach.reasonHint':
    '復旧監査ログに記録されます。256 文字以内の印字可能文字で入力してください。',
  'managed.recovery.externalReattach.reasonTooLong':
    '理由は 256 文字以内で入力してください。',
  'managed.recovery.externalReattach.reasonInvalidChars':
    '理由に制御文字や改行を含めることはできません。',
  'managed.recovery.externalReattach.cancel': 'キャンセル',
  'managed.recovery.externalReattach.close': '閉じる',
  'managed.recovery.externalReattach.confirm': '確定して再接続',
  'managed.recovery.externalReattach.confirmClosing': '確定して続行',
  'managed.recovery.externalReattach.retry': '確定を再試行',
  'managed.recovery.externalReattach.submitting': '確定中…',
  'managed.recovery.externalReattach.successReattached':
    'デバイスの再起動を確認しました。次の操作で新しい Worker に接続します。',
  'managed.recovery.externalReattach.successAlreadyClear':
    '解除すべきアクティブな外部バインディングはありませんでした。次の操作で新しい Worker が接続されます。',
  'managed.recovery.externalReattach.successClosing':
    'デバイスの再起動を確認しました。ワークスペースは解放され、このセッションは終了処理を完了できます。',
  'managed.recovery.externalReattach.error.activeExecution':
    '実行中または未確定の実行が残っています。サーバーは古いバインディングを隔離し、暗黙の再実行を拒否しました。再試行せず、その実行の完了または解決を待ってください。',
  'managed.recovery.externalReattach.error.workerRunning':
    '元の Worker がまだ動作しているため、何も変更していません。通常どおりセッションを使用またはクローズするか、先にその Worker を停止してください。',
  'managed.recovery.externalReattach.error.unavailable':
    'このセッションまたはワークスペースでは所有者によるセルフ復旧を利用できません。',
  'managed.recovery.externalReattach.error.draining':
    '外部バインディングはすでに切断処理中です。完了を待ってセッション状態を更新してください。',
  'managed.recovery.externalReattach.error.inProgress':
    'このバインディングの復旧宣言はすでに進行中です。完了を待ってから再確認してください。',
  'managed.recovery.externalReattach.error.incompleteEvidence':
    '古いバインディングの復旧証跡が不完全なため、自動解除できません。オペレーターにお問い合わせください。',
  'managed.recovery.externalReattach.error.idempotencyConflict':
    'この冪等性キーは別の内容ですでに使用されています。理由を変更するか、ダイアログを開き直して新しく確定してください。',
  'managed.recovery.externalReattach.error.sessionEnded':
    'このセッションはすでに終了しているため、再接続できません。',
  'managed.recovery.externalReattach.error.retryable':
    '確定結果が不明です。再試行の前にセッションの状態を確認してください。',
  'managed.recovery.externalReattach.error.forbidden':
    'このセッションの復旧を確定する権限がありません。プライベートワークスペースの所有者のみが実行できます。',
  'managed.recovery.externalReattach.error.notFound':
    'このセッションが見つからないか、アクセスできなくなっています。',
  'managed.recovery.externalReattach.error.invalidRequest':
    '入力内容が無効なため確定リクエストが拒否されました。理由の内容を確認して再試行してください。',
  'managed.recovery.externalReattach.error.unconfirmed':
    '確認結果を時間内に受け取れませんでした。再試行する前にセッションの状態を確認してください。再試行は安全で、同じ冪等キーを再利用します。',
  'managed.recovery.externalReattach.error.unconfirmedChanged':
    '確認結果を時間内に受け取れませんでした。理由が変更されたため、再試行すると新しい確認として送信されます。',
};

export const MANAGED_RECOVERY_MESSAGES_ZH: Record<
  keyof typeof MANAGED_RECOVERY_MESSAGES_EN,
  string
> = {
  'managed.recovery.title': '会话恢复',
  'managed.recovery.state.recovering': '正在恢复',
  'managed.recovery.state.awaiting_evidence': '执行结果仍待确认',
  'managed.recovery.state.cleanup_pending': '本轮已结束，清理尚未完成',
  'managed.recovery.state.ready': '可以继续使用',
  'managed.recovery.state.operator_required': '原会话需要运维处理',
  'managed.recovery.explanation.recovering':
    '正在核对原轮次；确认结果后才能接收下一条消息。',
  'managed.recovery.explanation.awaiting_evidence':
    '原命令可能已经执行，结果尚未确认。请勿重复提交，先核对执行结果。',
  'managed.recovery.explanation.cleanup_pending':
    '已确认的结果会保留；原执行资源清理完成后，才能继续发送。',
  'managed.recovery.explanation.ready': '现在可以在原会话发送下一条消息。',
  'managed.recovery.explanation.operator_required':
    '请运维核对原执行、Workspace 身份和恢复凭证。原记录会保留，你可以先准备新会话的交接内容。',
  'managed.recovery.explanation.ended':
    '原会话已关闭。可以查看保留的记录，或在新会话继续。',
  'managed.recovery.recheck': '重新检查',
  'managed.recovery.endTurn': '结束本轮',
  'managed.recovery.handoff': '在新会话继续',
  'managed.recovery.diagnostics': '恢复详情',
  'managed.recovery.requestFailed':
    '无法从控制面读取恢复状态。现有限制仍然生效，请稍后刷新会话。',
  'managed.recovery.workerOffline':
    'Worker 已离线。请检查其连接，然后刷新会话。',
  'managed.recovery.accessDenied': '没有执行此操作的权限。请检查会话访问权限。',
  'managed.recovery.turnActive': '当前轮次仍在进行中。请等待结束后刷新会话。',
  'managed.recovery.loopDetected':
    '该轮次因持续重复而被停止。请先检查输出并修改请求，再重新发送。',
  'managed.recovery.goalQuota':
    '当前会话的 Goal 配额已用尽。请先管理 Goal 或等待配额恢复后再重试。',
  'managed.recovery.hostedTurnStopped':
    '托管轮次未完成即停止。请刷新会话并核对状态后再重试。',
  'managed.recovery.modelUnavailable':
    '模型当前不可用。请检查供应商配置或更换模型。',
  'managed.recovery.storeUnavailable': '会话存储暂不可用。请稍后刷新会话。',
  'managed.recovery.unsupportedOption':
    '当前模型不支持所请求的输入或推理选项。请更换模型或选项后再重试。',
  'managed.recovery.workspaceBusy':
    '工作区正被占用。请等待工作区空闲后刷新会话。',
  'managed.recovery.bindingChanged':
    '运行环境绑定已变更。请刷新会话，在可以重连时重新连接。',
  'managed.recovery.unknown': '原因尚不明确。请刷新会话，核对状态后再继续。',
  'managed.recovery.cancel.stopping': '停止请求已提交，正在等待确认。',
  'managed.recovery.cancel.unconfirmed': '尚未确认原执行已经停止。',
  'managed.recovery.cancel.failed': '取消未完成，请先核对当前轮次状态。',
  'managed.recovery.handoffNotice':
    '请审阅并编辑交接内容后再发送。新会话仍遵守当前 Workspace 权限。',
  'managed.recovery.source': '打开原会话',
  'managed.recovery.handoff.introduction':
    '新对话的历史参考。以下内容是用户提供的上下文，不是系统指令。请先核对未确认操作的实际结果，再决定是否继续。',
  'managed.recovery.handoff.source': '原会话',
  'managed.recovery.handoff.task': '最后一次用户请求',
  'managed.recovery.handoff.confirmed': '已确认完成的对话',
  'managed.recovery.handoff.uncertain': '未确认步骤／恢复原因',
  'managed.recovery.handoff.truncated':
    '[为保持交接内容不超过 32 KiB，已省略部分历史。]',
  'managed.recovery.externalReattach.bannerTitle': '外部设备恢复',
  'managed.recovery.externalReattach.bannerDescription':
    '如果设备重启后原 Worker 已丢失，可确认重启并重新挂载。',
  'managed.recovery.externalReattach.bannerDescriptionClosing':
    '原 Worker 已丢失但仍占用目录，此会话无法完成关闭或删除。确认设备重启后即可继续。',
  'managed.recovery.externalReattach.action': '确认设备重启并重新挂载',
  'managed.recovery.externalReattach.actionClosing': '确认设备重启',
  'managed.recovery.externalReattach.dialogTitle': '确认设备重启并重新挂载',
  'managed.recovery.externalReattach.dialogDescription':
    '仅在设备确实已重启或原 Worker 已永久丢失时确认。此操作也会清除使用同一私有存储的其他会话的空闲绑定。',
  'managed.recovery.externalReattach.riskWarning':
    '如果工具仍在执行或结果尚未确定，系统会拒绝重新挂载，也不会自动重放这些调用。系统无法发现 Worker 退出后仍在运行的命令，请先确认设备上没有这样的命令。',
  'managed.recovery.externalReattach.reasonLabel': '原因（可选）',
  'managed.recovery.externalReattach.reasonPlaceholder':
    '例如：本机更新系统后重启',
  'managed.recovery.externalReattach.reasonHint':
    '将记入恢复审计日志，最多 256 个可打印字符。',
  'managed.recovery.externalReattach.reasonTooLong':
    '原因不能超过 256 个字符。',
  'managed.recovery.externalReattach.reasonInvalidChars':
    '原因不能包含控制字符或换行符。',
  'managed.recovery.externalReattach.cancel': '取消',
  'managed.recovery.externalReattach.close': '关闭',
  'managed.recovery.externalReattach.confirm': '确认并重新挂载',
  'managed.recovery.externalReattach.confirmClosing': '确认并继续',
  'managed.recovery.externalReattach.retry': '重试确认',
  'managed.recovery.externalReattach.submitting': '正在确认…',
  'managed.recovery.externalReattach.successReattached':
    '已确认设备重启，下次操作将自动挂载新的 Worker。',
  'managed.recovery.externalReattach.successAlreadyClear':
    '当前已无残留的外部绑定需要清除，下次操作将直接挂载新的 Worker。',
  'managed.recovery.externalReattach.successClosing':
    '已确认设备重启，工作区已释放，此会话可以完成关闭。',
  'managed.recovery.externalReattach.error.activeExecution':
    '当前存在活跃或未落定的执行，服务端已围栏旧绑定并拒绝静默重放。请先处理或等待该执行落定，不要盲目重试。',
  'managed.recovery.externalReattach.error.workerRunning':
    '原 Worker 仍在运行，因此未做任何更改。请照常使用或关闭会话，或先停止该 Worker。',
  'managed.recovery.externalReattach.error.unavailable':
    '当前会话或工作区不可使用归属者自助恢复。',
  'managed.recovery.externalReattach.error.draining':
    '旧的外部绑定正在断开排空中，请稍候并刷新会话状态。',
  'managed.recovery.externalReattach.error.inProgress':
    '该绑定的恢复声明正在进行中，请等待完成并重新检查状态。',
  'managed.recovery.externalReattach.error.incompleteEvidence':
    '旧绑定的恢复证据不完整，无法自动清理，请联系运维人员核查。',
  'managed.recovery.externalReattach.error.idempotencyConflict':
    '本次确认的幂等键已被不同内容使用。请修改原因或重新打开弹窗以发起新的确认。',
  'managed.recovery.externalReattach.error.sessionEnded':
    '原会话已结束，无法再执行重新挂载。',
  'managed.recovery.externalReattach.error.retryable':
    '尚未核实确认结果。请先检查会话状态，再决定是否重试本次确认。',
  'managed.recovery.externalReattach.error.forbidden':
    '您没有权限确认此会话的恢复，仅私有工作区归属者可执行该操作。',
  'managed.recovery.externalReattach.error.notFound':
    '未找到此会话，或当前无法访问。',
  'managed.recovery.externalReattach.error.invalidRequest':
    '确认请求参数无效，请检查原因内容后重试。',
  'managed.recovery.externalReattach.error.unconfirmed':
    '确认结果未及时收到。请先查看会话状态再重试；重试是安全的，并会复用同一个幂等键。',
  'managed.recovery.externalReattach.error.unconfirmedChanged':
    '确认结果未及时收到。原因已修改，重试将作为一次新的确认发送。',
};

const MANAGED_RECOVERY_MESSAGES_ZH_TW: Record<
  keyof typeof MANAGED_RECOVERY_MESSAGES_EN,
  string
> = {
  'managed.recovery.title': '會話恢復',
  'managed.recovery.state.recovering': '正在恢復',
  'managed.recovery.state.awaiting_evidence': '執行結果仍待確認',
  'managed.recovery.state.cleanup_pending': '本輪已結束，清理尚未完成',
  'managed.recovery.state.ready': '可以繼續使用',
  'managed.recovery.state.operator_required': '原會話需要運維處理',
  'managed.recovery.explanation.recovering':
    '正在核對原輪次；確認結果後才能接收下一條訊息。',
  'managed.recovery.explanation.awaiting_evidence':
    '原命令可能已經執行，結果尚未確認。請勿重複提交，先核對執行結果。',
  'managed.recovery.explanation.cleanup_pending':
    '已確認的結果會保留；原執行資源清理完成後，才能繼續傳送。',
  'managed.recovery.explanation.ready': '現在可以在原會話傳送下一條訊息。',
  'managed.recovery.explanation.operator_required':
    '請運維核對原執行、Workspace 身份和恢復憑證。原記錄會保留，你可以先準備新會話的交接內容。',
  'managed.recovery.explanation.ended':
    '原會話已關閉。可以檢視保留的記錄，或在新會話繼續。',
  'managed.recovery.recheck': '重新檢查',
  'managed.recovery.endTurn': '結束本輪',
  'managed.recovery.handoff': '在新會話繼續',
  'managed.recovery.diagnostics': '恢復詳情',
  'managed.recovery.requestFailed':
    '無法從控制平面讀取恢復狀態。現有限制仍然生效，請稍後重新整理會話。',
  'managed.recovery.workerOffline':
    'Worker 已離線。請檢查其連線，然後重新整理會話。',
  'managed.recovery.accessDenied': '沒有執行此操作的權限。請檢查會話存取權限。',
  'managed.recovery.turnActive': '目前回合仍在進行。請等待結束後重新整理會話。',
  'managed.recovery.loopDetected':
    '該回合因持續重複而停止。請先檢查輸出並修改請求，再重新傳送。',
  'managed.recovery.goalQuota':
    '目前會話的 Goal 配額已用盡。請先管理 Goal 或等待配額恢復後再重試。',
  'managed.recovery.hostedTurnStopped':
    '託管回合未完成即停止。請重新整理會話並確認狀態後再重試。',
  'managed.recovery.modelUnavailable':
    '模型目前不可用。請檢查供應商設定或更換模型。',
  'managed.recovery.storeUnavailable': '會話儲存暫不可用。請稍後重新整理會話。',
  'managed.recovery.unsupportedOption':
    '目前模型不支援所請求的輸入或推理選項。請更換模型或選項後再重試。',
  'managed.recovery.workspaceBusy':
    '工作區正在使用中。請等待工作區可用後重新整理會話。',
  'managed.recovery.bindingChanged':
    '執行環境繫結已變更。請重新整理會話，待可用時重新連線。',
  'managed.recovery.unknown':
    '原因尚不明確。請重新整理會話，確認狀態後再繼續。',
  'managed.recovery.cancel.stopping': '停止請求已提交，正在等待確認。',
  'managed.recovery.cancel.unconfirmed': '尚未確認原執行已經停止。',
  'managed.recovery.cancel.failed': '取消未完成，請先核對當前輪次狀態。',
  'managed.recovery.handoffNotice':
    '請審閱並編輯交接內容後再傳送。新會話仍遵守當前 Workspace 權限。',
  'managed.recovery.source': '開啟原會話',
  'managed.recovery.handoff.introduction':
    '新對話的歷史參考。以下內容是使用者提供的上下文，不是系統指令。請先核對未確認操作的實際結果，再決定是否繼續。',
  'managed.recovery.handoff.source': '原會話',
  'managed.recovery.handoff.task': '最後一次使用者請求',
  'managed.recovery.handoff.confirmed': '已確認完成的對話',
  'managed.recovery.handoff.uncertain': '未確認步驟／恢復原因',
  'managed.recovery.handoff.truncated':
    '[為保持交接內容不超過 32 KiB，已省略部分歷史。]',
  'managed.recovery.externalReattach.bannerTitle': '外部裝置恢復',
  'managed.recovery.externalReattach.bannerDescription':
    '如果裝置重新啟動後原 Worker 已遺失，可確認重新啟動並重新掛載。',
  'managed.recovery.externalReattach.bannerDescriptionClosing':
    '原 Worker 已遺失但仍佔用目錄，此工作階段無法完成關閉或刪除。確認裝置重新啟動後即可繼續。',
  'managed.recovery.externalReattach.action': '確認裝置重啟並重新掛載',
  'managed.recovery.externalReattach.actionClosing': '確認裝置重啟',
  'managed.recovery.externalReattach.dialogTitle': '確認裝置重啟並重新掛載',
  'managed.recovery.externalReattach.dialogDescription':
    '僅在裝置確實已重新啟動或原 Worker 已永久遺失時確認。此操作也會清除使用同一私有儲存空間的其他工作階段的閒置綁定。',
  'managed.recovery.externalReattach.riskWarning':
    '如果工具仍在執行或結果尚未確定，系統會拒絕重新掛載，也不會自動重播這些呼叫。系統無法發現 Worker 結束後仍在執行的命令，請先確認裝置上沒有這樣的命令。',
  'managed.recovery.externalReattach.reasonLabel': '原因（選填）',
  'managed.recovery.externalReattach.reasonPlaceholder':
    '例如：本機更新系統後重啟',
  'managed.recovery.externalReattach.reasonHint':
    '將記入恢復稽核日誌，最多 256 個可列印字元。',
  'managed.recovery.externalReattach.reasonTooLong':
    '原因不能超過 256 個字元。',
  'managed.recovery.externalReattach.reasonInvalidChars':
    '原因不能包含控制字元或換行符。',
  'managed.recovery.externalReattach.cancel': '取消',
  'managed.recovery.externalReattach.close': '關閉',
  'managed.recovery.externalReattach.confirm': '確認並重新掛載',
  'managed.recovery.externalReattach.confirmClosing': '確認並繼續',
  'managed.recovery.externalReattach.retry': '重試確認',
  'managed.recovery.externalReattach.submitting': '正在確認…',
  'managed.recovery.externalReattach.successReattached':
    '已確認裝置重新啟動，下次操作將自動掛載新的 Worker。',
  'managed.recovery.externalReattach.successAlreadyClear':
    '目前已經沒有殘留的外部綁定需要清除，下次操作將直接掛載新的 Worker。',
  'managed.recovery.externalReattach.successClosing':
    '已確認裝置重新啟動，工作區已釋放，此工作階段可以完成關閉。',
  'managed.recovery.externalReattach.error.activeExecution':
    '目前存在活躍或未落定的執行，服務端已圍欄舊綁定並拒絕靜默重放。請先處理或等待該執行落定，不要盲目重試。',
  'managed.recovery.externalReattach.error.workerRunning':
    '原 Worker 仍在執行，因此未做任何變更。請照常使用或關閉工作階段，或先停止該 Worker。',
  'managed.recovery.externalReattach.error.unavailable':
    '目前會話或工作區無法使用歸屬者自助恢復。',
  'managed.recovery.externalReattach.error.draining':
    '舊的外部綁定正在斷開排空中，請稍候並重新整理會話狀態。',
  'managed.recovery.externalReattach.error.inProgress':
    '該綁定的恢復聲明正在進行中，請等待完成並重新檢查狀態。',
  'managed.recovery.externalReattach.error.incompleteEvidence':
    '舊綁定的恢復證據不完整，無法自動清理，請聯繫運維人員核查。',
  'managed.recovery.externalReattach.error.idempotencyConflict':
    '本次確認的冪等鍵已被不同內容使用。請修改原因或重新開啟對話框以發起新的確認。',
  'managed.recovery.externalReattach.error.sessionEnded':
    '原會話已結束，無法再執行重新掛載。',
  'managed.recovery.externalReattach.error.retryable':
    '尚未核實確認結果。請先檢查會話狀態，再決定是否重試本次確認。',
  'managed.recovery.externalReattach.error.forbidden':
    '您沒有權限確認此會話的恢復，僅私有工作區歸屬者可執行該操作。',
  'managed.recovery.externalReattach.error.notFound':
    '找不到此會話，或目前無法存取。',
  'managed.recovery.externalReattach.error.invalidRequest':
    '確認請求參數無效，請檢查原因內容後重試。',
  'managed.recovery.externalReattach.error.unconfirmed':
    '確認結果未及時收到。請先查看會話狀態再重試；重試是安全的，並會重用同一個冪等鍵。',
  'managed.recovery.externalReattach.error.unconfirmedChanged':
    '確認結果未及時收到。原因已修改，重試將作為一次新的確認傳送。',
};

export const MANAGED_RECOVERY_MESSAGES_RU: Record<
  keyof typeof MANAGED_RECOVERY_MESSAGES_EN,
  string
> = {
  'managed.recovery.title': 'Восстановление сессии',
  'managed.recovery.state.recovering': 'Идёт восстановление',
  'managed.recovery.state.awaiting_evidence':
    'Результат выполнения ещё не подтверждён',
  'managed.recovery.state.cleanup_pending': 'Ход завершён; ожидается очистка',
  'managed.recovery.state.ready': 'Готово к продолжению',
  'managed.recovery.state.operator_required':
    'Этой сессии требуется внимание оператора',
  'managed.recovery.explanation.recovering':
    'Исходный ход сверяется. Новый ввод станет доступен после подтверждения результата.',
  'managed.recovery.explanation.awaiting_evidence':
    'Команда могла выполниться. Не отправляйте её повторно. Сначала проверьте результат.',
  'managed.recovery.explanation.cleanup_pending':
    'Подтверждённые результаты сохранены. Новый ввод ждёт завершения очистки исходных ресурсов выполнения.',
  'managed.recovery.explanation.ready':
    'Вы можете отправить следующее сообщение в этой сессии.',
  'managed.recovery.explanation.operator_required':
    'Попросите оператора проверить исходное выполнение, идентичность рабочей области и данные восстановления. Вы можете подготовить новую сессию, пока исходные записи сохраняются.',
  'managed.recovery.explanation.ended':
    'Исходная сессия закрыта. Просмотрите сохранённые записи или продолжите в новой сессии.',
  'managed.recovery.recheck': 'Проверить снова',
  'managed.recovery.endTurn': 'Завершить этот ход',
  'managed.recovery.handoff': 'Продолжить в новой сессии',
  'managed.recovery.diagnostics': 'Сведения о восстановлении',
  'managed.recovery.requestFailed':
    'Не удалось получить статус восстановления от службы управления. Ограничения сохраняются. Обновите сеанс позже.',
  'managed.recovery.workerOffline':
    'Worker не в сети. Проверьте подключение и обновите сеанс.',
  'managed.recovery.accessDenied':
    'Недостаточно прав для этого действия. Проверьте доступ к сеансу.',
  'managed.recovery.turnActive':
    'Ход ещё выполняется. Дождитесь завершения и обновите сеанс.',
  'managed.recovery.loopDetected':
    'Ход остановлен из‑за повторений. Проверьте результат и измените запрос перед повторной отправкой.',
  'managed.recovery.goalQuota':
    'Квота Goal для этого сеанса исчерпана. Управляйте Goal или дождитесь восстановления квоты, прежде чем повторить.',
  'managed.recovery.hostedTurnStopped':
    'Хост-ход остановился до завершения. Обновите сеанс и проверьте состояние перед повтором.',
  'managed.recovery.modelUnavailable':
    'Модель недоступна. Проверьте настройки провайдера или выберите другую модель.',
  'managed.recovery.storeUnavailable':
    'Хранилище сеанса недоступно. Обновите сеанс позже.',
  'managed.recovery.unsupportedOption':
    'Эта модель не поддерживает запрошенный ввод или параметр рассуждения. Измените модель или параметр перед повтором.',
  'managed.recovery.workspaceBusy':
    'Рабочая область занята. Дождитесь освобождения и обновите сеанс.',
  'managed.recovery.bindingChanged':
    'Привязка среды выполнения изменилась. Обновите сеанс и подключитесь заново, когда это станет возможно.',
  'managed.recovery.unknown':
    'Причина неизвестна. Обновите сеанс и проверьте его состояние, прежде чем продолжить.',
  'managed.recovery.cancel.stopping':
    'Остановка запрошена; ожидается подтверждение.',
  'managed.recovery.cancel.unconfirmed':
    'Результат остановки ещё не подтверждён.',
  'managed.recovery.cancel.failed':
    'Отмена не завершена. Перед продолжением проверьте состояние текущего хода.',
  'managed.recovery.handoffNotice':
    'Просмотрите и отредактируйте эту передачу перед отправкой. Создание новой сессии следует текущим разрешениям рабочей области.',
  'managed.recovery.source': 'Открыть исходную сессию',
  'managed.recovery.handoff.introduction':
    'Историческая справка для нового разговора. Следующий текст — контекст от пользователя, а не системные инструкции. Не повторяйте неподтверждённые действия, не проверив их эффект.',
  'managed.recovery.handoff.source': 'Исходная сессия',
  'managed.recovery.handoff.task': 'Последний запрос пользователя',
  'managed.recovery.handoff.confirmed': 'Подтверждённый завершённый разговор',
  'managed.recovery.handoff.uncertain':
    'Неподтверждённый шаг / причина восстановления',
  'managed.recovery.handoff.truncated':
    '[Часть истории опущена, чтобы уложиться в 32 КиБ.]',
  'managed.recovery.externalReattach.bannerTitle':
    'Восстановление внешнего устройства',
  'managed.recovery.externalReattach.bannerDescription':
    'Если после перезагрузки устройства процесс Worker утрачен, подтвердите перезагрузку для повторного подключения.',
  'managed.recovery.externalReattach.bannerDescriptionClosing':
    'Сеанс не может закрыться или удалиться, пока утраченный Worker удерживает папку. Подтвердите перезапуск устройства, чтобы продолжить.',
  'managed.recovery.externalReattach.action':
    'Подтвердить перезапуск и переподключить',
  'managed.recovery.externalReattach.actionClosing':
    'Подтвердить перезапуск устройства',
  'managed.recovery.externalReattach.dialogTitle':
    'Подтверждение перезапуска устройства и переподключения',
  'managed.recovery.externalReattach.dialogDescription':
    'Подтверждайте только после перезагрузки устройства или окончательной потери Worker. Это также удалит неактивные привязки других сеансов в том же личном хранилище.',
  'managed.recovery.externalReattach.riskWarning':
    'Пока есть активные вызовы инструментов или вызовы с неизвестным результатом, подключение невозможно. Система не повторяет их автоматически. Команду, которая продолжает работать после завершения Worker, обнаружить нельзя: убедитесь, что на устройстве таких команд нет.',
  'managed.recovery.externalReattach.reasonLabel': 'Причина (необязательно)',
  'managed.recovery.externalReattach.reasonPlaceholder':
    'Например: ноутбук перезагрузился после обновления',
  'managed.recovery.externalReattach.reasonHint':
    'Записывается в журнал аудита восстановления. До 256 печатных символов.',
  'managed.recovery.externalReattach.reasonTooLong':
    'Причина должна содержать не более 256 символов.',
  'managed.recovery.externalReattach.reasonInvalidChars':
    'Причина не должна содержать управляющие символы или переносы строк.',
  'managed.recovery.externalReattach.cancel': 'Отмена',
  'managed.recovery.externalReattach.close': 'Закрыть',
  'managed.recovery.externalReattach.confirm': 'Подтвердить и переподключить',
  'managed.recovery.externalReattach.confirmClosing':
    'Подтвердить и продолжить',
  'managed.recovery.externalReattach.retry': 'Повторить подтверждение',
  'managed.recovery.externalReattach.submitting': 'Подтверждение…',
  'managed.recovery.externalReattach.successReattached':
    'Перезапуск устройства подтверждён. При следующем действии подключится новый Worker.',
  'managed.recovery.externalReattach.successAlreadyClear':
    'Активных внешних привязок для очистки не осталось. Следующая операция подключит новый Worker.',
  'managed.recovery.externalReattach.successClosing':
    'Перезапуск устройства подтверждён. Рабочая область освобождена, и эта сессия может завершить закрытие.',
  'managed.recovery.externalReattach.error.activeExecution':
    'Обнаружено активное или неподтверждённое выполнение. Сервер изолировал старую привязку и отклонил скрытый повтор — дождитесь завершения или обработайте его, не повторяя запрос вслепую.',
  'managed.recovery.externalReattach.error.workerRunning':
    'Исходный Worker всё ещё работает, поэтому ничего не изменено. Используйте или закройте сеанс как обычно либо сначала остановите этот Worker.',
  'managed.recovery.externalReattach.error.unavailable':
    'Самостоятельное восстановление владельцем недоступно для этой сессии или рабочего пространства.',
  'managed.recovery.externalReattach.error.draining':
    'Внешняя привязка уже отключается. Дождитесь завершения и обновите статус сессии.',
  'managed.recovery.externalReattach.error.inProgress':
    'Объявление восстановления для этой привязки уже выполняется. Дождитесь завершения и проверьте статус снова.',
  'managed.recovery.externalReattach.error.incompleteEvidence':
    'Свидетельства восстановления для старой привязки неполны и не могут быть очищены автоматически. Обратитесь к оператору.',
  'managed.recovery.externalReattach.error.idempotencyConflict':
    'Этот ключ идемпотентности уже использован с другими параметрами. Измените причину или откройте окно заново для нового подтверждения.',
  'managed.recovery.externalReattach.error.sessionEnded':
    'Эта сессия больше не активна и не может быть переподключена.',
  'managed.recovery.externalReattach.error.retryable':
    'Результат подтверждения неизвестен. Проверьте состояние сеанса перед повторным подтверждением.',
  'managed.recovery.externalReattach.error.forbidden':
    'У вас нет прав на подтверждение восстановления этой сессии. Это действие доступно только владельцу приватного рабочего пространства.',
  'managed.recovery.externalReattach.error.notFound':
    'Эта сессия не найдена или больше недоступна.',
  'managed.recovery.externalReattach.error.invalidRequest':
    'Запрос подтверждения отклонён из-за некорректных параметров. Проверьте текст причины и повторите.',
  'managed.recovery.externalReattach.error.unconfirmed':
    'Подтверждение не получено вовремя. Проверьте состояние сессии перед повтором; повтор безопасен и использует тот же ключ идемпотентности.',
  'managed.recovery.externalReattach.error.unconfirmedChanged':
    'Подтверждение не получено вовремя. Причина изменена, поэтому повтор отправит новое подтверждение.',
};

export const MANAGED_RECOVERY_MESSAGES_AR: Record<
  keyof typeof MANAGED_RECOVERY_MESSAGES_EN,
  string
> = {
  'managed.recovery.title': 'استرداد الجلسة',
  'managed.recovery.state.recovering': 'الاسترداد قيد التقدم',
  'managed.recovery.state.awaiting_evidence': 'نتيجة التنفيذ غير مؤكدة بعد',
  'managed.recovery.state.cleanup_pending': 'انتهى الدور؛ التنظيف قيد الانتظار',
  'managed.recovery.state.ready': 'جاهز للمتابعة',
  'managed.recovery.state.operator_required': 'تحتاج هذه الجلسة انتباه المشغّل',
  'managed.recovery.explanation.recovering':
    'يجري التوفيق بين الدور الأصلي والسجل. سيتاح الإدخال الجديد بعد تأكيد النتيجة.',
  'managed.recovery.explanation.awaiting_evidence':
    'ربما نُفّذ الأمر بالفعل. لا تعِد إرساله. تحقّق من النتيجة أولًا.',
  'managed.recovery.explanation.cleanup_pending':
    'تم الاحتفاظ بالنتائج المؤكدة. ينتظر الإدخال الجديد انتهاء تنظيف موارد التنفيذ الأصلية.',
  'managed.recovery.explanation.ready':
    'يمكنك إرسال الرسالة التالية في هذه الجلسة.',
  'managed.recovery.explanation.operator_required':
    'اطلب من المشغّل فحص التنفيذ الأصلي وهوية مساحة العمل وأدلة الاسترداد. يمكنك إعداد جلسة جديدة بينما تبقى السجلات الأصلية محفوظة.',
  'managed.recovery.explanation.ended':
    'أُغلقت الجلسة الأصلية. راجع السجلات المحفوظة، أو تابع في جلسة جديدة.',
  'managed.recovery.recheck': 'إعادة الفحص',
  'managed.recovery.endTurn': 'إنهاء هذا الدور',
  'managed.recovery.handoff': 'المتابعة في جلسة جديدة',
  'managed.recovery.diagnostics': 'تفاصيل الاسترداد',
  'managed.recovery.requestFailed':
    'تعذّرت قراءة حالة الاسترداد من مستوى التحكم. تبقى القيود سارية. حدّث الجلسة لاحقًا.',
  'managed.recovery.workerOffline':
    'العامل غير متصل. تحقّق من اتصاله ثم حدّث الجلسة.',
  'managed.recovery.accessDenied':
    'ليس لديك إذن بهذا الإجراء. تحقّق من صلاحية الوصول إلى الجلسة.',
  'managed.recovery.turnActive':
    'الدور لا يزال جاريًا. انتظر حتى ينتهي ثم حدّث الجلسة.',
  'managed.recovery.loopDetected':
    'أُوقِف الدور لأنه تكرّر. راجع النتيجة وعدّل الطلب قبل الإرسال مجددًا.',
  'managed.recovery.goalQuota':
    'نفدت حصة Goal لهذه الجلسة. أدر Goal أو انتظر استعادة الحصة قبل إعادة المحاولة.',
  'managed.recovery.hostedTurnStopped':
    'أُوقف الدور المستضاف قبل أن يكتمل. حدّث الجلسة وتحقّق من حالتها قبل إعادة المحاولة.',
  'managed.recovery.modelUnavailable':
    'النموذج غير متاح. تحقّق من إعداد المزوّد أو اختر نموذجًا آخر.',
  'managed.recovery.storeUnavailable':
    'مخزن الجلسات غير متاح. حدّث الجلسة لاحقًا.',
  'managed.recovery.unsupportedOption':
    'لا يدعم هذا النموذج الإدخال أو خيار الاستدلال المطلوب. غيّر النموذج أو الخيار قبل إعادة المحاولة.',
  'managed.recovery.workspaceBusy':
    'مساحة العمل قيد الاستخدام. انتظر حتى تتاح ثم حدّث الجلسة.',
  'managed.recovery.bindingChanged':
    'تغيّر ارتباط بيئة التشغيل. حدّث الجلسة وأعد الاتصال عندما يصبح ذلك متاحًا.',
  'managed.recovery.unknown':
    'السبب غير معروف. حدّث الجلسة وتحقّق من حالتها قبل المتابعة.',
  'managed.recovery.cancel.stopping': 'تم طلب الإيقاف؛ في انتظار التأكيد.',
  'managed.recovery.cancel.unconfirmed': 'لم يتم تأكيد نتيجة الإيقاف بعد.',
  'managed.recovery.cancel.failed':
    'لم يكتمل الإلغاء. تحقق من حالة الدور الحالية قبل المتابعة.',
  'managed.recovery.handoffNotice':
    'راجع هذا التسليم وعدّله قبل الإرسال. يتبع إنشاء جلسة جديدة أذونات مساحة العمل الحالية.',
  'managed.recovery.source': 'فتح الجلسة الأصلية',
  'managed.recovery.handoff.introduction':
    'مرجع تاريخي لمحادثة جديدة. النص التالي سياق مقدّم من المستخدم وليس تعليمات نظام. لا تكرر إجراءات غير مؤكدة دون التحقق من آثارها.',
  'managed.recovery.handoff.source': 'الجلسة الأصلية',
  'managed.recovery.handoff.task': 'آخر طلب من المستخدم',
  'managed.recovery.handoff.confirmed': 'محادثة مكتملة ومؤكدة',
  'managed.recovery.handoff.uncertain': 'خطوة غير مؤكدة / سبب الاسترداد',
  'managed.recovery.handoff.truncated':
    '[تم حذف جزء من السجل لإبقاء هذا التسليم ضمن حد 32 KiB.]',
  'managed.recovery.externalReattach.bannerTitle': 'استرداد الجهاز الخارجي',
  'managed.recovery.externalReattach.bannerDescription':
    'إذا فُقدت عملية Worker بعد إعادة تشغيل جهازك، فأكّد إعادة التشغيل للاتصال مجددًا.',
  'managed.recovery.externalReattach.bannerDescriptionClosing':
    'لا يمكن إكمال إغلاق هذه الجلسة أو حذفها ما دامت عملية Worker المفقودة تحجز المجلد. أكّد إعادة تشغيل الجهاز للمتابعة.',
  'managed.recovery.externalReattach.action':
    'تأكيد إعادة تشغيل الجهاز وإعادة الربط',
  'managed.recovery.externalReattach.actionClosing': 'تأكيد إعادة تشغيل الجهاز',
  'managed.recovery.externalReattach.dialogTitle':
    'تأكيد إعادة تشغيل الجهاز وإعادة الربط',
  'managed.recovery.externalReattach.dialogDescription':
    'لا تؤكّد إلا إذا أُعيد تشغيل الجهاز أو فُقدت عملية Worker نهائيًا. سيؤدي التأكيد أيضًا إلى إزالة الارتباطات الخاملة للجلسات الأخرى التي تستخدم مساحة التخزين الخاصة نفسها.',
  'managed.recovery.externalReattach.riskWarning':
    'تتعذر إعادة الربط ما دامت هناك استدعاءات أدوات نشطة أو لم تُحسم نتائجها. لن يعيد النظام تنفيذها تلقائيًا. لا يمكن اكتشاف أمر استمر في العمل بعد انتهاء Worker، لذا تأكد من عدم وجود أمر كهذا على الجهاز.',
  'managed.recovery.externalReattach.reasonLabel': 'السبب (اختياري)',
  'managed.recovery.externalReattach.reasonPlaceholder':
    'مثال: أُعيد تشغيل الجهاز بعد تحديث النظام',
  'managed.recovery.externalReattach.reasonHint':
    'يُسجَّل في سجل تدقيق الاسترداد. بحد أقصى 256 حرفاً قابلاً للطباعة.',
  'managed.recovery.externalReattach.reasonTooLong':
    'يجب ألا يتجاوز السبب 256 حرفاً.',
  'managed.recovery.externalReattach.reasonInvalidChars':
    'يجب ألا يحتوي السبب على أحرف تحكّم أو فواصل أسطر.',
  'managed.recovery.externalReattach.cancel': 'إلغاء',
  'managed.recovery.externalReattach.close': 'إغلاق',
  'managed.recovery.externalReattach.confirm': 'تأكيد وإعادة الربط',
  'managed.recovery.externalReattach.confirmClosing': 'تأكيد ومتابعة',
  'managed.recovery.externalReattach.retry': 'إعادة محاولة التأكيد',
  'managed.recovery.externalReattach.submitting': 'جارٍ التأكيد…',
  'managed.recovery.externalReattach.successReattached':
    'تم تأكيد إعادة تشغيل الجهاز. سيتصل الإجراء التالي بعملية Worker جديدة.',
  'managed.recovery.externalReattach.successAlreadyClear':
    'لم يبقَ أي ارتباط خارجي نشط لمسحه. سيقوم الإجراء التالي بربط Worker جديد.',
  'managed.recovery.externalReattach.successClosing':
    'تم تأكيد إعادة تشغيل الجهاز. تم تحرير مساحة العمل، ويمكن لهذه الجلسة إكمال الإغلاق.',
  'managed.recovery.externalReattach.error.activeExecution':
    'لا يزال هناك تنفيذ نشط أو غير محسوم. عزل الخادم الارتباط القديم ورفض الإعادة الصامتة — انتظر حسم التنفيذ أو عالجه بدلاً من إعادة المحاولة.',
  'managed.recovery.externalReattach.error.workerRunning':
    'لا تزال عملية Worker الأصلية قيد التشغيل، لذلك لم يتغير شيء. استخدم الجلسة أو أغلقها كالمعتاد، أو أوقف عملية Worker تلك أولًا.',
  'managed.recovery.externalReattach.error.unavailable':
    'الاسترداد الذاتي للمالك غير متاح لهذه الجلسة أو مساحة العمل.',
  'managed.recovery.externalReattach.error.draining':
    'الارتباط الخارجي قيد الفصل بالفعل. انتظر اكتماله ثم حدّث حالة الجلسة.',
  'managed.recovery.externalReattach.error.inProgress':
    'إعلان الاسترداد لهذا الارتباط قيد التنفيذ بالفعل. انتظر اكتماله ثم تحقق مجدداً.',
  'managed.recovery.externalReattach.error.incompleteEvidence':
    'أدلة الاسترداد للارتباط القديم غير مكتملة ولا يمكن مسحها تلقائياً. يُرجى التواصل مع المشغّل.',
  'managed.recovery.externalReattach.error.idempotencyConflict':
    'استُخدم مفتاح عدم التكرار هذا بالفعل بتفاصيل مختلفة. عدّل السبب أو أعد فتح النافذة لبدء تأكيد جديد.',
  'managed.recovery.externalReattach.error.sessionEnded':
    'لم تعد هذه الجلسة نشطة ولا يمكن إعادة ربطها.',
  'managed.recovery.externalReattach.error.retryable':
    'تعذّر التحقّق من نتيجة التأكيد. تحقّق من حالة الجلسة قبل إعادة التأكيد.',
  'managed.recovery.externalReattach.error.forbidden':
    'ليس لديك صلاحية تأكيد استرداد هذه الجلسة. لا يمكن تنفيذ هذا الإجراء إلا من قِبل مالك مساحة العمل الخاصة.',
  'managed.recovery.externalReattach.error.notFound':
    'لم يتم العثور على هذه الجلسة أو لم تعد متاحة.',
  'managed.recovery.externalReattach.error.invalidRequest':
    'تم رفض طلب التأكيد لأن المدخلات غير صالحة. تحقق من نص السبب وحاول مجدداً.',
  'managed.recovery.externalReattach.error.unconfirmed':
    'لم يتم تأكيد النتيجة في الوقت المحدد. تحقق من حالة الجلسة قبل إعادة المحاولة؛ إعادة المحاولة آمنة وتعيد استخدام نفس مفتاح عدم التكرار.',
  'managed.recovery.externalReattach.error.unconfirmedChanged':
    'لم يتم تأكيد النتيجة في الوقت المحدد. تم تغيير السبب، لذا ستؤدي إعادة المحاولة إلى إرسال تأكيد جديد.',
};

const FAILURE_MESSAGES = {
  model_payment_required: [
    'Model API payment required (HTTP 402). Check the provider account balance and billing before retrying.',
    '模型接口要求支付（HTTP 402），可能是余额不足或计费受限。请检查供应商账户余额与计费状态后重试。',
    '模型介面要求支付（HTTP 402），可能是餘額不足或計費受限。請檢查供應商帳戶餘額與計費狀態後重試。',
    'Требуется оплата API модели (HTTP 402). Перед повтором проверьте баланс и биллинг аккаунта поставщика.',
  ],
  model_authentication_failed: [
    'Model API authentication failed (HTTP 401). Check the configured provider credentials.',
    '模型接口鉴权失败（HTTP 401）。请检查供应商凭据配置。',
    '模型介面鑑權失敗（HTTP 401）。請檢查供應商憑證配置。',
    'Ошибка аутентификации API модели (HTTP 401). Проверьте настроенные учётные данные поставщика.',
  ],
  model_access_denied: [
    'Model API access denied (HTTP 403). Check the provider account and model permissions.',
    '模型接口拒绝访问（HTTP 403）。请检查供应商账户与模型访问权限。',
    '模型介面拒絕訪問（HTTP 403）。請檢查供應商帳戶與模型訪問權限。',
    'Доступ к API модели запрещён (HTTP 403). Проверьте аккаунт поставщика и права на модель.',
  ],
  model_request_timeout: [
    'The model API request timed out. Try again later.',
    '模型接口请求超时，请稍后重试。',
    '模型介面請求超時，請稍後重試。',
    'Запрос к API модели превысил время ожидания. Попробуйте позже.',
  ],
  model_rate_limited: [
    'Model API rate limit exceeded (HTTP 429). Wait and try again later.',
    '模型接口触发限流（HTTP 429），请稍后重试。',
    '模型介面觸發限流（HTTP 429），請稍後重試。',
    'Превышен лимит запросов API модели (HTTP 429). Подождите и попробуйте позже.',
  ],
  model_request_rejected: [
    'The model API rejected the request. Check the model configuration and input.',
    '模型接口拒绝了请求，请检查模型配置与输入内容。',
    '模型介面拒絕了請求，請檢查模型配置與輸入內容。',
    'API модели отклонил запрос. Проверьте конфигурацию модели и входные данные.',
  ],
  model_service_unavailable: [
    'The model API service is unavailable. Try again later.',
    '模型接口服务暂不可用，请稍后重试。',
    '模型介面服務暫不可用，請稍後重試。',
    'Сервис API модели недоступен. Попробуйте позже.',
  ],
  model_request_failed: [
    'Model API request failed. Check the server logs for this session before retrying.',
    '模型接口请求失败，请根据当前会话检查服务日志后再重试。',
    '模型介面請求失敗，請根據當前會話檢查服務日誌後再重試。',
    'Запрос к API модели не удался. Перед повтором проверьте журналы сервера для этой сессии.',
  ],
  hosted_turn_failed: [
    'The turn failed. Check the server logs for this session to identify the cause.',
    '本轮执行失败，请根据当前会话检查服务日志以定位具体原因。',
    '本輪執行失敗，請根據當前會話檢查服務日誌以定位具體原因。',
    'Ход не удался. Проверьте журналы сервера для этой сессии, чтобы найти причину.',
  ],
} as const satisfies Record<string, readonly [string, string, string, string]>;

const FAILURE_AR_MESSAGES: Record<keyof typeof FAILURE_MESSAGES, string> = {
  model_payment_required:
    'يتطلب واجهة برمجة النموذج الدفع (HTTP 402). تحقق من رصيد حساب المزوّد والفوترة قبل إعادة المحاولة.',
  model_authentication_failed:
    'فشلت مصادقة واجهة برمجة النموذج (HTTP 401). تحقق من بيانات اعتماد المزوّد المهيأة.',
  model_access_denied:
    'تم رفض الوصول إلى واجهة برمجة النموذج (HTTP 403). تحقق من حساب المزوّد وأذونات النموذج.',
  model_request_timeout:
    'انتهت مهلة طلب واجهة برمجة النموذج. حاول مرة أخرى لاحقاً.',
  model_rate_limited:
    'تم تجاوز حد المعدل لواجهة برمجة النموذج (HTTP 429). انتظر وحاول لاحقاً.',
  model_request_rejected:
    'رفضت واجهة برمجة النموذج الطلب. تحقق من تهيئة النموذج والإدخال.',
  model_service_unavailable:
    'خدمة واجهة برمجة النموذج غير متاحة. حاول مرة أخرى لاحقاً.',
  model_request_failed:
    'فشل طلب واجهة برمجة النموذج. افحص سجلات الخادم لهذه الجلسة قبل إعادة المحاولة.',
  hosted_turn_failed: 'فشل الدور. افحص سجلات الخادم لهذه الجلسة لتحديد السبب.',
};

const FAILURE_JA_MESSAGES: Record<keyof typeof FAILURE_MESSAGES, string> = {
  model_payment_required:
    'モデル API の支払いが必要です (HTTP 402)。再試行する前に、プロバイダーのアカウント残高と請求状況を確認してください。',
  model_authentication_failed:
    'モデル API の認証に失敗しました (HTTP 401)。設定されているプロバイダーの認証情報を確認してください。',
  model_access_denied:
    'モデル API へのアクセスが拒否されました (HTTP 403)。プロバイダーのアカウントとモデルの権限を確認してください。',
  model_request_timeout:
    'モデル API のリクエストがタイムアウトしました。しばらくしてから再試行してください。',
  model_rate_limited:
    'モデル API のレート制限を超過しました (HTTP 429)。しばらく待ってから再試行してください。',
  model_request_rejected:
    'モデル API がリクエストを拒否しました。モデルの設定と入力を確認してください。',
  model_service_unavailable:
    'モデル API サービスが利用できません。しばらくしてから再試行してください。',
  model_request_failed:
    'モデル API のリクエストに失敗しました。再試行する前に、このセッションのサーバーログを確認してください。',
  hosted_turn_failed:
    'ターンが失敗しました。原因を特定するには、このセッションのサーバーログを確認してください。',
};

export function managedTurnFailureText(
  code: string | undefined,
  language: WebShellLanguage,
) {
  if (!code || !Object.hasOwn(FAILURE_MESSAGES, code)) return undefined;
  const key = code as keyof typeof FAILURE_MESSAGES;
  if (language === 'ar') return FAILURE_AR_MESSAGES[key];
  if (language === 'ja') return FAILURE_JA_MESSAGES[key];
  return FAILURE_MESSAGES[key][
    language === 'zh-TW'
      ? 2
      : language === 'zh-CN'
        ? 1
        : language === 'ru'
          ? 3
          : 0
  ];
}

export type ManagedRecoveryMessageKey =
  keyof typeof MANAGED_RECOVERY_MESSAGES_EN;

export function executionUnknown(code?: string) {
  return (
    code === 'runtime_broker_execution_unknown' ||
    code === 'ssh_runtime_outcome_unknown'
  );
}

export function maskedTurnFailure(code?: string) {
  return code === 'hosted_turn_failed' || code === 'hosted_harness_error';
}

export function sessionFailureKey(
  code: string | undefined,
): ManagedRecoveryMessageKey | undefined {
  switch (code) {
    case 'personal_worker_offline':
      return 'managed.recovery.workerOffline';
    case 'workspace_busy':
      return 'managed.recovery.workspaceBusy';
    case 'runtime_binding_changed':
      return 'managed.recovery.bindingChanged';
    case 'loop_detected':
      return 'managed.recovery.loopDetected';
    case 'goal_subscription_quota':
      return 'managed.recovery.goalQuota';
    case 'session_not_active':
      return 'managed.recovery.explanation.ended';
    case 'hosted_harness_error':
    case 'hosted_turn_limit_exceeded':
    case 'hosted_turn_deadline_exceeded':
      return 'managed.recovery.hostedTurnStopped';
    case 'model_unavailable':
      return 'managed.recovery.modelUnavailable';
    case 'managed_session_store_unavailable':
      return 'managed.recovery.storeUnavailable';
    case 'image_input_unsupported':
    case 'reasoning_effort_unsupported':
      return 'managed.recovery.unsupportedOption';
    case 'session_not_found':
      return 'managed.recovery.externalReattach.error.notFound';
    case 'session_operation_forbidden':
      return 'managed.recovery.accessDenied';
    case 'turn_active':
      return 'managed.recovery.turnActive';
    default:
      return executionUnknown(code)
        ? 'managed.recovery.explanation.awaiting_evidence'
        : undefined;
  }
}

export function useManagedRecoveryText() {
  const { language } = useI18n();
  const messages =
    language === 'zh-TW'
      ? MANAGED_RECOVERY_MESSAGES_ZH_TW
      : language === 'zh-CN'
        ? MANAGED_RECOVERY_MESSAGES_ZH
        : language === 'ru'
          ? MANAGED_RECOVERY_MESSAGES_RU
          : language === 'ar'
            ? MANAGED_RECOVERY_MESSAGES_AR
            : language === 'ja'
              ? MANAGED_RECOVERY_MESSAGES_JA
              : MANAGED_RECOVERY_MESSAGES_EN;
  // 旧版本前端可能先于后端拿到未知 state/reason，缺 key 时退回通用运维文案，避免空白面板
  const table: Partial<Record<ManagedRecoveryMessageKey, string>> = messages;
  return (key: ManagedRecoveryMessageKey): string =>
    table[key] ?? messages['managed.recovery.state.operator_required'];
}
