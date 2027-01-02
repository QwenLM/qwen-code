/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ruPlural } from '../../utils/plural.js';

/**
 * Agent collaboration strings (the Agents page, agents' live runs in a chat
 * session, the @ picker's agent entries). Kept out of the main dictionary like Live
 * Voice's: an exported transcript never renders these surfaces, so
 * `vite.lib.config.ts` resolves this module to `messages.transcript-stub.ts`
 * in `--mode transcript` and the transcript bundle stays within its budget.
 */
type CollabMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const COLLAB_MESSAGES_EN: Record<string, CollabMessage> = {
  'collab.codex.scope': 'Only this message · Can read project files',
  'collab.codex.unavailable':
    'Codex unavailable · Install or update the local CLI',
  'collab.codex.invalid':
    'Select @codex first, then enter plain text in this session.',
  'agents.description':
    'Manage reusable agent definitions for tasks, Agent Teams, and @-mention collaboration in chat.',
  'collab.elapsed.seconds': (v) => `${v?.count ?? 0}s`,
  'collab.elapsed.minutes': (v) => `${v?.minutes ?? 0}m ${v?.seconds ?? 0}s`,
  'collab.run.queued': (v) =>
    `${v?.agent} is queued and starts when it is free`,
  'collab.run.queuedBehind': (v) => `${v?.agent} is queued, ${v?.count} ahead`,
  'collab.run.stopping': (v) => `Stopping ${v?.agent}…`,
  'collab.run.stalled': (v) =>
    `${v?.agent} has shown no progress for ${v?.elapsed}. It may be stuck.`,
  'collab.run.stop': 'Stop',
  'collab.remote.openSession': 'Open session',
  'collab.remote.recentMessages': 'Recent messages from the Agent Host',
  'collab.remote.unavailable':
    'The remote session is unavailable on this connection.',
  'collab.remote.empty': 'No messages yet.',
  'collab.run.retry': 'Retry',
  'collab.run.retrying': 'Retrying…',
  'collab.run.dismiss': 'Dismiss',
  'collab.run.pendingRecord':
    'This reply will appear in the chat when the current reply finishes.',
  // --- session agents (chat) ---
  'collab.session.working': (v) => `${v?.agent} is working…`,
  'collab.session.thinking': (v) => `${v?.agent} is thinking…`,
  'collab.session.awaitingApproval': (v) =>
    `${v?.agent} is waiting for your approval`,
  'collab.session.offline': (v) => `${v?.agent}'s runtime is offline`,
  'collab.session.cancelled': (v) => `${v?.agent} was stopped`,
  'collab.session.stopAll': 'Stop all agents',
  // --- squads ---
  'collab.squad.new': 'New squad',
  'collab.squad.empty': 'No squads yet.',
  'collab.squad.name': 'Name',
  'collab.squad.nameHint': 'Called as @name in chats',
  'collab.squad.calledAs': (v) => `Called as @${v?.name} in chats`,
  'collab.squad.description': 'Description (optional)',
  'collab.squad.instructions': 'Instructions for the leader (optional)',
  'collab.squad.leader': 'Leader',
  'collab.squad.leads': 'leads',
  'collab.squad.leaderPick': 'Choose a leader',
  'collab.squad.members': 'Members',
  'collab.squad.role': 'Role (optional)',
  'collab.squad.save': 'Save squad',
  'collab.squad.edit': 'Edit',
  'collab.squad.retire': 'Retire',
  'collab.squad.retireConfirm': (v) =>
    `Retire squad "${v?.name}"? It keeps its history and takes no new work.`,
  'collab.squad.retired': 'Retired',
  'collab.squad.needsLeader': 'Needs a new leader',
  'collab.squad.leaderPaused': 'Leader is paused',
  'collab.squad.summary': (v) => `Leader ${v?.leader} · ${v?.count} member(s)`,
  'collab.squad.engagement': (v) => `Squad ${v?.squad}`,
  'collab.squad.memberWorking': 'working',
  'collab.squad.memberReplied': 'replied',
  'collab.squad.leaderDeciding': 'deciding',
  'collab.mention.squad': 'Squad',
  // --- end squads ---
  'collab.mention.noSession':
    'Could not start a session for this message. Try again.',
  // --- end session agents (chat) ---
  'collab.runtime.addTitle': 'Add a runtime',
  'collab.runtime.addDescription':
    'Let another computer run Qwen Code agents for this workspace.',
  'collab.runtime.replaceTitle': (v) => `Replace ${v?.name}`,
  'collab.runtime.replaceDescription': (v) =>
    `Replace ${v?.name} with a new host using a one-time join command.`,
  'collab.runtime.replaceEffects':
    'After the new host registers, the old credentials are revoked and agent bindings move to the new host. Running or cancelling tasks on the old host fail; results already being finalized are preserved.',
  'collab.runtime.replaceRecovery': (v) =>
    `Resuming replacement of ${v?.name} (${v?.id}). Link expiry does not cancel the pending replacement or undo migrated bindings. If the command expires, create a fresh command here and run it on the replacement machine.`,
  'collab.runtime.refreshReplacement': 'Refresh replacement command',
  'collab.runtime.methodCommand': 'Run one command there',
  'collab.runtime.methodExisting': 'I have its address and token',
  'collab.runtime.address':
    'This computer’s address, as the other computer sees it',
  'collab.runtime.addressHint':
    'The other computer connects out to this address, so it only has to be reachable from there.',
  'collab.runtime.loopbackHint':
    'localhost only works on this computer. Use its network address (for example http://192.168.1.8:4170) so the other computer can reach it.',
  'collab.runtime.generate': 'Create join command',
  'collab.runtime.runThis':
    'On the other computer, run this in the project folder:',
  'collab.runtime.noQwen': 'Qwen Code not installed there? This works too:',
  'collab.runtime.copy': 'Copy',
  'collab.runtime.copied': 'Copied',
  'collab.runtime.expires': (v) =>
    `The link works once and expires in ${v?.minutes ?? 0} min.`,
  'collab.runtime.httpHint':
    'It uses plain HTTP, so only use it on a network you trust.',
  'collab.runtime.waiting': 'Waiting for it to connect…',
  'collab.runtime.waitingFor': (v) =>
    `${v?.seconds ?? 0}s so far. This updates by itself when it connects.`,
  'collab.runtime.closeKeepLink': 'Close (the link keeps working)',
  'collab.runtime.connected': (v) => `${v?.name} is connected`,
  'collab.runtime.replaced': (v) => `${v?.oldName} was replaced by ${v?.name}`,
  'collab.runtime.replaceCompleted':
    'The old credentials were revoked and agent bindings were migrated. Old active runs were settled; results already being finalized were preserved.',
  'collab.runtime.offers': (v) => `Offers ${v?.programs}`,
  'collab.runtime.done': 'Done',
  'collab.runtime.createAgentOn': (v) => `Create an agent on ${v?.name}`,
  'collab.runtime.remoteUrl': 'Its Qwen Code address',
  'collab.runtime.remoteToken': 'Its access token',
  'collab.runtime.remoteCwd': 'Project folder on that computer',
  'collab.runtime.program': 'Program',
  'collab.runtime.allowHttp':
    'Allow plain HTTP (trusted networks only; token and tasks are unencrypted)',
  'collab.runtime.connect': 'Connect',
  'collab.share.title': (v) => `Share ${v?.name}`,
  'collab.share.description':
    'Anyone with the token can send this agent work over A2A. It runs wherever it is currently assigned, in that runtime’s workspace, with its current instructions and tools. Later changes — including moving it between this computer and a joined runtime — apply to shares already issued.',
  'collab.share.copy': 'Copy',
  'collab.share.copied': 'Copied',
  'collab.share.done': 'Done',
  'collab.share.create': 'Create link',
  'collab.share.endpoint': 'A2A endpoint',
  'collab.share.token': 'Token',
  'collab.share.try': 'Try it',
  'collab.share.once': 'The token is shown only now; revoke it here any time.',
  'collab.share.onceUntil': (v) =>
    `The token is shown only now. It expires on ${v?.date}; revoke it here any time.`,
  'collab.share.loopback':
    'This address only works on this computer. Open Web Shell through an address the caller can reach, then create the share.',
  'collab.share.active': (v) => `Active shares (${v?.count ?? 0})`,
  'collab.share.until': (v) => `until ${v?.date}`,
  'collab.share.revoke': 'Revoke',
  'collab.agent.share': 'Share',
  'collab.tabs.agents': 'Agents',
  'collab.tabs.squads': 'Squads',
  'collab.tabs.runtime': 'Runtimes',
  'collab.tabs.agentsHint':
    'Agents are teammates you create. Each runs on a runtime with one program. @ an agent in any conversation to bring it in; it can bring in others.',
  'collab.tabs.runtimeHint':
    'Runtimes are the computers agents run on: this one, and any that joined with a link.',
  'collab.tabs.squadsHint':
    'A squad is a leader and the agents it hands work to. @ the squad in any chat and the leader splits the work and reports back.',
  'collab.agent.new': 'New agent',
  'collab.agent.roles': 'Role templates',
  'collab.agent.mentionIt': 'Mention in chat',
  'collab.agent.more': (v) => `More actions for ${v?.name}`,
  'collab.agent.configure': 'Configure',
  'collab.agent.pause': 'Pause',
  'collab.agent.resume': 'Resume',
  'collab.agent.retire': 'Retire',
  'collab.agent.retireConfirm': (v) =>
    `Retire ${v?.name}? It takes no more work. Its messages stay, and its name stays reserved so no one else can post as it.`,
  'collab.agent.joins': (v) => `Joins the team for ${v?.project}.`,
  'collab.agent.nameHelp':
    'Shown in conversations. Mention it with @name to bring it in.',
  'collab.agent.role': 'Start from a role',
  'collab.agent.roleNone': 'No role',
  'collab.agent.roleHint':
    'A role from .qwen/agents supplies base instructions and tools; what you write below adds to it.',
  'collab.agent.instructions': 'Working instructions (optional)',
  'collab.agent.instructionsHint':
    'What it is responsible for and how it should hand back results.',
  'collab.agent.description':
    'When should other agents bring it in? (optional)',
  'collab.agent.concurrency': 'Conversations at once',
  'collab.agent.concurrencyInvalid':
    'Conversations at once must be between 1 and 8.',
  'collab.agent.runsOn': 'Runs on',
  'collab.agent.thisComputer': 'This computer',
  'collab.agent.cwdUnknown': 'Folder not reported yet',
  'collab.agent.hostPersona':
    'Remote agents use the runtime’s model and your instructions here. Local role and model overrides are unavailable.',
  'collab.agent.runsOnHint':
    'A joined runtime works in its own folder, shown under its name. Files here are not copied to it.',
  'collab.agent.programLocal': 'Runs only on a joined runtime',
  'collab.agent.programMissing': 'Not found on this runtime',
  'collab.error.dispatchAfterSave': (v) =>
    `The change was saved, but background processing failed: ${v?.error}`,
  'collab.agent.afterCreate':
    'It starts working when you mention it in a conversation.',
  'collab.noWorkspace': 'Open a workspace to work with agents.',
  'collab.agent.empty':
    'No agents yet. Create one, then @ it in any conversation.',
  'collab.runtime.localNote':
    'This computer. Its agents run in this workspace with Qwen Code.',
  'collab.runtime.remoteNote':
    'Another computer that joined this workspace. Agents assigned to it run there.',
  'collab.runtime.programs': 'Programs',
  'collab.runtime.empty': 'No runtime yet.',
  'collab.runtime.emptyHint':
    'Add a runtime to let another computer run agents, then create an agent on it.',
  'collab.runtime.badAddress': 'Enter an address like http://192.168.1.8:4170.',
  'collab.run.failed': (v) => `${v?.agent} stopped with an error`,
  'collab.run.steps': (v) => `Steps by ${v?.agent}`,
  'collab.mention.provider': 'Agents',
  'collab.mention.newAgent': 'New agent…',
  'collab.mention.noAttachments':
    'Attachments cannot be sent to an agent yet. Send text to start.',
  'collab.mention.rosterUnavailable':
    'Could not load the agent roster. Try again.',
  'collab.agentStatus.idle': 'Idle',
  'collab.agentStatus.working': 'Working',
  'collab.agentStatus.offline': 'Runtime offline',
  'collab.agentStatus.error': 'Needs attention',
  'collab.agentStatus.paused': 'Paused',
  'collab.agentStatus.retired': 'Retired',
  'collab.sharedThreads': 'Agent collaboration',
  'collab.approval.title': (v) => `${v?.agent} wants to run a tool`,
  'collab.agent.waiting': (v) => `${v?.count} waiting`,
  'collab.form.cancel': 'Cancel',
  'collab.config.description': 'Role',
  'collab.config.descriptionHint':
    'For example: review code and report problems to the lead',
  'collab.config.instructions': 'Instructions',
  'collab.config.instructionsHint':
    'How to work and what to deliver. Instructions cannot widen tool access.',
  'collab.config.agentType': 'Role template',
  'collab.config.workspaceDefault': 'Workspace default',
  'collab.config.model': 'Model',
  'collab.config.maxRuns': 'Conversations at once',
  'collab.config.note':
    "Leave a field empty to use the role template's default.",
  'collab.config.save': 'Save',
  'collab.agentStatus.online': 'Online',
  'collab.config.runtimes': 'Runs on',
  'collab.config.runtimesHint':
    'With no machine selected, this computer runs it.',
  'collab.runtime.folder': 'Working folder',
  'collab.runtime.agents': 'Agents',
  'collab.runtime.running': 'Running',
  'collab.runtime.queued': 'Queued',
  'collab.runtime.technical': 'Technical details',
  'collab.runtime.id': (v) => `Runtime ID: ${v?.id}`,
  'collab.runtime.sessions': (v) => `Sessions: ${v?.count}`,
  'collab.runtime.lastSeen': (v) => `Last heartbeat: ${v?.time}`,
  'collab.runtime.replace': 'Replace Host',
  'collab.runtime.remove': 'Remove',
  'collab.runtime.removeConfirm': (v) =>
    `Remove “${v?.name}”? Agents assigned only to it will move to this computer, and its active runs will stop.`,
  // --- runtime join (agents page) ---
  'collab.runtime.methodJoin': 'Join a coordinator',
  'collab.runtime.joinDescription':
    'Make this computer a runtime of another Qwen Code: paste the join link and token shown there under Runtimes › Add runtime.',
  'collab.runtime.joinLink': 'Join link',
  'collab.runtime.joinToken': 'Join token',
  'collab.runtime.joinBadLink':
    'That is not a join link. It looks like https://host:4170/join/<workspace>.',
  'collab.runtime.joinConnected': (v) =>
    `This computer joined ${v?.server} as a runtime.`,
  'collab.runtime.notSavedHere': (v) =>
    `This computer joined, but could not save the connection, so it will not reconnect after a restart or a workspace reload${v?.error ? `: ${v.error}` : ''}.${v?.recorded === 'true' ? ' Run the same join command again to save it.' : ''}`,
  'collab.runtime.notSavedThere': (v) =>
    `That computer connected, but could not save the connection, so it will not reconnect after a restart or a workspace reload${v?.error ? `: ${v.error}` : '.'}`,
  'collab.runtime.joinTimedOut': (v) =>
    `No answer from this computer’s daemon${v?.error ? ` (${v.error})` : ''}. It may still be joining: check on the coordinator. If it did not join, try the same join again: if the daemon recorded this join’s token, it goes on with it; a token it refuses needs a new one.`,
  'collab.runtime.joinFailed': (v) => `This computer’s join: ${v?.error ?? ''}`,
  'collab.runtime.connectingHint':
    'Connecting a runtime… Actions that leave this page wait until it finishes.',
  'collab.runtime.joinNeedsHttp':
    'This join link uses plain HTTP. Tick “Allow plain HTTP” if this network is trusted, or use an HTTPS link.',
  'collab.runtime.joinCli': 'Or from a terminal on this computer:',
};
export const COLLAB_MESSAGES_JA: Record<string, CollabMessage> = {
  'collab.codex.scope':
    'ローカル Codex · このメッセージだけを Codex に送信。プロジェクトの読み取り可',
  'collab.codex.unavailable':
    'Codex が利用できません。CLI をインストールまたは更新してください',
  'collab.codex.invalid':
    'このセッションで先に @codex を選択し、テキストを入力してください。',
  'agents.description':
    'タスク、Agent Teams、チャットでの @メンションによる共同作業に使う、再利用可能なエージェント定義を管理します。',
  'collab.elapsed.seconds': (v) => `${v?.count ?? 0}s`,
  'collab.elapsed.minutes': (v) => `${v?.minutes ?? 0}m ${v?.seconds ?? 0}s`,
  'collab.run.queued': (v) =>
    `${v?.agent} はキューに追加されており、空き次第開始します`,
  'collab.run.queuedBehind': (v) =>
    `${v?.agent} はキューに追加済み、${v?.count} 先行`,
  'collab.run.stopping': (v) => `停止中 ${v?.agent}…`,
  'collab.run.stalled': (v) =>
    `${v?.agent} 進捗なし: ${v?.elapsed}。処理が止まっている可能性があります。`,
  'collab.run.stop': '停止',
  'collab.remote.openSession': 'セッションを開く',
  'collab.remote.recentMessages': 'エージェントホストからの最近のメッセージ',
  'collab.remote.unavailable':
    'この接続ではリモートセッションを利用できません。',
  'collab.remote.empty': 'まだメッセージがありません。',
  'collab.run.retry': '再試行',
  'collab.run.retrying': '再試行中…',
  'collab.run.dismiss': '閉じる',
  'collab.run.pendingRecord':
    'この返信は、現在の返信が完了するとチャットに表示されます。',
  'collab.session.working': (v) => `${v?.agent} は作業中…`,
  'collab.session.thinking': (v) => `${v?.agent} は思考中…`,
  'collab.session.awaitingApproval': (v) =>
    `${v?.agent} はあなたの承認を待っています`,
  'collab.session.offline': (v) => `${v?.agent} のランタイムはオフラインです`,
  'collab.session.cancelled': (v) => `${v?.agent} は停止されました`,
  'collab.session.stopAll': 'すべてのエージェントを停止',
  'collab.squad.new': '新しいスクワッド',
  'collab.squad.empty': 'スクワッドはまだありません。',
  'collab.squad.name': '名前',
  'collab.squad.nameHint': 'チャットでは @name として呼び出します',
  'collab.squad.calledAs': (v) => `呼び出し名 @${v?.name} チャット内`,
  'collab.squad.description': '説明 (任意)',
  'collab.squad.instructions': 'リーダーへの指示（任意）',
  'collab.squad.leader': 'リーダー',
  'collab.squad.leads': 'リード',
  'collab.squad.leaderPick': 'リーダーを選択',
  'collab.squad.members': 'メンバー',
  'collab.squad.role': 'ロール（任意）',
  'collab.squad.save': 'スカッドを保存',
  'collab.squad.edit': '編集',
  'collab.squad.retire': '廃止',
  'collab.squad.retireConfirm': (v) =>
    `スクワッドを退役: "${v?.name}"? 履歴は保持されますが、新しい作業は受け付けません。`,
  'collab.squad.retired': '廃止済み',
  'collab.squad.needsLeader': '新しいリーダーが必要',
  'collab.squad.leaderPaused': 'リーダーは一時停止中です',
  'collab.squad.summary': (v) =>
    `リーダー ${v?.leader} · ${v?.count} 名のメンバー`,
  'collab.squad.engagement': (v) => `スクワッド ${v?.squad}`,
  'collab.squad.memberWorking': '作業中',
  'collab.squad.memberReplied': '返信済み',
  'collab.squad.leaderDeciding': '判断中',
  'collab.mention.squad': 'スカッド',
  'collab.mention.noSession':
    'このメッセージのセッションを開始できませんでした。もう一度お試しください。',
  'collab.runtime.addTitle': 'ランタイムを追加',
  'collab.runtime.addDescription':
    '別のコンピューターでこのワークスペースの Qwen Code エージェントを実行できるようにします。',
  'collab.runtime.replaceTitle': (v) => `置換 ${v?.name}`,
  'collab.runtime.replaceDescription': (v) =>
    `置換 ${v?.name} ワンタイム参加コマンドを使った新しいホストで。`,
  'collab.runtime.replaceEffects':
    '新しいホストが登録されると、古い認証情報は失効し、エージェントのバインディングは新しいホストに移行します。古いホストでのタスクの実行やキャンセルは失敗しますが、すでに確定処理中の結果は保持されます。',
  'collab.runtime.replaceRecovery': (v) =>
    `置換を再開中: ${v?.name} (${v?.id}）。リンクの有効期限が切れても、保留中の置き換えはキャンセルされず、移行済みのバインディングも元に戻りません。コマンドの有効期限が切れた場合は、ここで新しいコマンドを作成し、置き換え先のマシンで実行してください。`,
  'collab.runtime.refreshReplacement': '置換コマンドを更新',
  'collab.runtime.methodCommand': 'そこでコマンドを1つ実行',
  'collab.runtime.methodExisting': 'アドレスとトークンを取得しました',
  'collab.runtime.address':
    '相手のコンピュータから見た、このコンピュータのアドレス',
  'collab.runtime.addressHint':
    '相手のコンピューターがこのアドレスに接続するため、そのコンピューターから到達できれば十分です。',
  'collab.runtime.loopbackHint':
    'localhost はこのコンピューターでのみ有効です。他のコンピューターからアクセスできるように、ネットワークアドレス（例: http://192.168.1.8:4170）を使用してください。',
  'collab.runtime.generate': '参加コマンドを作成',
  'collab.runtime.runThis':
    '別のコンピューターで、プロジェクトフォルダー内で次を実行してください:',
  'collab.runtime.noQwen':
    'そこに Qwen Code がインストールされていない場合でも、こちらの方法が使えます:',
  'collab.runtime.copy': 'コピー',
  'collab.runtime.copied': 'コピーしました',
  'collab.runtime.expires': (v) =>
    `このリンクは 1 回のみ使用でき、失効までの残り時間は ${v?.minutes ?? 0} 分。`,
  'collab.runtime.httpHint':
    '平文の HTTP を使用するため、信頼できるネットワークでのみ使用してください。',
  'collab.runtime.waiting': '接続を待っています…',
  'collab.runtime.waitingFor': (v) =>
    `${v?.seconds ?? 0}秒経過しています。接続すると自動的に更新されます。`,
  'collab.runtime.closeKeepLink': '閉じる (リンクは引き続き有効です)',
  'collab.runtime.connected': (v) => `${v?.name} は接続されています`,
  'collab.runtime.replaced': (v) =>
    `${v?.oldName} は次に置き換えられました ${v?.name}`,
  'collab.runtime.replaceCompleted':
    '古い認証情報を失効させ、エージェントのバインドを移行しました。古い実行中の処理は終了処理されました。すでに確定処理に入っていた結果は保持されています。',
  'collab.runtime.offers': (v) => `提供: ${v?.programs}`,
  'collab.runtime.done': '完了',
  'collab.runtime.createAgentOn': (v) =>
    `次の場所にエージェントを作成: ${v?.name}`,
  'collab.runtime.remoteUrl': 'その Qwen Code のアドレス',
  'collab.runtime.remoteToken': 'そのアクセストークン',
  'collab.runtime.remoteCwd': 'そのコンピューター上のプロジェクトフォルダー',
  'collab.runtime.program': 'プログラム',
  'collab.runtime.allowHttp':
    '平文の HTTP を許可する（信頼できるネットワークのみ。トークンとタスクは暗号化されません）',
  'collab.runtime.connect': '接続',
  'collab.share.title': (v) => `共有 ${v?.name}`,
  'collab.share.description':
    'トークンを持っている人なら誰でも、A2A 経由でこのエージェントに作業を送信できます。エージェントは現在割り当てられている場所で、そのランタイムのワークスペース内、現在の指示とツールを使って実行されます。このコンピューターと参加済みランタイムの間の移動を含む後からの設定変更は、すでに発行した共有にも適用されます。',
  'collab.share.copy': 'コピー',
  'collab.share.copied': 'コピーしました',
  'collab.share.done': '完了',
  'collab.share.create': 'リンクを作成',
  'collab.share.endpoint': 'A2A エンドポイント',
  'collab.share.token': 'トークン',
  'collab.share.try': '試してみる',
  'collab.share.once':
    'トークンは今だけ表示されます。いつでもここで取り消せます。',
  'collab.share.onceUntil': (v) =>
    `トークンは今だけ表示されます。有効期限は ${v?.date}; いつでもここで取り消せます。`,
  'collab.share.loopback':
    'このアドレスはこのコンピューターでのみ動作します。呼び出し元が到達できるアドレスでWeb Shellを開いてから、共有を作成してください。',
  'collab.share.active': (v) => `アクティブな共有 (${v?.count ?? 0})`,
  'collab.share.until': (v) => `まで ${v?.date}`,
  'collab.share.revoke': '取り消し',
  'collab.agent.share': '共有',
  'collab.tabs.agents': 'エージェント',
  'collab.tabs.squads': 'スカッド',
  'collab.tabs.runtime': 'ランタイム',
  'collab.tabs.agentsHint':
    'エージェントはあなたが作成するチームメイトです。それぞれが 1 つのプログラムを使ってランタイム上で動作します。任意の会話でエージェントを @ メンションすると参加させることができ、そのエージェントが他のエージェントを呼ぶこともできます。',
  'collab.tabs.runtimeHint':
    'ランタイムとは、エージェントが実行されるコンピュータのことです。このコンピュータと、リンクで参加したすべてのコンピュータが該当します。',
  'collab.tabs.squadsHint':
    'スカッドは、リーダーと、リーダーが作業を渡すエージェントの集まりです。どのチャットでもスカッドを @ すると、リーダーが作業を分割して結果を報告します。',
  'collab.agent.new': '新しいエージェント',
  'collab.agent.roles': 'ロールテンプレート',
  'collab.agent.mentionIt': 'チャットでメンション',
  'collab.agent.more': (v) => `その他の操作 ${v?.name}`,
  'collab.agent.configure': '設定',
  'collab.agent.pause': '一時停止',
  'collab.agent.resume': '再開',
  'collab.agent.retire': '廃止',
  'collab.agent.retireConfirm': (v) =>
    `退役 ${v?.name}? 追加の作業は不要です。メッセージはそのまま残り、名前も予約されたままになるため、他の人がその名前で投稿することはできません。`,
  'collab.agent.joins': (v) => `次のチームに参加します: ${v?.project}.`,
  'collab.agent.nameHelp':
    '会話に表示されます。@name でメンションすると呼び出せます。',
  'collab.agent.role': 'ロールから開始',
  'collab.agent.roleNone': 'ロールなし',
  'collab.agent.roleHint':
    '.qwen/agents のロールが基本の指示とツールを提供します。以下に記入した内容は、それに加えて適用されます。',
  'collab.agent.instructions': '作業指示（任意）',
  'collab.agent.instructionsHint': '担当する役割と、結果の返し方。',
  'collab.agent.description':
    '他のエージェントがこれを呼び出すタイミング（任意）',
  'collab.agent.concurrency': '同時に処理する会話数',
  'collab.agent.concurrencyInvalid':
    '同時実行する会話数は1〜8の範囲で指定してください。',
  'collab.agent.runsOn': '実行先',
  'collab.agent.thisComputer': 'このコンピュータ',
  'collab.agent.cwdUnknown': 'フォルダーはまだ報告されていません',
  'collab.agent.hostPersona':
    'リモートエージェントは、ランタイムのモデルとここで指定した指示を使用します。ローカルでのロールとモデルの上書きは利用できません。',
  'collab.agent.runsOnHint':
    '参加したランタイムは、その名前の下に表示される独自のフォルダーで作業します。ここのファイルはそこへコピーされません。',
  'collab.agent.programLocal': '参加したランタイムでのみ実行',
  'collab.agent.programMissing': 'このランタイムでは見つかりません',
  'collab.error.dispatchAfterSave': (v) =>
    `変更は保存されましたが、バックグラウンド処理に失敗しました: ${v?.error}`,
  'collab.agent.afterCreate': '会話内でメンションすると動作を開始します。',
  'collab.noWorkspace':
    'エージェントを使用するにはワークスペースを開いてください。',
  'collab.agent.empty':
    'まだエージェントがありません。作成してから、任意の会話で @ でメンションしてください。',
  'collab.runtime.localNote':
    'このコンピュータ。そのエージェントは Qwen Code を使用してこのワークスペースで実行されます。',
  'collab.runtime.remoteNote':
    'このワークスペースに参加した別のコンピューターです。割り当てられたエージェントはそのコンピューターで実行されます。',
  'collab.runtime.programs': 'プログラム',
  'collab.runtime.empty': 'ランタイムはまだありません。',
  'collab.runtime.emptyHint':
    'ランタイムを追加して別のコンピューターでエージェントを実行できるようにし、その上でエージェントを作成します。',
  'collab.runtime.badAddress':
    'http://192.168.1.8:4170 のようなアドレスを入力してください。',
  'collab.run.failed': (v) => `${v?.agent} エラーで停止しました`,
  'collab.run.steps': (v) => `実行者別ステップ: ${v?.agent}`,
  'collab.mention.provider': 'エージェント',
  'collab.mention.newAgent': '新しいエージェント…',
  'collab.mention.noAttachments':
    '添付ファイルはまだエージェントに送信できません。テキストを送信して開始してください。',
  'collab.mention.rosterUnavailable':
    'エージェント一覧を読み込めませんでした。もう一度お試しください。',
  'collab.agentStatus.idle': 'アイドル',
  'collab.agentStatus.working': '作業中',
  'collab.agentStatus.offline': 'ランタイム オフライン',
  'collab.agentStatus.error': '対応が必要',
  'collab.agentStatus.paused': '一時停止中',
  'collab.agentStatus.retired': '廃止済み',
  'collab.sharedThreads': 'エージェントの連携',
  'collab.approval.title': (v) =>
    `${v?.agent} がツールを実行しようとしています`,
  'collab.agent.waiting': (v) => `${v?.count} 待機中`,
  'collab.form.cancel': 'キャンセル',
  'collab.config.description': 'ロール',
  'collab.config.descriptionHint':
    '例: コードをレビューし、問題をリードに報告する',
  'collab.config.instructions': '指示',
  'collab.config.instructionsHint':
    '作業の進め方と成果物。指示によってツールのアクセス範囲を広げることはできません。',
  'collab.config.agentType': 'ロールテンプレート',
  'collab.config.workspaceDefault': 'ワークスペースのデフォルト',
  'collab.config.model': 'モデル',
  'collab.config.maxRuns': '同時に処理する会話数',
  'collab.config.note':
    'フィールドを空欄にすると、ロールテンプレートのデフォルト値を使用します。',
  'collab.config.save': '保存',
  'collab.agentStatus.online': 'オンライン',
  'collab.config.runtimes': '実行先',
  'collab.config.runtimesHint':
    'マシンを選択しない場合、このコンピューターで実行します。',
  'collab.runtime.folder': '作業フォルダ',
  'collab.runtime.agents': 'エージェント',
  'collab.runtime.running': '実行中',
  'collab.runtime.queued': '待機中',
  'collab.runtime.technical': '技術的な詳細',
  'collab.runtime.id': (v) => `ランタイム ID: ${v?.id}`,
  'collab.runtime.sessions': (v) => `セッション: ${v?.count}`,
  'collab.runtime.lastSeen': (v) => `最終ハートビート: ${v?.time}`,
  'collab.runtime.replace': 'ホストを置換',
  'collab.runtime.remove': '削除',
  'collab.runtime.removeConfirm': (v) =>
    `削除 “${v?.name}”？ そのマシンのみに割り当てられたエージェントはこのコンピュータに移動し、実行中の処理は停止します。`,
  'collab.runtime.methodJoin': 'コーディネーターに参加',
  'collab.runtime.joinDescription':
    'このコンピューターを別の Qwen Code のランタイムにします: そちらの [ランタイム › ランタイムを追加] に表示される参加リンクとトークンを貼り付けてください。',
  'collab.runtime.joinLink': '参加リンク',
  'collab.runtime.joinToken': '参加トークン',
  'collab.runtime.joinBadLink':
    'これは参加リンクではありません。https://host:4170/join/<workspace> のような形式です。',
  'collab.runtime.joinConnected': (v) =>
    `このコンピュータが参加しました: ${v?.server} をランタイムとして使用します。`,
  'collab.runtime.notSavedHere': (v) =>
    `このコンピュータは参加しましたが、接続を保存できなかったため、再起動やワークスペースの再読み込み後は再接続されません${v?.error ? `: ${v.error}` : ''}.${v?.recorded === 'true' ? ' 同じ参加コマンドをもう一度実行して保存してください。' : ''}`,
  'collab.runtime.notSavedThere': (v) =>
    `そのコンピュータは接続されましたが、接続を保存できなかったため、再起動やワークスペースの再読み込み後は再接続されません${v?.error ? `: ${v.error}` : '.'}`,
  'collab.runtime.joinTimedOut': (v) =>
    `このコンピューターのデーモンから応答がありません${v?.error ? ` (${v.error})` : ''}。まだ参加中の可能性があります: コーディネーターで確認してください。参加していなかった場合は、同じ参加をもう一度試してください: デーモンがこの参加のトークンを記録していれば、そのまま続行します。拒否されたトークンには新しいトークンが必要です。`,
  'collab.runtime.joinFailed': (v) =>
    `このコンピュータの参加: ${v?.error ?? ''}`,
  'collab.runtime.connectingHint':
    'ランタイムを接続中… このページを離れる操作は、接続が完了するまで待機します。',
  'collab.runtime.joinNeedsHttp':
    'この参加リンクは平文の HTTP を使用しています。このネットワークを信頼できる場合は「平文の HTTP を許可」にチェックを入れるか、HTTPS のリンクを使用してください。',
  'collab.runtime.joinCli': 'またはこのコンピューターのターミナルから:',
};

export const COLLAB_MESSAGES_ZH: Record<string, CollabMessage> = {
  'collab.codex.scope': '本机 Codex · 仅将本条消息发给 Codex，可读取项目文件',
  'collab.codex.unavailable': 'Codex 不可用，请安装或更新本机 CLI',
  'collab.codex.invalid': '请在当前会话先选择 @codex，再输入纯文本。',
  'agents.description':
    '管理可复用的智能体定义，用于任务执行、Agent Team 或在对话中 @ 协作。',
  'collab.elapsed.seconds': (v) => `${v?.count ?? 0} 秒`,
  'collab.elapsed.minutes': (v) =>
    `${v?.minutes ?? 0} 分 ${v?.seconds ?? 0} 秒`,
  'collab.run.queued': (v) => `${v?.agent} 排队中，空出来就开始`,
  'collab.run.queuedBehind': (v) =>
    `${v?.agent} 排队中，前面还有 ${v?.count} 个`,
  'collab.run.stopping': (v) => `正在停止 ${v?.agent}…`,
  'collab.run.stalled': (v) =>
    `${v?.agent} 已经 ${v?.elapsed} 没有进展，可能卡住了`,
  'collab.run.stop': '停止',
  'collab.remote.openSession': '打开会话',
  'collab.remote.recentMessages': 'Agent Host 会话的近期消息',
  'collab.remote.unavailable': '此连接无法访问远端会话。',
  'collab.remote.empty': '暂无消息。',
  'collab.run.retry': '重试',
  'collab.run.retrying': '正在重试…',
  'collab.run.dismiss': '忽略',
  'collab.run.pendingRecord': '当前回复结束后，这条回复会出现在对话中。',
  // --- session agents (chat) ---
  'collab.session.working': (v) => `${v?.agent} 正在工作…`,
  'collab.session.thinking': (v) => `${v?.agent} 正在思考…`,
  'collab.session.awaitingApproval': (v) => `${v?.agent} 在等你批准`,
  'collab.session.offline': (v) => `${v?.agent} 所在的 Runtime 离线了`,
  'collab.session.cancelled': (v) => `${v?.agent} 已停止`,
  'collab.session.stopAll': '停止全部 Agent',
  // --- squads ---
  'collab.squad.new': '新建小队',
  'collab.squad.empty': '还没有小队。',
  'collab.squad.name': '名字',
  'collab.squad.nameHint': '在对话里用 @名字 调用',
  'collab.squad.calledAs': (v) => `在对话里用 @${v?.name} 调用`,
  'collab.squad.description': '说明（可选）',
  'collab.squad.instructions': '给负责人的指令（可选）',
  'collab.squad.leader': '负责人',
  'collab.squad.leads': '牵头',
  'collab.squad.leaderPick': '选择负责人',
  'collab.squad.members': '成员',
  'collab.squad.role': '角色（可选）',
  'collab.squad.save': '保存小队',
  'collab.squad.edit': '编辑',
  'collab.squad.retire': '退役',
  'collab.squad.retireConfirm': (v) =>
    `确定退役小队“${v?.name}”吗？它保留历史记录，不再接新的工作。`,
  'collab.squad.retired': '已退役',
  'collab.squad.needsLeader': '需要新的负责人',
  'collab.squad.leaderPaused': '负责人已停用',
  'collab.squad.summary': (v) => `负责人 ${v?.leader} · ${v?.count} 名成员`,
  'collab.squad.engagement': (v) => `小队 ${v?.squad}`,
  'collab.squad.memberWorking': '进行中',
  'collab.squad.memberReplied': '已回复',
  'collab.squad.leaderDeciding': '决定中',
  'collab.mention.squad': '小队',
  // --- end squads ---
  'collab.mention.noSession': '没能为这条消息创建会话，请重试。',
  // --- end session agents (chat) ---
  'collab.runtime.addTitle': '添加 Runtime',
  'collab.runtime.addDescription':
    '让另一台电脑为这个工作区运行 Qwen Code Agent。',
  'collab.runtime.replaceTitle': (v) => `替换 ${v?.name}`,
  'collab.runtime.replaceDescription': (v) =>
    `使用一次性加入命令，用新主机替换 ${v?.name}。`,
  'collab.runtime.replaceEffects':
    '新主机注册后，旧凭据被撤销，Agent 绑定迁移到新主机。旧主机上正在运行或取消的任务会失败；已进入完成结算的结果会保留。',
  'collab.runtime.replaceRecovery': (v) =>
    `正在恢复对 ${v?.name}（${v?.id}）的替换。链接过期不会取消待完成的替换，也不会回滚已迁移的绑定。命令过期后，在这里生成新命令，再到替换主机上运行。`,
  'collab.runtime.refreshReplacement': '刷新替换命令',
  'collab.runtime.methodCommand': '在那台电脑上运行一行命令',
  'collab.runtime.methodExisting': '我已有地址和令牌',
  'collab.runtime.address': '这台电脑的地址（从那台电脑看过来）',
  'collab.runtime.addressHint':
    '那台电脑会主动连到这个地址，只要从那边能访问到就行。',
  'collab.runtime.loopbackHint':
    'localhost 只在这台电脑上有效。请换成它的局域网地址（例如 http://192.168.1.8:4170），另一台电脑才能连上。',
  'collab.runtime.generate': '生成加入命令',
  'collab.runtime.runThis': '在那台电脑的项目目录里运行：',
  'collab.runtime.noQwen': '那台电脑没装 Qwen Code？用这条也行：',
  'collab.runtime.copy': '复制',
  'collab.runtime.copied': '已复制',
  'collab.runtime.expires': (v) =>
    `链接只能用一次，${v?.minutes ?? 0} 分钟后失效。`,
  'collab.runtime.httpHint': '使用的是 HTTP 明文，只在可信网络里用。',
  'collab.runtime.waiting': '正在等待连接…',
  'collab.runtime.waitingFor': (v) =>
    `已等待 ${v?.seconds ?? 0} 秒。连上后这里会自动更新。`,
  'collab.runtime.closeKeepLink': '关闭（链接仍然有效）',
  'collab.runtime.connected': (v) => `${v?.name} 已连接`,
  'collab.runtime.replaced': (v) => `${v?.oldName} 已由 ${v?.name} 替换`,
  'collab.runtime.replaceCompleted':
    '旧主机凭据已撤销，Agent 绑定已迁移。旧的活动任务已结算，已进入完成结算的结果已保留。',
  'collab.runtime.offers': (v) => `提供 ${v?.programs}`,
  'collab.runtime.done': '完成',
  'collab.runtime.createAgentOn': (v) => `在 ${v?.name} 上新建 Agent`,
  'collab.runtime.remoteUrl': '它的 Qwen Code 地址',
  'collab.runtime.remoteToken': '它的访问令牌',
  'collab.runtime.remoteCwd': '那台电脑上的项目目录',
  'collab.runtime.program': '执行程序',
  'collab.runtime.allowHttp': '允许 HTTP 明文（仅可信网络，令牌和任务不加密）',
  'collab.runtime.connect': '连接',
  'collab.share.title': (v) => `分享 ${v?.name}`,
  'collab.share.description':
    '拿到令牌的人可以通过 A2A 给这个 Agent 派活。任务会在 Agent 当前分配的 Runtime 及其工作区中执行，并使用当前的指令和工具。之后的修改（包括在本机与已加入的 Runtime 之间迁移）也会作用于已发出的分享。',
  'collab.share.copy': '复制',
  'collab.share.copied': '已复制',
  'collab.share.done': '完成',
  'collab.share.create': '生成分享',
  'collab.share.endpoint': 'A2A 地址',
  'collab.share.token': '令牌',
  'collab.share.try': '试一下',
  'collab.share.once': '令牌只显示这一次，随时可以在这里撤销。',
  'collab.share.onceUntil': (v) =>
    `令牌只显示这一次，${v?.date} 失效，随时可以在这里撤销。`,
  'collab.share.loopback':
    '这个地址只在本机可用。请用别人能访问到的地址打开 Web Shell，再生成分享。',
  'collab.share.active': (v) => `已分享（${v?.count ?? 0}）`,
  'collab.share.until': (v) => `有效至 ${v?.date}`,
  'collab.share.revoke': '撤销',
  'collab.agent.share': '分享',
  'collab.tabs.agents': 'Agent',
  'collab.tabs.squads': '小队',
  'collab.tabs.runtime': 'Runtime',
  'collab.tabs.agentsHint':
    'Agent 是你新建的队友，每个都跑在某个 Runtime 上、用一个程序。在任何对话里 @ 它就能叫它来，它也能再叫别的 Agent。',
  'collab.tabs.runtimeHint':
    'Runtime 是运行 Agent 的电脑：这台电脑，以及用链接加入的其他电脑。',
  'collab.tabs.squadsHint':
    '小队由一个负责人和它分派工作的成员组成。在任意对话里 @ 小队，负责人拆分工作并汇报结果。',
  'collab.agent.new': '新建 Agent',
  'collab.agent.roles': '角色模板',
  'collab.agent.mentionIt': '在对话中 @',
  'collab.agent.more': (v) => `${v?.name} 的更多操作`,
  'collab.agent.configure': '配置',
  'collab.agent.pause': '停用',
  'collab.agent.resume': '启用',
  'collab.agent.retire': '退役',
  'collab.agent.retireConfirm': (v) =>
    `退役 ${v?.name}？它不会再接任务。已有消息保留，名字也会保留，别人不能冒用。`,
  'collab.agent.joins': (v) => `加入 ${v?.project} 的团队。`,
  'collab.agent.nameHelp': '显示在对话里，用 @名字 把它叫进来。',
  'collab.agent.role': '从角色开始',
  'collab.agent.roleNone': '不使用角色',
  'collab.agent.roleHint':
    '.qwen/agents 里的角色提供基础指令和工具，下面写的内容在它之上补充。',
  'collab.agent.instructions': '工作说明（可选）',
  'collab.agent.instructionsHint': '它负责什么，结果怎么交回来。',
  'collab.agent.description': '其他 Agent 什么时候该找它（可选）',
  'collab.agent.concurrency': '同时处理的对话数',
  'collab.agent.concurrencyInvalid': '同时处理的对话数必须在 1 到 8 之间。',
  'collab.agent.runsOn': '运行在',
  'collab.agent.thisComputer': '这台电脑',
  'collab.agent.cwdUnknown': '尚未上报目录',
  'collab.agent.hostPersona':
    '远程 Agent 使用执行环境的模型和此处填写的指令，不支持本地角色与模型覆盖。',
  'collab.agent.runsOnHint':
    '加入的 Runtime 在它自己的目录里工作（显示在名字下方），这里的文件不会复制过去。',
  'collab.agent.programLocal': '只能在加入的 Runtime 上运行',
  'collab.agent.programMissing': '这个 Runtime 上没有检测到',
  'collab.error.dispatchAfterSave': (v) =>
    `更改已保存，但后台处理失败：${v?.error}`,
  'collab.agent.afterCreate': '在对话里 @ 它，它就开始工作。',
  'collab.noWorkspace': '先打开一个工作区，才能和 Agent 协作。',
  'collab.agent.empty': '还没有 Agent。新建一个，然后在任意对话里 @ 它。',
  'collab.runtime.localNote':
    '这台电脑。它上面的 Agent 用 Qwen Code 在这个工作区里运行。',
  'collab.runtime.remoteNote':
    '加入了这个工作区的另一台电脑。分配给它的 Agent 在那边运行。',
  'collab.runtime.programs': '程序',
  'collab.runtime.empty': '还没有 Runtime。',
  'collab.runtime.emptyHint':
    '添加一个 Runtime，让另一台电脑运行 Agent，再在它上面新建 Agent。',
  'collab.runtime.badAddress': '请填写类似 http://192.168.1.8:4170 的地址。',
  'collab.run.failed': (v) => `${v?.agent} 出错停止了`,
  'collab.run.steps': (v) => `${v?.agent} 的步骤`,
  'collab.mention.provider': 'Agent',
  'collab.mention.newAgent': '新建 Agent…',
  'collab.mention.noAttachments': '暂时不能把附件发给 Agent，请先用文字发起。',
  'collab.mention.rosterUnavailable': '无法加载 Agent 列表，请重试。',
  'collab.agentStatus.idle': '空闲',
  'collab.agentStatus.working': '正在工作',
  'collab.agentStatus.offline': 'Runtime 离线',
  'collab.agentStatus.error': '需要处理',
  'collab.agentStatus.paused': '已停用',
  'collab.agentStatus.retired': '已退役',
  'collab.sharedThreads': 'Agent 协作',
  'collab.approval.title': (v) => `${v?.agent} 想运行一个工具`,
  'collab.agent.waiting': (v) => `${v?.count} 项等待中`,
  'collab.form.cancel': '取消',
  'collab.config.description': '职责描述',
  'collab.config.descriptionHint': '例如：检查代码并向负责人汇报问题',
  'collab.config.instructions': '工作指令',
  'collab.config.instructionsHint':
    '说明工作方式和输出要求；指令不能扩大工具权限',
  'collab.config.agentType': '角色模板',
  'collab.config.workspaceDefault': '使用工作区默认配置',
  'collab.config.model': '模型',
  'collab.config.maxRuns': '同时处理的对话数',
  'collab.config.note': '清空字段后使用角色模板的默认配置。',
  'collab.config.save': '保存配置',
  'collab.agentStatus.online': '在线',
  'collab.config.runtimes': '执行主机',
  'collab.config.runtimesHint': '不选择外部主机时，由本机执行。',
  'collab.runtime.folder': '工作目录',
  'collab.runtime.agents': '关联 Agent',
  'collab.runtime.running': '执行中',
  'collab.runtime.queued': '排队中',
  'collab.runtime.technical': '技术详情',
  'collab.runtime.id': (v) => `主机标识：${v?.id}`,
  'collab.runtime.sessions': (v) => `会话数：${v?.count}`,
  'collab.runtime.lastSeen': (v) => `最近心跳：${v?.time}`,
  'collab.runtime.replace': '替换主机',
  'collab.runtime.remove': '移除',
  'collab.runtime.removeConfirm': (v) =>
    `确定移除“${v?.name}”吗？只绑定到它的 Agent 会切回这台电脑，正在执行的任务会停止。`,
  // --- runtime join (agents page) ---
  'collab.runtime.methodJoin': '加入协调方',
  'collab.runtime.joinDescription':
    '让这台电脑成为另一个 Qwen Code 的 Runtime：粘贴对方在「Runtime › 添加 Runtime」里给出的加入链接和令牌。',
  'collab.runtime.joinLink': '加入链接',
  'collab.runtime.joinToken': '加入令牌',
  'collab.runtime.joinBadLink':
    '这不是加入链接，格式应为 https://host:4170/join/<workspace>。',
  'collab.runtime.joinConnected': (v) =>
    `这台电脑已作为 Runtime 加入 ${v?.server}。`,
  'collab.runtime.notSavedHere': (v) =>
    `这台电脑已加入，但没能保存这次连接，重启或重新加载工作区后不会自动重连${v?.error ? `：${v.error}` : ''}。${v?.recorded === 'true' ? '再运行一次同样的加入命令即可保存。' : ''}`,
  'collab.runtime.notSavedThere': (v) =>
    `那台电脑已连接，但没能保存这次连接，重启或重新加载工作区后不会自动重连${v?.error ? `：${v.error}` : '。'}`,
  'collab.runtime.joinTimedOut': (v) =>
    `这台电脑的守护进程没有应答${v?.error ? `（${v.error}）` : ''}，它可能仍在加入：请先在协调方确认。如果没有加入，再试一次同样的加入：若守护进程记录了本次加入的令牌，重跑会沿用这次尝试已完成的部分继续；若令牌被拒绝，则需要新的令牌。`,
  'collab.runtime.joinFailed': (v) => `这台电脑的加入请求：${v?.error ?? ''}`,
  'collab.runtime.connectingHint':
    '正在连接 Runtime…会离开本页的操作要等它完成。',
  'collab.runtime.joinNeedsHttp':
    '这个加入链接使用 HTTP 明文。如果网络可信，请勾选“允许 HTTP 明文”；否则请使用 HTTPS 链接。',
  'collab.runtime.joinCli': '也可以在这台电脑的终端里运行：',
};

export const COLLAB_MESSAGES_RU: Record<string, CollabMessage> = {
  'collab.codex.scope':
    'Локальный Codex · Только это сообщение; доступно чтение файлов проекта',
  'collab.codex.unavailable': 'Codex недоступен. Установите или обновите CLI',
  'collab.codex.invalid':
    'Сначала выберите @codex в этом чате, затем введите обычный текст.',
  'agents.description':
    'Управляйте повторно используемыми определениями агентов для задач, Agent Teams и @-упоминаний в чате.',
  'collab.elapsed.seconds': (v) => `${v?.count ?? 0} с`,
  'collab.elapsed.minutes': (v) =>
    `${v?.minutes ?? 0} мин ${v?.seconds ?? 0} с`,
  'collab.run.queued': (v) =>
    `${v?.agent} в очереди и начнёт, когда освободится`,
  'collab.run.queuedBehind': (v) =>
    `${v?.agent} в очереди, впереди ${v?.count}`,
  'collab.run.stopping': (v) => `Остановка ${v?.agent}…`,
  'collab.run.stalled': (v) =>
    `${v?.agent} не показывает прогресса уже ${v?.elapsed}. Возможно, застрял.`,
  'collab.run.stop': 'Остановить',
  'collab.remote.openSession': 'Открыть сеанс',
  'collab.remote.recentMessages': 'Последние сообщения с хоста агента',
  'collab.remote.unavailable':
    'Удалённый сеанс недоступен через это подключение.',
  'collab.remote.empty': 'Сообщений пока нет.',
  'collab.run.retry': 'Повторить',
  'collab.run.retrying': 'Повтор…',
  'collab.run.dismiss': 'Скрыть',
  'collab.run.pendingRecord':
    'Этот ответ появится в чате, когда текущий ответ завершится.',
  'collab.session.working': (v) => `${v?.agent} работает…`,
  'collab.session.thinking': (v) => `${v?.agent} думает…`,
  'collab.session.awaitingApproval': (v) =>
    `${v?.agent} ждёт вашего подтверждения`,
  'collab.session.offline': (v) => `Runtime ${v?.agent} не в сети`,
  'collab.session.cancelled': (v) => `${v?.agent} остановлен`,
  'collab.session.stopAll': 'Остановить всех агентов',
  'collab.squad.new': 'Новый отряд',
  'collab.squad.empty': 'Отрядов пока нет.',
  'collab.squad.name': 'Имя',
  'collab.squad.nameHint': 'Вызывается как @name в чатах',
  'collab.squad.calledAs': (v) => `Вызывается как @${v?.name} в чатах`,
  'collab.squad.description': 'Описание (необязательно)',
  'collab.squad.instructions': 'Инструкции лидеру (необязательно)',
  'collab.squad.leader': 'Лидер',
  'collab.squad.leads': 'ведёт',
  'collab.squad.leaderPick': 'Выберите лидера',
  'collab.squad.members': 'Участники',
  'collab.squad.role': 'Роль (необязательно)',
  'collab.squad.save': 'Сохранить отряд',
  'collab.squad.edit': 'Изменить',
  'collab.squad.retire': 'Вывести',
  'collab.squad.retireConfirm': (v) =>
    `Вывести отряд «${v?.name}»? История сохранится, новую работу он не берёт.`,
  'collab.squad.retired': 'Выведен',
  'collab.squad.needsLeader': 'Нужен новый лидер',
  'collab.squad.leaderPaused': 'Лидер на паузе',
  'collab.squad.summary': (v) =>
    `Лидер ${v?.leader} · ${v?.count} ${ruPlural(v?.count, 'участник', 'участника', 'участников')}`,
  'collab.squad.engagement': (v) => `Отряд ${v?.squad}`,
  'collab.squad.memberWorking': 'работает',
  'collab.squad.memberReplied': 'ответил',
  'collab.squad.leaderDeciding': 'решает',
  'collab.mention.squad': 'Отряд',
  'collab.mention.noSession':
    'Не удалось начать сессию для этого сообщения. Попробуйте снова.',
  'collab.runtime.addTitle': 'Добавить runtime',
  'collab.runtime.addDescription':
    'Пусть другой компьютер запускает агентов Qwen Code для этой рабочей области.',
  'collab.runtime.replaceTitle': (v) => `Заменить ${v?.name}`,
  'collab.runtime.replaceDescription': (v) =>
    `Замените ${v?.name} новым хостом с помощью одноразовой команды присоединения.`,
  'collab.runtime.replaceEffects':
    'После регистрации нового хоста старые учётные данные отзываются, а привязки агентов переносятся на новый хост. Выполняющиеся или отменяемые задачи на старом хосте завершаются ошибкой; результаты, уже доходящие до финализации, сохраняются.',
  'collab.runtime.replaceRecovery': (v) =>
    `Возобновление замены ${v?.name} (${v?.id}). Истечение ссылки не отменяет ожидающую замену и не откатывает перенесённые привязки. Если команда истечёт, создайте здесь новую и выполните её на машине-замене.`,
  'collab.runtime.refreshReplacement': 'Обновить команду замены',
  'collab.runtime.methodCommand': 'Выполнить одну команду там',
  'collab.runtime.methodExisting': 'У меня есть адрес и токен',
  'collab.runtime.address':
    'Адрес этого компьютера, как его видит другой компьютер',
  'collab.runtime.addressHint':
    'Другой компьютер подключается к этому адресу, поэтому он должен быть доступен оттуда.',
  'collab.runtime.loopbackHint':
    'localhost работает только на этом компьютере. Используйте сетевой адрес (например http://192.168.1.8:4170), чтобы другой компьютер мог достучаться.',
  'collab.runtime.generate': 'Создать команду присоединения',
  'collab.runtime.runThis':
    'На другом компьютере выполните это в папке проекта:',
  'collab.runtime.noQwen': 'Qwen Code там не установлен? Подойдёт и это:',
  'collab.runtime.copy': 'Копировать',
  'collab.runtime.copied': 'Скопировано',
  'collab.runtime.expires': (v) =>
    `Ссылка одноразовая и истекает через ${v?.minutes ?? 0} мин.`,
  'collab.runtime.httpHint':
    'Используется обычный HTTP, поэтому применяйте только в доверенной сети.',
  'collab.runtime.waiting': 'Ожидание подключения…',
  'collab.runtime.waitingFor': (v) =>
    `Уже ${v?.seconds ?? 0} с. Обновится само, когда подключится.`,
  'collab.runtime.closeKeepLink': 'Закрыть (ссылка продолжит работать)',
  'collab.runtime.connected': (v) => `${v?.name} подключён`,
  'collab.runtime.replaced': (v) => `${v?.oldName} заменён на ${v?.name}`,
  'collab.runtime.replaceCompleted':
    'Старые учётные данные отозваны, привязки агентов перенесены. Старые активные запуски завершены; результаты, уже доходящие до финализации, сохранены.',
  'collab.runtime.offers': (v) => `Предлагает ${v?.programs}`,
  'collab.runtime.done': 'Готово',
  'collab.runtime.createAgentOn': (v) => `Создать агента на ${v?.name}`,
  'collab.runtime.remoteUrl': 'Его адрес Qwen Code',
  'collab.runtime.remoteToken': 'Его токен доступа',
  'collab.runtime.remoteCwd': 'Папка проекта на том компьютере',
  'collab.runtime.program': 'Программа',
  'collab.runtime.allowHttp':
    'Разрешить обычный HTTP (только доверенные сети; токен и задачи не шифруются)',
  'collab.runtime.connect': 'Подключить',
  'collab.share.title': (v) => `Поделиться ${v?.name}`,
  'collab.share.description':
    'Любой, у кого есть токен, может отправлять этому агенту работу по A2A. Она выполняется там, куда агент сейчас назначен, в рабочей области этого runtime, с текущими инструкциями и инструментами. Позднейшие изменения — включая перенос между этим компьютером и присоединённым runtime — действуют и для уже выданных доступов.',
  'collab.share.copy': 'Копировать',
  'collab.share.copied': 'Скопировано',
  'collab.share.done': 'Готово',
  'collab.share.create': 'Создать ссылку',
  'collab.share.endpoint': 'Эндпоинт A2A',
  'collab.share.token': 'Токен',
  'collab.share.try': 'Попробовать',
  'collab.share.once':
    'Токен показывается только сейчас; отозвать его можно здесь в любой момент.',
  'collab.share.onceUntil': (v) =>
    `Токен показывается только сейчас. Истекает ${v?.date}; отозвать его можно здесь в любой момент.`,
  'collab.share.loopback':
    'Этот адрес работает только на этом компьютере. Откройте Web Shell через адрес, доступный вызывающей стороне, затем создайте доступ.',
  'collab.share.active': (v) => `Активные доступы (${v?.count ?? 0})`,
  'collab.share.until': (v) => `до ${v?.date}`,
  'collab.share.revoke': 'Отозвать',
  'collab.agent.share': 'Поделиться',
  'collab.tabs.agents': 'Агенты',
  'collab.tabs.squads': 'Отряды',
  'collab.tabs.runtime': 'Runtime',
  'collab.tabs.agentsHint':
    'Агенты — товарищи, которых вы создаёте. Каждый работает на runtime с одной программой. @ агента в любом разговоре, чтобы привлечь его; он может привлечь других.',
  'collab.tabs.runtimeHint':
    'Runtime — компьютеры, на которых работают агенты: этот и те, что присоединились по ссылке.',
  'collab.tabs.squadsHint':
    'Отряд — лидер и агенты, которым он передаёт работу. @ отряд в любом чате, и лидер распределит работу и отчитается.',
  'collab.agent.new': 'Новый агент',
  'collab.agent.roles': 'Шаблоны ролей',
  'collab.agent.mentionIt': 'Упомянуть в чате',
  'collab.agent.more': (v) => `Другие действия для ${v?.name}`,
  'collab.agent.configure': 'Настроить',
  'collab.agent.pause': 'Пауза',
  'collab.agent.resume': 'Продолжить',
  'collab.agent.retire': 'Вывести',
  'collab.agent.retireConfirm': (v) =>
    `Вывести ${v?.name}? Он больше не берёт работу. Сообщения остаются, имя резервируется, чтобы никто не мог писать от его лица.`,
  'collab.agent.joins': (v) => `Вступает в команду для ${v?.project}.`,
  'collab.agent.nameHelp':
    'Показывается в разговорах. Упомяните через @name, чтобы привлечь.',
  'collab.agent.role': 'Начать с роли',
  'collab.agent.roleNone': 'Без роли',
  'collab.agent.roleHint':
    'Роль из .qwen/agents задаёт базовые инструкции и инструменты; написанное ниже дополняет их.',
  'collab.agent.instructions': 'Рабочие инструкции (необязательно)',
  'collab.agent.instructionsHint':
    'За что отвечает и как должен возвращать результаты.',
  'collab.agent.description':
    'Когда другие агенты должны его привлекать? (необязательно)',
  'collab.agent.concurrency': 'Разговоров одновременно',
  'collab.agent.concurrencyInvalid':
    'Число одновременных разговоров должно быть от 1 до 8.',
  'collab.agent.runsOn': 'Работает на',
  'collab.agent.thisComputer': 'Этот компьютер',
  'collab.agent.cwdUnknown': 'Папка ещё не сообщена',
  'collab.agent.hostPersona':
    'Удалённые агенты используют модель runtime и ваши инструкции здесь. Локальные переопределения роли и модели недоступны.',
  'collab.agent.runsOnHint':
    'Присоединённый runtime работает в своей папке, показанной под его именем. Файлы отсюда туда не копируются.',
  'collab.agent.programLocal': 'Работает только на присоединённом runtime',
  'collab.agent.programMissing': 'Не найдено на этом runtime',
  'collab.error.dispatchAfterSave': (v) =>
    `Изменение сохранено, но фоновая обработка не удалась: ${v?.error}`,
  'collab.agent.afterCreate':
    'Он начнёт работать, когда вы упомянете его в разговоре.',
  'collab.noWorkspace': 'Откройте рабочую область, чтобы работать с агентами.',
  'collab.agent.empty':
    'Агентов пока нет. Создайте одного, затем @ его в любом разговоре.',
  'collab.runtime.localNote':
    'Этот компьютер. Его агенты работают в этой рабочей области с Qwen Code.',
  'collab.runtime.remoteNote':
    'Другой компьютер, присоединившийся к этой рабочей области. Назначенные ему агенты работают там.',
  'collab.runtime.programs': 'Программы',
  'collab.runtime.empty': 'Runtime пока нет.',
  'collab.runtime.emptyHint':
    'Добавьте runtime, чтобы другой компьютер запускал агентов, затем создайте агента на нём.',
  'collab.runtime.badAddress': 'Введите адрес вида http://192.168.1.8:4170.',
  'collab.run.failed': (v) => `${v?.agent} остановился с ошибкой`,
  'collab.run.steps': (v) => `Шаги ${v?.agent}`,
  'collab.mention.provider': 'Агенты',
  'collab.mention.newAgent': 'Новый агент…',
  'collab.mention.noAttachments':
    'Вложения пока нельзя отправить агенту. Начните с текста.',
  'collab.mention.rosterUnavailable':
    'Не удалось загрузить список агентов. Повторите попытку.',
  'collab.agentStatus.idle': 'Ожидание',
  'collab.agentStatus.working': 'Работает',
  'collab.agentStatus.offline': 'Runtime не в сети',
  'collab.agentStatus.error': 'Требует внимания',
  'collab.agentStatus.paused': 'На паузе',
  'collab.agentStatus.retired': 'Выведен',
  'collab.sharedThreads': 'Совместная работа агентов',
  'collab.approval.title': (v) => `${v?.agent} хочет запустить инструмент`,
  'collab.agent.waiting': (v) => `${v?.count} в ожидании`,
  'collab.form.cancel': 'Отмена',
  'collab.config.description': 'Роль',
  'collab.config.descriptionHint':
    'Например: проверять код и сообщать о проблемах лидеру',
  'collab.config.instructions': 'Инструкции',
  'collab.config.instructionsHint':
    'Как работать и что сдавать. Инструкции не расширяют доступ к инструментам.',
  'collab.config.agentType': 'Шаблон роли',
  'collab.config.workspaceDefault': 'По умолчанию рабочей области',
  'collab.config.model': 'Модель',
  'collab.config.maxRuns': 'Разговоров одновременно',
  'collab.config.note':
    'Оставьте поле пустым, чтобы использовать значение шаблона роли по умолчанию.',
  'collab.config.save': 'Сохранить',
  'collab.agentStatus.online': 'В сети',
  'collab.config.runtimes': 'Работает на',
  'collab.config.runtimesHint':
    'Если машина не выбрана, его запускает этот компьютер.',
  'collab.runtime.folder': 'Рабочая папка',
  'collab.runtime.agents': 'Агенты',
  'collab.runtime.running': 'Выполняется',
  'collab.runtime.queued': 'В очереди',
  'collab.runtime.technical': 'Технические сведения',
  'collab.runtime.id': (v) => `ID runtime: ${v?.id}`,
  'collab.runtime.sessions': (v) => `Сессии: ${v?.count}`,
  'collab.runtime.lastSeen': (v) => `Последний heartbeat: ${v?.time}`,
  'collab.runtime.replace': 'Заменить Host',
  'collab.runtime.remove': 'Удалить',
  'collab.runtime.removeConfirm': (v) =>
    `Удалить «${v?.name}»? Агенты, назначенные только ему, перейдут на этот компьютер, а его активные запуски остановятся.`,
  'collab.runtime.methodJoin': 'Присоединиться к координатору',
  'collab.runtime.joinDescription':
    'Сделайте этот компьютер runtime другого Qwen Code: вставьте ссылку присоединения и токен, показанные там в Runtime › Добавить runtime.',
  'collab.runtime.joinLink': 'Ссылка присоединения',
  'collab.runtime.joinToken': 'Токен присоединения',
  'collab.runtime.joinBadLink':
    'Это не ссылка присоединения. Она выглядит как https://host:4170/join/<workspace>.',
  'collab.runtime.joinConnected': (v) =>
    `Этот компьютер присоединился к ${v?.server} как Runtime.`,
  'collab.runtime.notSavedHere': (v) =>
    `Этот компьютер присоединился, но не смог сохранить соединение, поэтому не переподключится после перезапуска или перезагрузки рабочей области${v?.error ? `: ${v.error}` : '.'}`,
  'collab.runtime.notSavedThere': (v) =>
    `Тот компьютер подключился, но не смог сохранить соединение, поэтому не переподключится после перезапуска или перезагрузки рабочей области${v?.error ? `: ${v.error}` : '.'}`,
  'collab.runtime.joinTimedOut': (v) =>
    `Нет ответа от демона этого компьютера${v?.error ? ` (${v.error})` : ''}. Он всё ещё может присоединяться: сначала проверьте на координаторе, с новым токеном присоединения, если он не присоединился.`,
  'collab.runtime.joinFailed': (v) =>
    `Присоединение этого компьютера: ${v?.error ?? ''}`,
  'collab.runtime.connectingHint':
    'Подключение runtime… Действия, которые покидают эту страницу, ждут завершения.',
  'collab.runtime.joinNeedsHttp':
    'Эта ссылка присоединения использует обычный HTTP. Отметьте «Разрешить обычный HTTP», если сеть доверенная, или используйте ссылку HTTPS.',
  'collab.runtime.joinCli': 'Или из терминала на этом компьютере:',
};

export const COLLAB_MESSAGES_AR: Record<string, CollabMessage> = {
  'collab.codex.scope':
    'Codex المحلي · تُرسل هذه الرسالة فقط ويمكنه قراءة ملفات المشروع',
  'collab.codex.unavailable': 'Codex غير متاح، ثبّت أو حدّث واجهة سطر الأوامر',
  'collab.codex.invalid':
    'اختر @codex أولاً في هذه الجلسة ثم أدخل نصًا عاديًا.',
  'agents.description':
    'إدارة تعريفات الوكلاء القابلة لإعادة الاستخدام للمهام وفرق الوكلاء والتعاون عبر الإشارة بـ @ في المحادثة.',
  'collab.elapsed.seconds': (v) => `${v?.count ?? 0}ث`,
  'collab.elapsed.minutes': (v) => `${v?.minutes ?? 0}د ${v?.seconds ?? 0}ث`,
  'collab.run.queued': (v) =>
    `${v?.agent} في قائمة الانتظار وسيبدأ عندما يتفرغ`,
  'collab.run.queuedBehind': (v) =>
    `${v?.agent} في الانتظار، وأمامه ${v?.count}`,
  'collab.run.stopping': (v) => `جارٍ إيقاف ${v?.agent}…`,
  'collab.run.stalled': (v) =>
    `لم يُظهر ${v?.agent} أي تقدم منذ ${v?.elapsed}. قد يكون عالقاً.`,
  'collab.run.stop': 'إيقاف',
  'collab.remote.openSession': 'فتح الجلسة',
  'collab.remote.recentMessages': 'الرسائل الأخيرة من مضيف الوكيل',
  'collab.remote.unavailable': 'الجلسة البعيدة غير متاحة عبر هذا الاتصال.',
  'collab.remote.empty': 'لا توجد رسائل بعد.',
  'collab.run.retry': 'إعادة المحاولة',
  'collab.run.retrying': 'جارٍ إعادة المحاولة…',
  'collab.run.dismiss': 'تجاهل',
  'collab.run.pendingRecord':
    'سيظهر هذا الرد في المحادثة عند انتهاء الرد الحالي.',
  'collab.session.working': (v) => `${v?.agent} يعمل…`,
  'collab.session.thinking': (v) => `${v?.agent} يفكّر…`,
  'collab.session.awaitingApproval': (v) => `${v?.agent} ينتظر موافقتك`,
  'collab.session.offline': (v) => `بيئة تشغيل ${v?.agent} غير متصلة`,
  'collab.session.cancelled': (v) => `تم إيقاف ${v?.agent}`,
  'collab.session.stopAll': 'إيقاف جميع الوكلاء',
  'collab.squad.new': 'فريق جديد',
  'collab.squad.empty': 'لا توجد فرق بعد.',
  'collab.squad.name': 'الاسم',
  'collab.squad.nameHint': 'يُستدعى بصيغة @name في المحادثات',
  'collab.squad.calledAs': (v) => `يُستدعى بصيغة @${v?.name} في المحادثات`,
  'collab.squad.description': 'الوصف (اختياري)',
  'collab.squad.instructions': 'تعليمات للقائد (اختياري)',
  'collab.squad.leader': 'القائد',
  'collab.squad.leads': 'يقود',
  'collab.squad.leaderPick': 'اختر قائداً',
  'collab.squad.members': 'الأعضاء',
  'collab.squad.role': 'الدور (اختياري)',
  'collab.squad.save': 'حفظ الفريق',
  'collab.squad.edit': 'تعديل',
  'collab.squad.retire': 'إحالة للتقاعد',
  'collab.squad.retireConfirm': (v) =>
    `هل تريد إحالة الفريق "${v?.name}" للتقاعد؟ سيحتفظ بسجله ولن يستقبل أعمالاً جديدة.`,
  'collab.squad.retired': 'متقاعد',
  'collab.squad.needsLeader': 'يحتاج إلى قائد جديد',
  'collab.squad.leaderPaused': 'القائد متوقف مؤقتاً',
  'collab.squad.summary': (v) => `القائد ${v?.leader} · ${v?.count} أعضاء`,
  'collab.squad.engagement': (v) => `الفريق ${v?.squad}`,
  'collab.squad.memberWorking': 'يعمل',
  'collab.squad.memberReplied': 'أجاب',
  'collab.squad.leaderDeciding': 'يقرّر',
  'collab.mention.squad': 'فريق',
  'collab.mention.noSession': 'تعذر بدء جلسة لهذه الرسالة. حاول مرة أخرى.',
  'collab.runtime.addTitle': 'إضافة بيئة تشغيل',
  'collab.runtime.addDescription':
    'السماح لحاسوب آخر بتشغيل وكلاء Qwen Code لمساحة العمل هذه.',
  'collab.runtime.replaceTitle': (v) => `استبدال ${v?.name}`,
  'collab.runtime.replaceDescription': (v) =>
    `استبدال ${v?.name} بمضيف جديد باستخدام أمر انضمام لمرة واحدة.`,
  'collab.runtime.replaceEffects':
    'بعد تسجيل المضيف الجديد، تُبطَل بيانات الاعتماد القديمة وتنتقل ارتباطات الوكلاء إلى المضيف الجديد. تفشل المهام قيد التشغيل أو الإلغاء على المضيف القديم؛ وتُحفظ النتائج التي يجري إنهاؤها.',
  'collab.runtime.replaceRecovery': (v) =>
    `جارٍ استئناف استبدال ${v?.name} (${v?.id}). لا يلغي انتهاء صلاحية الرابط الاستبدال المعلق ولا يتراجع عن الارتباطات المنقولة. إذا انتهت صلاحية الأمر، أنشئ أمراً جديداً هنا وشغّله على الجهاز البديل.`,
  'collab.runtime.refreshReplacement': 'تحديث أمر الاستبدال',
  'collab.runtime.methodCommand': 'تشغيل أمر واحد هناك',
  'collab.runtime.methodExisting': 'لدي عنوانه ورمزه',
  'collab.runtime.address': 'عنوان هذا الحاسوب كما يراه الحاسوب الآخر',
  'collab.runtime.addressHint':
    'يتصل الحاسوب الآخر بهذا العنوان، لذا يكفي أن يكون قابلاً للوصول من هناك.',
  'collab.runtime.loopbackHint':
    'يعمل localhost على هذا الحاسوب فقط. استخدم عنوانه على الشبكة (مثل http://192.168.1.8:4170) ليتمكن الحاسوب الآخر من الوصول إليه.',
  'collab.runtime.generate': 'إنشاء أمر انضمام',
  'collab.runtime.runThis': 'على الحاسوب الآخر، شغّل هذا في مجلد المشروع:',
  'collab.runtime.noQwen': 'Qwen Code غير مثبّت هناك؟ يعمل هذا أيضاً:',
  'collab.runtime.copy': 'نسخ',
  'collab.runtime.copied': 'تم النسخ',
  'collab.runtime.expires': (v) =>
    `يعمل الرابط لمرة واحدة وتنتهي صلاحيته خلال ${v?.minutes ?? 0} دقيقة.`,
  'collab.runtime.httpHint':
    'يستخدم HTTP غير مشفّر، لذا استخدمه فقط على شبكة تثق بها.',
  'collab.runtime.waiting': 'في انتظار اتصاله…',
  'collab.runtime.waitingFor': (v) =>
    `${v?.seconds ?? 0}ث حتى الآن. سيتحدث هذا تلقائياً عند الاتصال.`,
  'collab.runtime.closeKeepLink': 'إغلاق (يظل الرابط صالحاً)',
  'collab.runtime.connected': (v) => `تم اتصال ${v?.name}`,
  'collab.runtime.replaced': (v) => `تم استبدال ${v?.oldName} بـ ${v?.name}`,
  'collab.runtime.replaceCompleted':
    'تم إبطال بيانات الاعتماد القديمة وترحيل ارتباطات الوكلاء. تمت تسوية التشغيلات النشطة القديمة؛ وحُفظت النتائج التي كانت قيد الإنهاء.',
  'collab.runtime.offers': (v) => `يوفّر ${v?.programs}`,
  'collab.runtime.done': 'تم',
  'collab.runtime.createAgentOn': (v) => `إنشاء وكيل على ${v?.name}`,
  'collab.runtime.remoteUrl': 'عنوان Qwen Code الخاص به',
  'collab.runtime.remoteToken': 'رمز الوصول الخاص به',
  'collab.runtime.remoteCwd': 'مجلد المشروع على ذلك الحاسوب',
  'collab.runtime.program': 'البرنامج',
  'collab.runtime.allowHttp':
    'السماح بـ HTTP العادي (للشبكات الموثوقة فقط؛ الرمز والمهام غير مشفرة)',
  'collab.runtime.connect': 'اتصال',
  'collab.share.title': (v) => `مشاركة ${v?.name}`,
  'collab.share.description':
    'يمكن لأي شخص لديه الرمز إرسال عمل إلى هذا الوكيل عبر A2A. يعمل حيثما هو معيّن حالياً، في مساحة عمل بيئة التشغيل تلك، بتعليماته وأدواته الحالية. وتسري التغييرات اللاحقة — بما في ذلك نقله بين هذا الحاسوب وبيئة تشغيل منضمة — على المشاركات الصادرة بالفعل.',
  'collab.share.copy': 'نسخ',
  'collab.share.copied': 'تم النسخ',
  'collab.share.done': 'تم',
  'collab.share.create': 'إنشاء رابط',
  'collab.share.endpoint': 'نقطة نهاية A2A',
  'collab.share.token': 'الرمز',
  'collab.share.try': 'جرّبه',
  'collab.share.once': 'يظهر الرمز الآن فقط؛ يمكنك إبطاله هنا في أي وقت.',
  'collab.share.onceUntil': (v) =>
    `يظهر الرمز الآن فقط. تنتهي صلاحيته في ${v?.date}؛ ويمكنك إبطاله هنا في أي وقت.`,
  'collab.share.loopback':
    'يعمل هذا العنوان على هذا الحاسوب فقط. افتح Web Shell عبر عنوان يمكن للمتصل الوصول إليه، ثم أنشئ المشاركة.',
  'collab.share.active': (v) => `المشاركات النشطة (${v?.count ?? 0})`,
  'collab.share.until': (v) => `حتى ${v?.date}`,
  'collab.share.revoke': 'إبطال',
  'collab.agent.share': 'مشاركة',
  'collab.tabs.agents': 'الوكلاء',
  'collab.tabs.squads': 'الفرق',
  'collab.tabs.runtime': 'بيئات التشغيل',
  'collab.tabs.agentsHint':
    'الوكلاء هم زملاء فريق تنشئهم. يعمل كل منهم على بيئة تشغيل ببرنامج واحد. أشر إلى الوكيل بـ @ في أي محادثة لإحضاره؛ ويمكنه إحضار آخرين.',
  'collab.tabs.runtimeHint':
    'بيئات التشغيل هي الحواسيب التي يعمل عليها الوكلاء: هذا الحاسوب، وأي حاسوب انضم برابط.',
  'collab.tabs.squadsHint':
    'يتكون الفريق من قائد ووكلاء يسند إليهم العمل. أشر إلى الفريق بـ @ في أي محادثة وسيتولى القائد تقسيم العمل ورفع النتائج.',
  'collab.agent.new': 'وكيل جديد',
  'collab.agent.roles': 'قوالب الأدوار',
  'collab.agent.mentionIt': 'إشارة في المحادثة',
  'collab.agent.more': (v) => `مزيد من الإجراءات لـ ${v?.name}`,
  'collab.agent.configure': 'تهيئة',
  'collab.agent.pause': 'إيقاف مؤقت',
  'collab.agent.resume': 'استئناف',
  'collab.agent.retire': 'إحالة للتقاعد',
  'collab.agent.retireConfirm': (v) =>
    `إحالة ${v?.name} للتقاعد؟ لن يستقبل مزيداً من العمل. ستبقى رسائله واسمه محجوزين فلا يمكن لأحد غيره النشر بهويته.`,
  'collab.agent.joins': (v) => `ينضم إلى فريق ${v?.project}.`,
  'collab.agent.nameHelp': 'يظهر في المحادثات. أشر إليه بـ @name لإحضاره.',
  'collab.agent.role': 'ابدأ من دور',
  'collab.agent.roleNone': 'بدون دور',
  'collab.agent.roleHint':
    'يوفر الدور من .qwen/agents التعليمات والأدوات الأساسية؛ وما تكتبه أدناه يضاف إليه.',
  'collab.agent.instructions': 'تعليمات العمل (اختياري)',
  'collab.agent.instructionsHint': 'ما المسؤول عنه وكيف يجب أن يسلم النتائج.',
  'collab.agent.description': 'متى ينبغي للوكلاء الآخرين إحضاره؟ (اختياري)',
  'collab.agent.concurrency': 'المحادثات المتزامنة',
  'collab.agent.concurrencyInvalid':
    'يجب أن يكون عدد المحادثات المتزامنة بين 1 و8.',
  'collab.agent.runsOn': 'يعمل على',
  'collab.agent.thisComputer': 'هذا الحاسوب',
  'collab.agent.cwdUnknown': 'لم يُبلغ عن المجلد بعد',
  'collab.agent.hostPersona':
    'يستخدم الوكلاء البعيدون نموذج بيئة التشغيل وتعليماتك هنا. وتجاوزات الدور والنموذج المحلية غير متاحة.',
  'collab.agent.runsOnHint':
    'تعمل بيئة التشغيل المنضمة في مجلدها الخاص الظاهر تحت اسمها. ولا تُنسخ الملفات هنا إليها.',
  'collab.agent.programLocal': 'يعمل فقط على بيئة تشغيل منضمة',
  'collab.agent.programMissing': 'غير موجود على بيئة التشغيل هذه',
  'collab.error.dispatchAfterSave': (v) =>
    `تم حفظ التغيير، ولكن فشلت المعالجة في الخلفية: ${v?.error}`,
  'collab.agent.afterCreate': 'يبدأ العمل عندما تشير إليه في محادثة.',
  'collab.noWorkspace': 'افتح مساحة عمل للتعاون مع الوكلاء.',
  'collab.agent.empty':
    'لا يوجد وكلاء بعد. أنشئ واحداً، ثم أشر إليه بـ @ في أي محادثة.',
  'collab.runtime.localNote':
    'هذا الحاسوب. يعمل وكلاؤه في مساحة العمل هذه باستخدام Qwen Code.',
  'collab.runtime.remoteNote':
    'حاسوب آخر انضم إلى مساحة العمل هذه. يعمل الوكلاء المعينون له هناك.',
  'collab.runtime.programs': 'البرامج',
  'collab.runtime.empty': 'لا توجد بيئة تشغيل بعد.',
  'collab.runtime.emptyHint':
    'أضف بيئة تشغيل للسماح لحاسوب آخر بتشغيل الوكلاء، ثم أنشئ وكيلاً عليها.',
  'collab.runtime.badAddress': 'أدخل عنواناً مثل http://192.168.1.8:4170.',
  'collab.run.failed': (v) => `توقف ${v?.agent} بسبب خطأ`,
  'collab.run.steps': (v) => `خطوات ${v?.agent}`,
  'collab.mention.provider': 'الوكلاء',
  'collab.mention.newAgent': 'وكيل جديد…',
  'collab.mention.noAttachments':
    'لا يمكن إرسال مرفقات إلى وكيل بعد. أرسل نصاً للبدء.',
  'collab.mention.rosterUnavailable':
    'تعذر تحميل قائمة الوكلاء. حاول مرة أخرى.',
  'collab.agentStatus.idle': 'خامل',
  'collab.agentStatus.working': 'يعمل',
  'collab.agentStatus.offline': 'بيئة التشغيل غير متصلة',
  'collab.agentStatus.error': 'يتطلب انتباهاً',
  'collab.agentStatus.paused': 'متوقف مؤقتاً',
  'collab.agentStatus.retired': 'متقاعد',
  'collab.sharedThreads': 'تعاون الوكلاء',
  'collab.approval.title': (v) => `يريد ${v?.agent} تشغيل أداة`,
  'collab.agent.waiting': (v) => `${v?.count} بانتظار الرد`,
  'collab.form.cancel': 'إلغاء',
  'collab.config.description': 'الدور',
  'collab.config.descriptionHint':
    'مثال: مراجعة الكود والإبلاغ عن المشكلات للقائد',
  'collab.config.instructions': 'التعليمات',
  'collab.config.instructionsHint':
    'كيفية العمل وما المطلوب تسليمه. لا يمكن للتعليمات توسيع صلاحيات الأدوات.',
  'collab.config.agentType': 'قالب الدور',
  'collab.config.workspaceDefault': 'افتراضي مساحة العمل',
  'collab.config.model': 'النموذج',
  'collab.config.maxRuns': 'المحادثات المتزامنة',
  'collab.config.note': 'اترك الحقل فارغاً لاستخدام افتراضي قالب الدور.',
  'collab.config.save': 'حفظ',
  'collab.agentStatus.online': 'متصل',
  'collab.config.runtimes': 'يعمل على',
  'collab.config.runtimesHint': 'عند عدم اختيار أي جهاز، يشغّله هذا الحاسوب.',
  'collab.runtime.folder': 'مجلد العمل',
  'collab.runtime.agents': 'الوكلاء',
  'collab.runtime.running': 'قيد التشغيل',
  'collab.runtime.queued': 'في الانتظار',
  'collab.runtime.technical': 'تفاصيل تقنية',
  'collab.runtime.id': (v) => `معرّف بيئة التشغيل: ${v?.id}`,
  'collab.runtime.sessions': (v) => `الجلسات: ${v?.count}`,
  'collab.runtime.lastSeen': (v) => `آخر نبضة اتصال: ${v?.time}`,
  'collab.runtime.replace': 'استبدال المضيف',
  'collab.runtime.remove': 'إزالة',
  'collab.runtime.removeConfirm': (v) =>
    `إزالة “${v?.name}”؟ سينتقل الوكلاء المعيّنون له فقط إلى هذا الحاسوب، وستتوقف تشغيلاته النشطة.`,
  'collab.runtime.methodJoin': 'الانضمام إلى منسّق',
  'collab.runtime.joinDescription':
    'اجعل هذا الحاسوب بيئة تشغيل لـ Qwen Code آخر: الصق رابط الانضمام والرمز المعروضين هناك تحت بيئات التشغيل ‹ إضافة بيئة تشغيل.',
  'collab.runtime.joinLink': 'رابط الانضمام',
  'collab.runtime.joinToken': 'رمز الانضمام',
  'collab.runtime.joinBadLink':
    'هذا ليس رابط انضمام. يبدو مثل https://host:4170/join/<workspace>.',
  'collab.runtime.joinConnected': (v) =>
    `انضم هذا الحاسوب إلى ${v?.server} كبيئة تشغيل.`,
  'collab.runtime.notSavedHere': (v) =>
    `انضم هذا الحاسوب، لكن تعذر حفظ الاتصال، ولن يعيد الاتصال تلقائياً بعد إعادة التشغيل أو إعادة تحميل مساحة العمل${v?.error ? `: ${v.error}` : ''}.${v?.recorded === 'true' ? ' أعد تشغيل أمر الانضمام نفسه لحفظه.' : ''}`,
  'collab.runtime.notSavedThere': (v) =>
    `اتصل ذلك الحاسوب، لكن تعذر حفظ الاتصال، ولن يعيد الاتصال تلقائياً بعد إعادة التشغيل أو إعادة تحميل مساحة العمل${v?.error ? `: ${v.error}` : '.'}`,
  'collab.runtime.joinTimedOut': (v) =>
    `لا توجد استجابة من الخادم الخفي لهذا الحاسوب${v?.error ? ` (${v.error})` : ''}. قد يكون لا يزال قيد الانضمام: تحقق من المنسّق قبل المحاولة مجدداً برمز انضمام جديد إذا لم ينضم.`,
  'collab.runtime.joinFailed': (v) => `انضمام هذا الحاسوب: ${v?.error ?? ''}`,
  'collab.runtime.connectingHint':
    'جارٍ توصيل بيئة تشغيل… الإجراءات التي تغادر هذه الصفحة ستنتظر حتى يكتمل.',
  'collab.runtime.joinNeedsHttp':
    'يستخدم رابط الانضمام هذا HTTP غير مشفّر. حدّد “السماح بـ HTTP العادي” إذا كانت هذه الشبكة موثوقة، أو استخدم رابط HTTPS.',
  'collab.runtime.joinCli': 'أو من طرفية على هذا الحاسوب:',
};
