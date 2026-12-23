/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live Voice strings: the call dialog and its setup card. Kept out of the
 * main dictionary so the read-only transcript build can drop them — an
 * exported transcript can never render these surfaces, yet every reader of an
 * exported file downloads the whole dictionary. `vite.lib.config.ts` resolves
 * this module to `messages.transcript-stub.ts` in `--mode transcript`.
 */
type LiveMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const LIVE_MESSAGES_EN: Record<string, LiveMessage> = {
  'live.feed.unsupported': 'On-demand screenshots only',
  'live.feed.idle': 'Screen ready for your call',
  'live.feed.starting': 'Connecting live screen…',
  'live.feed.streaming': 'Live screen · ask about what you see',
  'live.feed.stopped': 'Live screen stopped',
  'live.feed.error': 'Screen feed failed. Share again to retry.',
  'live.more': 'More',
  'live.captions': 'Captions',
  'live.captions.you': 'You',
  'live.feed.keepOpen': 'Keep this page and call open for live screen sharing.',
  'live.title': 'Live Voice',
  'live.open': 'Open Live Voice',
  'live.manage': 'Manage active Live Voice',
  'live.readyDescription':
    'Qwen Live Host and every required permission are ready.',
  'live.setupDescription':
    'Install Qwen Live Host and complete every permission before Live Voice can start.',
  'live.noFallback':
    'This daemon only supports Live Voice through Qwen Live Host; it never falls back to a reduced no-Appshot mode.',
  'live.shortcutHint': (v) => `Global shortcut: ${v?.shortcut ?? ''}`,
  'live.browser.connect': 'Talk in this browser',
  'live.browser.connecting': 'Connecting microphone…',
  'live.browser.requirement.host': 'This browser tab',
  'live.browser.level': 'Microphone level',
  'live.browser.levelMuted': 'Microphone muted',
  'live.browser.levelDropping':
    'Microphone is live, but audio is not reaching the daemon',
  'live.browser.requirement.runtime': 'Live runtime',
  'live.browser.takeOver': 'Take over in this tab',
  'live.browser.disconnect': 'Release microphone',
  'live.browser.setupDescription':
    'Use this browser tab as the microphone and speaker for Live Voice.',
  'live.browser.readyDescription':
    'This tab is the microphone and speaker for Live Voice.',
  'live.browser.otherTabDescription':
    'Another Web Shell tab is the microphone and speaker for Live Voice.',
  'live.browser.headphonesHint':
    'Headphones give the best result: they keep the reply out of the microphone.',
  'live.browser.startScreenShare': 'Share screen',
  'live.browser.stopScreenShare': 'Stop sharing screen',
  'live.browser.sharing': 'Screen shared',
  'live.browser.sharingNamed': (v) => `${v?.target ?? 'Screen'}`,
  'live.browser.screenRequested':
    'Qwen asked to see your screen. Share one to let it look.',
  'live.browser.lookedAtScreen': 'Qwen looked at your screen.',
  'live.browser.closed.occupied':
    'Another Live Voice endpoint is already connected.',
  'live.browser.closed.supersededNative':
    'Qwen Live Host took over Live Voice from this tab.',
  'live.browser.closed.supersededTab':
    'Another Web Shell tab took over Live Voice.',
  'live.browser.closed.refused':
    'Live Voice is turned off, or this workspace is not trusted.',
  'live.browser.closed.microphone': 'The microphone could not be opened.',
  'live.browser.mic.blocked':
    'Microphone blocked. Allow microphone access for this site in your browser and for the browser in your device settings, then retry.',
  'live.browser.mic.missing':
    'No compatible microphone found. Connect or select a microphone and retry.',
  'live.browser.mic.busy':
    'The microphone may be busy. Close other apps or tabs using it and retry.',
  'live.browser.mic.insecure':
    'Microphone access requires a secure page. Open Web Shell over HTTPS or, on the same device, via localhost or 127.0.0.1.',
  'live.browser.mic.unsupported':
    'This browser does not support microphone capture. Update it or try another browser.',
  'live.browser.mic.sampleRate': (v) =>
    `The browser audio sample rate is ${v?.actual} Hz. Live Voice requires ${v?.required} Hz. Try another browser or audio device.`,
  'live.browser.mic.audioInit':
    'Audio could not start. Check your audio devices and retry.',
  'live.browser.closed.lost': 'The Live Voice connection was lost.',
  'settings.liveShortcut.capture': 'Press shortcut',
  'settings.liveShortcut.clear': 'Clear',
  'settings.liveShortcut.off': 'Off',
  'settings.liveSetup.title': 'Qwen Live',
  'settings.liveSetup.experimental': 'Experimental',
  'settings.liveSetup.description':
    'Talk to Qwen from anywhere on this Mac with Realtime voice, Appshot, and task handoff.',
  'settings.liveSetup.browserDescription':
    'Talk to Qwen with Realtime voice and task handoff, using this browser as the microphone and speaker.',
  'settings.liveSetup.enable': 'Enable Qwen Live',
  'settings.liveSetup.apiKey': 'DashScope Realtime API key',
  'settings.liveSetup.apiKeyPlaceholder': 'Enter a DashScope API key',
  'settings.liveSetup.apiKeyReplace': 'Enter a new key to replace it',
  'settings.liveSetup.keyFromModel':
    'The selected model uses the API key from its model provider configuration.',
  'settings.liveSetup.keyFromEnv': (v) =>
    `Read from the ${v?.env ?? ''} environment variable of the selected model.`,
  'settings.liveSetup.keyFromEnvMissing': (v) =>
    `The selected model reads its key from ${v?.env ?? ''}, which is not set in the daemon's environment.`,
  'settings.liveSetup.model': 'Realtime model',
  'settings.liveSetup.modelHint':
    'Pick “Other model id…” to use any Realtime model.',
  'settings.liveSetup.modelCustom': 'Other model id…',
  'settings.liveSetup.endpoint': 'Realtime endpoint',
  'settings.liveSetup.endpointUnchanged': 'Unchanged — keep the saved endpoint',
  'settings.liveSetup.endpointHint':
    'The OpenAI-compatible base URL of your key’s region or dedicated domain. Clear the field to use the default (Beijing).',
  'settings.liveSetup.endpointFromRoute':
    "Follows the base URL of the selected model's modelProviders route.",
  'settings.liveSetup.voice': 'Voice',
  'settings.liveSetup.voiceHint':
    'A voice name of the selected model. It is checked with the provider when Live Voice is on.',
  'settings.liveSetup.appliesNextCall': 'Applies to the next call.',
  'settings.liveSetup.configured': 'Configured',
  'settings.liveSetup.notConfigured': 'Required',
  'settings.liveSetup.save': 'Save',
  'settings.liveSetup.removeKey': 'Remove key',
  'settings.liveSetup.shortcut': 'Global shortcut',
  'settings.liveSetup.host': 'Qwen Live Host',
  'settings.liveSetup.openHost': 'Open Host',
  'settings.liveSetup.retry': 'Retry',
  'settings.liveSetup.permission.microphone': 'Microphone',
  'settings.liveSetup.permission.accessibility': 'Accessibility',
  'settings.liveSetup.permission.screenRecording': 'Screen recording',
  'settings.liveSetup.permissionHint':
    'Complete any pending permission prompts in Qwen Live Host. Live stays unavailable until every permission is ready.',
  'settings.liveSetup.requirement.ready': 'Ready',
  'settings.liveSetup.requirement.missing': 'Missing',
  'settings.liveSetup.requirement.denied': 'Not allowed',
  'settings.liveSetup.requirement.unavailable': 'Unavailable',
  'settings.liveSetup.requirement.checking': 'Checking',
  'settings.liveSetup.install.missing': 'Waiting to install',
  'settings.liveSetup.install.checking': 'Checking installation…',
  'settings.liveSetup.install.downloading': 'Downloading signed Host…',
  'settings.liveSetup.install.verifying': 'Verifying signature and checksum…',
  'settings.liveSetup.install.installing': 'Installing…',
  'settings.liveSetup.install.launching': 'Opening Host…',
  'settings.liveSetup.install.installed': 'Installed',
  'settings.liveSetup.install.error': 'Setup needs attention',
  'settings.liveSetup.confirmTitle': 'Enable experimental Qwen Live?',
  'settings.liveSetup.confirmDescription':
    'Qwen Code will download, verify, install, and open the signed Qwen Live Host app. macOS will then ask you to grant Microphone, Accessibility, and Screen Recording access.',
  'settings.liveSetup.conflict':
    'Settings changed elsewhere while you were editing. Your draft has not been saved. Load the latest settings and review your changes before saving.',
  'settings.liveSetup.reloadSettings': 'Discard draft and load latest settings',
  'settings.liveSetup.keyRemovalPending': 'Key will be removed on save',
  'settings.liveSetup.undoRemoveKey': 'Undo removal',
  'settings.liveSetup.cancel': 'Cancel',
  'settings.liveSetup.confirm': 'Enable and install',
  'live.providerConfig':
    'Check the model and API key in Live settings before starting a call.',
  'live.refresh': 'Refresh status',
  'live.startOrResume': 'Start or resume',
  'live.newConversation': 'New conversation',
  'live.stop': 'Stop Live',
  'live.muteInput': 'Mute microphone',
  'live.unmuteInput': 'Unmute microphone',
  'live.muteOutput': 'Mute speaker',
  'live.unmuteOutput': 'Unmute speaker',
  'live.state.unavailable': 'Voice chat unavailable',
  'live.state.idle': 'Ready for voice chat',
  'live.state.starting': 'Preparing voice chat…',
  'live.state.listening': 'Listening',
  'live.state.thinking': 'Thinking',
  'live.state.speaking': 'Speaking',
  'live.state.stopping': 'Stopping…',
  'live.state.error': 'Voice chat stopped',
  'live.requirement.host': 'Qwen Live Host',
  'live.requirement.microphone': 'Microphone',
  'live.requirement.accessibility': 'Accessibility',
  'live.requirement.screenRecording': 'Screen Recording',
  'live.requirement.audioInput': 'Audio input',
  'live.requirement.audioOutput': 'Audio output',
  'live.requirement.globalShortcut': 'Global shortcut',
  'live.requirement.appshot': 'Appshot',
  'live.requirement.provider': 'Realtime provider',
  'live.requirementState.ready': 'Ready',
  'live.requirementState.missing': 'Missing',
  'live.requirementState.denied': 'Not allowed',
  'live.requirementState.unavailable': 'Unavailable',
  'live.requirementState.checking': 'Checking',
};
export const LIVE_MESSAGES_JA: Record<string, LiveMessage> = {
  'live.feed.unsupported': 'スクリーンショットは要求時のみ',
  'live.feed.idle': '通話用の画面の準備ができました',
  'live.feed.starting': 'ライブ画面を接続中…',
  'live.feed.streaming': 'ライブ画面 · 見えているものについて質問',
  'live.feed.stopped': 'ライブ画面を停止しました',
  'live.feed.error':
    '画面の配信に失敗しました。再度共有してやり直してください。',
  'live.more': 'その他',
  'live.captions': '字幕',
  'live.captions.you': 'あなた',
  'live.feed.keepOpen':
    'ライブ画面共有を行うには、このページと通話を開いたままにしてください。',
  'live.title': 'ライブ音声',
  'live.open': 'Live Voice を開く',
  'live.manage': 'アクティブな Live Voice を管理',
  'live.readyDescription':
    'Qwen Live Host と必要なすべての権限の準備が完了しました。',
  'live.setupDescription':
    'Live Voice を開始するには、Qwen Live Host をインストールし、すべての権限を許可してください。',
  'live.noFallback':
    'このデーモンは Qwen Live Host 経由の Live Voice のみに対応しており、Appshot なしの縮退モードにフォールバックすることはありません。',
  'live.shortcutHint': (v) => `グローバルショートカット: ${v?.shortcut ?? ''}`,
  'live.browser.connect': 'このブラウザで話す',
  'live.browser.connecting': 'マイクを接続中…',
  'live.browser.requirement.host': 'このブラウザタブ',
  'live.browser.level': 'マイクレベル',
  'live.browser.levelMuted': 'マイクはミュート中',
  'live.browser.levelDropping':
    'マイクは動作していますが、音声がデーモンに届いていません',
  'live.browser.requirement.runtime': 'ライブランタイム',
  'live.browser.takeOver': 'このタブで引き継ぐ',
  'live.browser.disconnect': 'マイクを解放',
  'live.browser.setupDescription':
    'このブラウザタブを Live Voice のマイクとスピーカーとして使用します。',
  'live.browser.readyDescription':
    'このタブは Live Voice のマイクとスピーカーです。',
  'live.browser.otherTabDescription':
    '別の Web Shell タブが Live Voice のマイクとスピーカーを使用しています。',
  'live.browser.headphonesHint':
    'ヘッドホンを使うと最良の結果が得られます。応答音声がマイクに入らなくなります。',
  'live.browser.startScreenShare': '画面を共有',
  'live.browser.stopScreenShare': '画面共有を停止',
  'live.browser.sharing': '画面を共有しました',
  'live.browser.sharingNamed': (v) => `${v?.target ?? '画面'}`,
  'live.browser.screenRequested':
    'Qwen が画面の表示を求めています。画面を共有すると Qwen が確認できます。',
  'live.browser.lookedAtScreen': 'Qwen が画面を確認しました。',
  'live.browser.closed.occupied':
    '別の Live Voice エンドポイントが既に接続されています。',
  'live.browser.closed.supersededNative':
    'Qwen Live Host がこのタブから Live Voice を引き継ぎました。',
  'live.browser.closed.supersededTab':
    '別の Web Shell タブが Live Voice を引き継ぎました。',
  'live.browser.closed.refused':
    'ライブ音声がオフになっているか、このワークスペースが信頼されていません。',
  'live.browser.closed.microphone': 'マイクを開けませんでした。',
  'live.browser.mic.blocked':
    'マイクへのアクセスがブロックされています。ブラウザのサイト設定でこのサイトに、端末の設定でブラウザにマイクの使用を許可してから再試行してください。',
  'live.browser.mic.missing':
    '使用できるマイクが見つかりません。マイクを接続または選択してから再試行してください。',
  'live.browser.mic.busy':
    'マイクが使用中の可能性があります。マイクを使っている他のアプリやタブを閉じてから再試行してください。',
  'live.browser.mic.insecure':
    'マイクの使用には安全な接続が必要です。HTTPS で Web Shell を開いてください。同じ端末では localhost または 127.0.0.1 も使えます。',
  'live.browser.mic.unsupported':
    'このブラウザはマイク入力に対応していません。ブラウザを更新するか、別のブラウザをお試しください。',
  'live.browser.mic.sampleRate': (v) =>
    `ブラウザのサンプルレートは ${v?.actual} Hz です。ライブ音声には ${v?.required} Hz が必要です。別のブラウザや音声デバイスをお試しください。`,
  'live.browser.mic.audioInit':
    '音声の初期化に失敗しました。音声デバイスを確認してから再試行してください。',
  'live.browser.closed.lost': 'Live Voice の接続が切断されました。',
  'settings.liveShortcut.capture': 'ショートカットを押してください',
  'settings.liveShortcut.clear': 'クリア',
  'settings.liveShortcut.off': 'オフ',
  'settings.liveSetup.title': 'Qwen Live',
  'settings.liveSetup.experimental': '実験的',
  'settings.liveSetup.description':
    'Realtime 音声、Appshot、タスクの引き継ぎを使って、この Mac のどこからでも Qwen と話せます。',
  'settings.liveSetup.browserDescription':
    'このブラウザをマイクとスピーカーとして使い、Realtime 音声とタスクの引き継ぎで Qwen と話せます。',
  'settings.liveSetup.enable': 'Qwen Live を有効化',
  'settings.liveSetup.apiKey': 'DashScope Realtime API キー',
  'settings.liveSetup.apiKeyPlaceholder':
    'DashScope API キーを入力してください',
  'settings.liveSetup.apiKeyReplace': '置き換える新しいキーを入力してください',
  'settings.liveSetup.keyFromModel':
    '選択したモデルは、そのモデルプロバイダー設定の API キーを使用します。',
  'settings.liveSetup.keyFromEnv': (v) =>
    `読み取り元 ${v?.env ?? ''} 選択したモデルの環境変数。`,
  'settings.liveSetup.keyFromEnvMissing': (v) =>
    `選択したモデルのキーの読み取り元: ${v?.env ?? ''}、これはデーモンの環境に設定されていません。`,
  'settings.liveSetup.model': 'Realtime モデル',
  'settings.liveSetup.modelHint':
    '任意の Realtime モデルを使用するには「Other model id…」を選択してください。',
  'settings.liveSetup.modelCustom': 'その他のモデル ID…',
  'settings.liveSetup.endpoint': 'Realtime エンドポイント',
  'settings.liveSetup.endpointUnchanged':
    '変更なし — 保存済みのエンドポイントを維持',
  'settings.liveSetup.endpointHint':
    'キーのリージョンまたは専用ドメインの OpenAI 互換ベース URL です。デフォルト (北京) を使用する場合は、このフィールドを空にしてください。',
  'settings.liveSetup.endpointFromRoute':
    '選択したモデルの modelProviders ルートのベース URL に従います。',
  'settings.liveSetup.voice': '音声',
  'settings.liveSetup.voiceHint':
    '選択したモデルの音声名です。Live Voice がオンのときに、プロバイダーで検証されます。',
  'settings.liveSetup.appliesNextCall': '次回の呼び出しに適用されます。',
  'settings.liveSetup.configured': '設定済み',
  'settings.liveSetup.notConfigured': '必須',
  'settings.liveSetup.save': '保存',
  'settings.liveSetup.removeKey': 'キーを削除',
  'settings.liveSetup.shortcut': 'グローバルショートカット',
  'settings.liveSetup.host': 'Qwen Live Host',
  'settings.liveSetup.openHost': 'ホストを開く',
  'settings.liveSetup.retry': '再試行',
  'settings.liveSetup.permission.microphone': 'マイク',
  'settings.liveSetup.permission.accessibility': 'アクセシビリティ',
  'settings.liveSetup.permission.screenRecording': '画面収録',
  'settings.liveSetup.permissionHint':
    'Qwen Live Host で保留中の権限プロンプトをすべて完了してください。すべての権限が準備完了になるまで、Live は利用できません。',
  'settings.liveSetup.requirement.ready': '準備完了',
  'settings.liveSetup.requirement.missing': '未検出',
  'settings.liveSetup.requirement.denied': '許可されていません',
  'settings.liveSetup.requirement.unavailable': '利用不可',
  'settings.liveSetup.requirement.checking': '確認中',
  'settings.liveSetup.install.missing': 'インストール待ち',
  'settings.liveSetup.install.checking': 'インストールを確認しています…',
  'settings.liveSetup.install.downloading': '署名済み Host をダウンロード中…',
  'settings.liveSetup.install.verifying': '署名とチェックサムを検証中…',
  'settings.liveSetup.install.installing': 'インストール中…',
  'settings.liveSetup.install.launching': 'ホストを開いています…',
  'settings.liveSetup.install.installed': 'インストール済み',
  'settings.liveSetup.install.error': 'セットアップに注意が必要です',
  'settings.liveSetup.confirmTitle': '試験的な Qwen Live を有効にしますか？',
  'settings.liveSetup.confirmDescription':
    'Qwen Code は署名済みの Qwen Live Host アプリをダウンロード、検証、インストールして開きます。その後 macOS がマイク、アクセシビリティ、画面収録のアクセス許可を求めます。',
  'settings.liveSetup.conflict':
    '編集中に他の場所で設定が変更されました。下書きは保存されていません。最新の設定を読み込み、変更内容を確認してから保存してください。',
  'settings.liveSetup.reloadSettings': '下書きを破棄して最新の設定を読み込む',
  'settings.liveSetup.keyRemovalPending': 'キーは保存時に削除されます',
  'settings.liveSetup.undoRemoveKey': '削除を元に戻す',
  'settings.liveSetup.cancel': 'キャンセル',
  'settings.liveSetup.confirm': '有効化してインストール',
  'live.providerConfig':
    '通話を開始する前に、Live の設定でモデルと API キーを確認してください。',
  'live.refresh': 'ステータスを更新',
  'live.startOrResume': '開始または再開',
  'live.newConversation': '新しい会話',
  'live.stop': 'ライブを停止',
  'live.muteInput': 'マイクをミュート',
  'live.unmuteInput': 'マイクのミュートを解除',
  'live.muteOutput': 'スピーカーをミュート',
  'live.unmuteOutput': 'スピーカーのミュートを解除',
  'live.state.unavailable': '音声チャットは利用できません',
  'live.state.idle': '音声チャットの準備完了',
  'live.state.starting': '音声チャットを準備中…',
  'live.state.listening': 'リッスン中',
  'live.state.thinking': '思考中',
  'live.state.speaking': '発話中',
  'live.state.stopping': '停止中…',
  'live.state.error': '音声チャットを停止しました',
  'live.requirement.host': 'Qwen Live Host',
  'live.requirement.microphone': 'マイク',
  'live.requirement.accessibility': 'アクセシビリティ',
  'live.requirement.screenRecording': '画面収録',
  'live.requirement.audioInput': '音声入力',
  'live.requirement.audioOutput': '音声出力',
  'live.requirement.globalShortcut': 'グローバルショートカット',
  'live.requirement.appshot': 'Appshot',
  'live.requirement.provider': 'Realtime プロバイダー',
  'live.requirementState.ready': '準備完了',
  'live.requirementState.missing': '未検出',
  'live.requirementState.denied': '許可されていません',
  'live.requirementState.unavailable': '利用不可',
  'live.requirementState.checking': '確認中',
};

export const LIVE_MESSAGES_ZH: Record<string, LiveMessage> = {
  'live.feed.unsupported': '仅支持按需截图',
  'live.feed.idle': '画面就绪，等待通话',
  'live.feed.starting': '正在连接实时画面…',
  'live.feed.streaming': '实时画面已连接，可直接询问',
  'live.feed.stopped': '实时画面已停止',
  'live.feed.error': '画面连接失败，请重新共享。',
  'live.more': '更多',
  'live.captions': '字幕',
  'live.captions.you': '你',
  'live.feed.keepOpen': '实时共享画面时，请保持页面和通话开启。',
  'live.title': '实时语音',
  'live.open': '打开实时语音',
  'live.manage': '管理正在进行的实时语音',
  'live.readyDescription': 'Qwen Live Host 和所有必需权限均已就绪。',
  'live.setupDescription':
    '安装 Qwen Live Host 并完成全部授权后，才能使用实时语音。',
  'live.noFallback':
    '此 daemon 仅支持通过 Qwen Live Host 使用实时语音，不会降级为缺少 Appshot 的模式。',
  'live.shortcutHint': (v) => `全局快捷键：${v?.shortcut ?? ''}`,
  'live.browser.connect': '在此浏览器中通话',
  'live.browser.connecting': '正在连接麦克风…',
  'live.browser.requirement.host': '此浏览器标签页',
  'live.browser.level': '麦克风音量',
  'live.browser.levelMuted': '麦克风已静音',
  'live.browser.levelDropping': '麦克风正常，但音频没有送达 daemon',
  'live.browser.requirement.runtime': 'Live 运行时',
  'live.browser.takeOver': '在此标签页接管',
  'live.browser.disconnect': '释放麦克风',
  'live.browser.setupDescription':
    '将此浏览器标签页用作实时语音的麦克风和扬声器。',
  'live.browser.readyDescription': '此标签页正作为实时语音的麦克风和扬声器。',
  'live.browser.otherTabDescription':
    '另一个 Web Shell 标签页正作为实时语音的麦克风和扬声器。',
  'live.browser.headphonesHint':
    '建议佩戴耳机，避免回答的声音被麦克风再次收入。',
  'live.browser.startScreenShare': '共享屏幕',
  'live.browser.stopScreenShare': '停止共享屏幕',
  'live.browser.sharing': '正在共享屏幕',
  'live.browser.sharingNamed': (v) => `${v?.target ?? '屏幕'}`,
  'live.browser.screenRequested': 'Qwen 想看你的屏幕，共享后它才能查看。',
  'live.browser.lookedAtScreen': 'Qwen 查看了你的屏幕。',
  'live.browser.closed.occupied': '已有其他实时语音端连接。',
  'live.browser.closed.supersededNative':
    'Qwen Live Host 已从此标签页接管实时语音。',
  'live.browser.closed.supersededTab':
    '另一个 Web Shell 标签页已接管实时语音。',
  'live.browser.closed.refused': '实时语音未开启，或此工作区不受信任。',
  'live.browser.closed.microphone': '无法打开麦克风。',
  'live.browser.mic.blocked':
    '麦克风权限被阻止。请在浏览器的网站权限中允许使用麦克风，并在系统设置中允许浏览器使用麦克风，然后重试。',
  'live.browser.mic.missing': '未找到可用的麦克风。请连接或选择麦克风后重试。',
  'live.browser.mic.busy':
    '麦克风可能被占用。请关闭正在使用麦克风的其他应用或标签页后重试。',
  'live.browser.mic.insecure':
    '麦克风需要安全连接。请通过 HTTPS 打开 Web Shell；在本机也可使用 localhost 或 127.0.0.1。',
  'live.browser.mic.unsupported':
    '当前浏览器不支持麦克风采集。请更新或更换浏览器后重试。',
  'live.browser.mic.sampleRate': (v) =>
    `浏览器音频采样率为 ${v?.actual} Hz，实时语音需要 ${v?.required} Hz。请尝试更换浏览器或音频设备。`,
  'live.browser.mic.audioInit': '音频初始化失败。请检查音频设备后重试。',
  'live.browser.closed.lost': '实时语音连接已断开。',
  'settings.liveShortcut.capture': '请按下快捷键',
  'settings.liveShortcut.clear': '清除',
  'settings.liveShortcut.off': '关闭',
  'settings.liveSetup.title': 'Qwen Live',
  'settings.liveSetup.experimental': '实验性',
  'settings.liveSetup.description':
    '在这台 Mac 的任意界面通过 Realtime 语音、Appshot 和任务交接与 Qwen 对话。',
  'settings.liveSetup.browserDescription':
    '通过 Realtime 语音和任务交接与 Qwen 对话，由此浏览器充当麦克风和扬声器。',
  'settings.liveSetup.enable': '启用 Qwen Live',
  'settings.liveSetup.apiKey': 'DashScope Realtime API Key',
  'settings.liveSetup.apiKeyPlaceholder': '输入 DashScope API Key',
  'settings.liveSetup.apiKeyReplace': '输入新 Key 以替换当前配置',
  'settings.liveSetup.keyFromModel': '所选模型使用模型提供商配置中的 API Key。',
  'settings.liveSetup.keyFromEnv': (v) =>
    `从所选模型的环境变量 ${v?.env ?? ''} 读取。`,
  'settings.liveSetup.keyFromEnvMissing': (v) =>
    `所选模型从 ${v?.env ?? ''} 读取 key，但 daemon 的环境里没有设置它。`,
  'settings.liveSetup.model': 'Realtime 模型',
  'settings.liveSetup.modelHint': '选“其他模型 id…”可填写任意 Realtime 模型。',
  'settings.liveSetup.modelCustom': '其他模型 id…',
  'settings.liveSetup.endpoint': 'Realtime 接入地址',
  'settings.liveSetup.endpointUnchanged': '未修改，保留已保存的接入地址',
  'settings.liveSetup.endpointHint':
    '填写 Key 所属地域或专属域名的 OpenAI 兼容 baseUrl，清空后使用默认地址（北京）。',
  'settings.liveSetup.endpointFromRoute':
    '跟随所选模型在 modelProviders 中路由的 baseUrl。',
  'settings.liveSetup.voice': '音色',
  'settings.liveSetup.voiceHint':
    '所选模型的音色名称。开启 Live Voice 时保存前会先向 provider 校验。',
  'settings.liveSetup.appliesNextCall': '将在下一次通话生效。',
  'settings.liveSetup.configured': '已配置',
  'settings.liveSetup.notConfigured': '必填',
  'settings.liveSetup.save': '保存',
  'settings.liveSetup.removeKey': '移除 Key',
  'settings.liveSetup.shortcut': '全局快捷键',
  'settings.liveSetup.host': 'Qwen Live Host',
  'settings.liveSetup.openHost': '打开 Host',
  'settings.liveSetup.retry': '重试',
  'settings.liveSetup.permission.microphone': '麦克风',
  'settings.liveSetup.permission.accessibility': '辅助功能',
  'settings.liveSetup.permission.screenRecording': '屏幕录制',
  'settings.liveSetup.permissionHint':
    '请在 Qwen Live Host 中完成尚未授权的项目；全部权限就绪前 Live 不可使用。',
  'settings.liveSetup.requirement.ready': '已就绪',
  'settings.liveSetup.requirement.missing': '缺失',
  'settings.liveSetup.requirement.denied': '未授权',
  'settings.liveSetup.requirement.unavailable': '不可用',
  'settings.liveSetup.requirement.checking': '检查中',
  'settings.liveSetup.install.missing': '等待安装',
  'settings.liveSetup.install.checking': '正在检查安装…',
  'settings.liveSetup.install.downloading': '正在下载已签名 Host…',
  'settings.liveSetup.install.verifying': '正在校验签名和校验和…',
  'settings.liveSetup.install.installing': '正在安装…',
  'settings.liveSetup.install.launching': '正在打开 Host…',
  'settings.liveSetup.install.installed': '已安装',
  'settings.liveSetup.install.error': '安装需要处理',
  'settings.liveSetup.confirmTitle': '启用实验性 Qwen Live？',
  'settings.liveSetup.confirmDescription':
    'Qwen Code 将自动下载、校验、安装并打开已签名的 Qwen Live Host。之后 macOS 会要求授予麦克风、辅助功能和屏幕录制权限。',
  'settings.liveSetup.conflict':
    '编辑期间设置已在其他地方发生变化，当前草稿尚未保存。请加载最新设置，重新核对修改后再保存。',
  'settings.liveSetup.reloadSettings': '放弃草稿并加载最新设置',
  'settings.liveSetup.keyRemovalPending': '保存时将移除 Key',
  'settings.liveSetup.undoRemoveKey': '撤销移除',
  'settings.liveSetup.cancel': '取消',
  'settings.liveSetup.confirm': '启用并安装',
  'live.providerConfig': '请先在 Live 设置中检查模型和 API 密钥，再开始通话。',
  'live.refresh': '刷新状态',
  'live.startOrResume': '开始或继续',
  'live.newConversation': '新建对话',
  'live.stop': '停止实时语音',
  'live.muteInput': '麦克风静音',
  'live.unmuteInput': '取消麦克风静音',
  'live.muteOutput': '扬声器静音',
  'live.unmuteOutput': '取消扬声器静音',
  'live.state.unavailable': '实时语音不可用',
  'live.state.idle': '可以开始语音对话',
  'live.state.starting': '正在准备语音对话…',
  'live.state.listening': '正在聆听',
  'live.state.thinking': '思考中',
  'live.state.speaking': '正在回答',
  'live.state.stopping': '正在停止…',
  'live.state.error': '语音对话已停止',
  'live.requirement.host': 'Qwen Live Host',
  'live.requirement.microphone': '麦克风',
  'live.requirement.accessibility': '辅助功能',
  'live.requirement.screenRecording': '屏幕录制',
  'live.requirement.audioInput': '音频输入',
  'live.requirement.audioOutput': '音频输出',
  'live.requirement.globalShortcut': '全局快捷键',
  'live.requirement.appshot': 'Appshot',
  'live.requirement.provider': 'Realtime 模型服务',
  'live.requirementState.ready': '已就绪',
  'live.requirementState.missing': '未安装',
  'live.requirementState.denied': '未授权',
  'live.requirementState.unavailable': '不可用',
  'live.requirementState.checking': '检查中',
};

export const LIVE_MESSAGES_RU: Record<string, LiveMessage> = {
  'live.feed.unsupported': 'Только снимки по запросу',
  'live.feed.idle': 'Экран готов к звонку',
  'live.feed.starting': 'Подключение живого экрана…',
  'live.feed.streaming': 'Живой экран · спрашивайте о том, что видите',
  'live.feed.stopped': 'Живой экран остановлен',
  'live.feed.error':
    'Трансляция экрана не удалась. Поделитесь снова, чтобы повторить.',
  'live.more': 'Ещё',
  'live.captions': 'Субтитры',
  'live.captions.you': 'Вы',
  'live.feed.keepOpen':
    'Держите эту страницу и звонок открытыми для живой демонстрации экрана.',
  'live.title': 'Live Voice',
  'live.open': 'Открыть Live Voice',
  'live.manage': 'Управлять активным Live Voice',
  'live.readyDescription':
    'Qwen Live Host и все необходимые разрешения готовы.',
  'live.setupDescription':
    'Установите Qwen Live Host и выдайте все разрешения, прежде чем Live Voice сможет запуститься.',
  'live.noFallback':
    'Этот демон поддерживает Live Voice только через Qwen Live Host; он никогда не переходит в урезанный режим без Appshot.',
  'live.shortcutHint': (v) => `Глобальная комбинация: ${v?.shortcut ?? ''}`,
  'live.browser.connect': 'Говорить в этом браузере',
  'live.browser.connecting': 'Подключение микрофона…',
  'live.browser.requirement.host': 'Эта вкладка браузера',
  'live.browser.level': 'Уровень микрофона',
  'live.browser.levelMuted': 'Микрофон выключен',
  'live.browser.levelDropping':
    'Микрофон работает, но звук не доходит до демона',
  'live.browser.requirement.runtime': 'Live runtime',
  'live.browser.takeOver': 'Перехватить в этой вкладке',
  'live.browser.disconnect': 'Освободить микрофон',
  'live.browser.setupDescription':
    'Используйте эту вкладку браузера как микрофон и динамик для Live Voice.',
  'live.browser.readyDescription':
    'Эта вкладка — микрофон и динамик для Live Voice.',
  'live.browser.otherTabDescription':
    'Другая вкладка Web Shell — микрофон и динамик для Live Voice.',
  'live.browser.headphonesHint':
    'Наушники дают лучший результат: ответ не попадает в микрофон.',
  'live.browser.startScreenShare': 'Поделиться экраном',
  'live.browser.stopScreenShare': 'Остановить демонстрацию экрана',
  'live.browser.sharing': 'Экран демонстрируется',
  'live.browser.sharingNamed': (v) => `${v?.target ?? 'Экран'}`,
  'live.browser.screenRequested':
    'Qwen просит увидеть ваш экран. Поделитесь им, чтобы он мог посмотреть.',
  'live.browser.lookedAtScreen': 'Qwen посмотрел на ваш экран.',
  'live.browser.closed.occupied':
    'Другая конечная точка Live Voice уже подключена.',
  'live.browser.closed.supersededNative':
    'Qwen Live Host перехватил Live Voice из этой вкладки.',
  'live.browser.closed.supersededTab':
    'Другая вкладка Web Shell перехватила Live Voice.',
  'live.browser.closed.refused':
    'Live Voice выключен, или этой рабочей области нет доверия.',
  'live.browser.closed.microphone': 'Не удалось открыть микрофон.',
  'live.browser.mic.blocked':
    'Доступ к микрофону заблокирован. Разрешите сайту использовать микрофон в браузере, а браузеру — в настройках устройства. Затем повторите попытку.',
  'live.browser.mic.missing':
    'Подходящий микрофон не найден. Подключите или выберите микрофон и повторите попытку.',
  'live.browser.mic.busy':
    'Возможно, микрофон занят. Закройте другие приложения или вкладки, которые его используют, и повторите попытку.',
  'live.browser.mic.insecure':
    'Для доступа к микрофону откройте Web Shell по HTTPS. На том же устройстве можно использовать localhost или 127.0.0.1.',
  'live.browser.mic.unsupported':
    'Браузер не поддерживает запись с микрофона. Обновите его или попробуйте другой браузер.',
  'live.browser.mic.sampleRate': (v) =>
    `Частота дискретизации в браузере — ${v?.actual} Гц, а для Live Voice требуется ${v?.required} Гц. Попробуйте другой браузер или аудиоустройство.`,
  'live.browser.mic.audioInit':
    'Не удалось запустить звук. Проверьте аудиоустройства и повторите попытку.',
  'live.browser.closed.lost': 'Соединение Live Voice потеряно.',
  'settings.liveShortcut.capture': 'Нажмите комбинацию',
  'settings.liveShortcut.clear': 'Очистить',
  'settings.liveShortcut.off': 'Выкл',
  'settings.liveSetup.title': 'Qwen Live',
  'settings.liveSetup.experimental': 'Экспериментально',
  'settings.liveSetup.description':
    'Говорите с Qwen с любого места на этом Mac с Realtime-голосом, Appshot и передачей задач.',
  'settings.liveSetup.browserDescription':
    'Говорите с Qwen с Realtime-голосом и передачей задач, используя этот браузер как микрофон и динамик.',
  'settings.liveSetup.enable': 'Включить Qwen Live',
  'settings.liveSetup.apiKey': 'Ключ DashScope Realtime API',
  'settings.liveSetup.apiKeyPlaceholder': 'Введите ключ DashScope API',
  'settings.liveSetup.apiKeyReplace': 'Введите новый ключ, чтобы заменить',
  'settings.liveSetup.keyFromModel':
    'Выбранная модель использует API-ключ из конфигурации её провайдера.',
  'settings.liveSetup.keyFromEnv': (v) =>
    `Читается из переменной окружения ${v?.env ?? ''} выбранной модели.`,
  'settings.liveSetup.keyFromEnvMissing': (v) =>
    `Выбранная модель читает ключ из ${v?.env ?? ''}, которая не задана в окружении демона.`,
  'settings.liveSetup.model': 'Realtime-модель',
  'settings.liveSetup.modelHint':
    'Выберите «Другой id модели…», чтобы использовать любую Realtime-модель.',
  'settings.liveSetup.modelCustom': 'Другой id модели…',
  'settings.liveSetup.endpoint': 'Realtime-эндпоинт',
  'settings.liveSetup.endpointUnchanged':
    'Без изменений — оставить сохранённый эндпоинт',
  'settings.liveSetup.endpointHint':
    'Совместимый с OpenAI base URL региона вашего ключа или выделенного домена. Очистите поле, чтобы использовать значение по умолчанию (Пекин).',
  'settings.liveSetup.endpointFromRoute':
    'Следует base URL маршрута выбранной модели в modelProviders.',
  'settings.liveSetup.voice': 'Голос',
  'settings.liveSetup.voiceHint':
    'Имя голоса выбранной модели. Проверяется у провайдера, когда Live Voice включён.',
  'settings.liveSetup.appliesNextCall': 'Применится к следующему звонку.',
  'settings.liveSetup.configured': 'Настроено',
  'settings.liveSetup.notConfigured': 'Обязательно',
  'settings.liveSetup.save': 'Сохранить',
  'settings.liveSetup.removeKey': 'Удалить ключ',
  'settings.liveSetup.shortcut': 'Глобальная комбинация',
  'settings.liveSetup.host': 'Qwen Live Host',
  'settings.liveSetup.openHost': 'Открыть Host',
  'settings.liveSetup.retry': 'Повторить',
  'settings.liveSetup.permission.microphone': 'Микрофон',
  'settings.liveSetup.permission.accessibility': 'Универсальный доступ',
  'settings.liveSetup.permission.screenRecording': 'Запись экрана',
  'settings.liveSetup.permissionHint':
    'Завершите ожидающие запросы разрешений в Qwen Live Host. Live недоступен, пока все разрешения не будут готовы.',
  'settings.liveSetup.requirement.ready': 'Готово',
  'settings.liveSetup.requirement.missing': 'Отсутствует',
  'settings.liveSetup.requirement.denied': 'Не разрешено',
  'settings.liveSetup.requirement.unavailable': 'Недоступно',
  'settings.liveSetup.requirement.checking': 'Проверка',
  'settings.liveSetup.install.missing': 'Ожидание установки',
  'settings.liveSetup.install.checking': 'Проверка установки…',
  'settings.liveSetup.install.downloading': 'Загрузка подписанного Host…',
  'settings.liveSetup.install.verifying':
    'Проверка подписи и контрольной суммы…',
  'settings.liveSetup.install.installing': 'Установка…',
  'settings.liveSetup.install.launching': 'Открытие Host…',
  'settings.liveSetup.install.installed': 'Установлено',
  'settings.liveSetup.install.error': 'Установка требует внимания',
  'settings.liveSetup.confirmTitle': 'Включить экспериментальный Qwen Live?',
  'settings.liveSetup.confirmDescription':
    'Qwen Code скачает, проверит, установит и откроет подписанное приложение Qwen Live Host. Затем macOS попросит доступ к микрофону, универсальному доступу и записи экрана.',
  'settings.liveSetup.conflict':
    'Настройки изменились в другом месте, пока вы редактировали. Черновик не сохранён. Загрузите последние настройки и проверьте изменения перед сохранением.',
  'settings.liveSetup.reloadSettings':
    'Отбросить черновик и загрузить последние настройки',
  'settings.liveSetup.keyRemovalPending': 'Ключ будет удалён при сохранении',
  'settings.liveSetup.undoRemoveKey': 'Отменить удаление',
  'settings.liveSetup.cancel': 'Отмена',
  'settings.liveSetup.confirm': 'Включить и установить',
  'live.providerConfig':
    'Перед звонком проверьте модель и ключ API в настройках Live.',
  'live.refresh': 'Обновить статус',
  'live.startOrResume': 'Начать или продолжить',
  'live.newConversation': 'Новый разговор',
  'live.stop': 'Остановить Live',
  'live.muteInput': 'Выключить микрофон',
  'live.unmuteInput': 'Включить микрофон',
  'live.muteOutput': 'Выключить динамик',
  'live.unmuteOutput': 'Включить динамик',
  'live.state.unavailable': 'Голосовой чат недоступен',
  'live.state.idle': 'Готов к голосовому чату',
  'live.state.starting': 'Подготовка голосового чата…',
  'live.state.listening': 'Слушает',
  'live.state.thinking': 'Думает',
  'live.state.speaking': 'Говорит',
  'live.state.stopping': 'Остановка…',
  'live.state.error': 'Голосовой чат остановлен',
  'live.requirement.host': 'Qwen Live Host',
  'live.requirement.microphone': 'Микрофон',
  'live.requirement.accessibility': 'Универсальный доступ',
  'live.requirement.screenRecording': 'Запись экрана',
  'live.requirement.audioInput': 'Аудиовход',
  'live.requirement.audioOutput': 'Аудиовыход',
  'live.requirement.globalShortcut': 'Глобальная комбинация',
  'live.requirement.appshot': 'Appshot',
  'live.requirement.provider': 'Realtime-провайдер',
  'live.requirementState.ready': 'Готово',
  'live.requirementState.missing': 'Отсутствует',
  'live.requirementState.denied': 'Не разрешено',
  'live.requirementState.unavailable': 'Недоступно',
  'live.requirementState.checking': 'Проверка',
};

export const LIVE_MESSAGES_AR: Record<string, LiveMessage> = {
  'live.feed.unsupported': 'لقطات عند الطلب فقط',
  'live.feed.idle': 'الشاشة جاهزة لمكالمتك',
  'live.feed.starting': 'جارٍ توصيل الشاشة المباشرة…',
  'live.feed.streaming': 'شاشة مباشرة · اسأل عما تراه',
  'live.feed.stopped': 'توقفت الشاشة المباشرة',
  'live.feed.error': 'فشل بث الشاشة. شارك مجدداً للمحاولة مرة أخرى.',
  'live.more': 'المزيد',
  'live.captions': 'الترجمة النصية',
  'live.captions.you': 'أنت',
  'live.feed.keepOpen':
    'أبقِ هذه الصفحة والمكالمة مفتوحتين لمشاركة الشاشة المباشرة.',
  'live.title': 'الصوت المباشر',
  'live.open': 'فتح الصوت المباشر',
  'live.manage': 'إدارة الصوت المباشر النشط',
  'live.readyDescription': 'Qwen Live Host وجميع الأذونات المطلوبة جاهزة.',
  'live.setupDescription':
    'ثبّت Qwen Live Host وأكمل كل الأذونات قبل بدء الصوت المباشر.',
  'live.noFallback':
    'يدعم هذا الخادم الخفي الصوت المباشر عبر Qwen Live Host فقط؛ ولا يتراجع أبداً إلى وضع مختصر دون Appshot.',
  'live.shortcutHint': (v) => `الاختصار العام: ${v?.shortcut ?? ''}`,
  'live.browser.connect': 'تحدّث في هذا المتصفح',
  'live.browser.connecting': 'جارٍ توصيل الميكروفون…',
  'live.browser.requirement.host': 'تبويب المتصفح هذا',
  'live.browser.level': 'مستوى الميكروفون',
  'live.browser.levelMuted': 'الميكروفون مكتوم',
  'live.browser.levelDropping':
    'الميكروفون يعمل، لكن الصوت لا يصل إلى الخادم الخفي',
  'live.browser.requirement.runtime': 'بيئة التشغيل المباشر',
  'live.browser.takeOver': 'الاستلام في هذا التبويب',
  'live.browser.disconnect': 'تحرير الميكروفون',
  'live.browser.setupDescription':
    'استخدم تبويب المتصفح هذا كميكروفون ومكبر صوت للصوت المباشر.',
  'live.browser.readyDescription':
    'هذا التبويب هو الميكروفون ومكبر الصوت للصوت المباشر.',
  'live.browser.otherTabDescription':
    'تبويب Web Shell آخر يعمل كميكروفون ومكبر صوت للصوت المباشر.',
  'live.browser.headphonesHint':
    'توفر سماعات الرأس أفضل نتيجة: فهي تمنع عودة الرد إلى الميكروفون.',
  'live.browser.startScreenShare': 'مشاركة الشاشة',
  'live.browser.stopScreenShare': 'إيقاف مشاركة الشاشة',
  'live.browser.sharing': 'تمت مشاركة الشاشة',
  'live.browser.sharingNamed': (v) => `${v?.target ?? 'الشاشة'}`,
  'live.browser.screenRequested':
    'طلب Qwen رؤية شاشتك. شارك شاشة ليتمكن من النظر إليها.',
  'live.browser.lookedAtScreen': 'نظر Qwen إلى شاشتك.',
  'live.browser.closed.occupied': 'نقطة نهاية صوت مباشر أخرى متصلة بالفعل.',
  'live.browser.closed.supersededNative':
    'استلم Qwen Live Host الصوت المباشر من هذا التبويب.',
  'live.browser.closed.supersededTab':
    'استلم تبويب Web Shell آخر الصوت المباشر.',
  'live.browser.closed.refused':
    'الصوت المباشر متوقف، أو مساحة العمل هذه غير موثوقة.',
  'live.browser.closed.microphone': 'تعذر فتح الميكروفون.',
  'live.browser.mic.blocked':
    'تم حظر الوصول إلى الميكروفون. اسمح لهذا الموقع باستخدام الميكروفون في المتصفح، واسمح للمتصفح باستخدامه في إعدادات الجهاز، ثم أعد المحاولة.',
  'live.browser.mic.missing':
    'لم يتم العثور على ميكروفون متوافق. وصّل ميكروفونًا أو اختر واحدًا ثم أعد المحاولة.',
  'live.browser.mic.busy':
    'قد يكون الميكروفون مشغولًا. أغلق التطبيقات أو علامات التبويب الأخرى التي تستخدمه ثم أعد المحاولة.',
  'live.browser.mic.insecure':
    'يتطلب الميكروفون اتصالًا آمنًا. افتح Web Shell عبر HTTPS، أو استخدم localhost أو 127.0.0.1 على الجهاز نفسه.',
  'live.browser.mic.unsupported':
    'لا يدعم هذا المتصفح التسجيل من الميكروفون. حدّث المتصفح أو جرّب متصفحًا آخر.',
  'live.browser.mic.sampleRate': (v) =>
    `معدل أخذ العينات في المتصفح هو ${v?.actual} هرتز، ويتطلب الصوت المباشر ${v?.required} هرتز. جرّب متصفحًا أو جهاز صوت آخر.`,
  'live.browser.mic.audioInit':
    'تعذر تشغيل الصوت. تحقق من أجهزة الصوت ثم أعد المحاولة.',
  'live.browser.closed.lost': 'فُقد اتصال الصوت المباشر.',
  'settings.liveShortcut.capture': 'اضغط الاختصار',
  'settings.liveShortcut.clear': 'مسح',
  'settings.liveShortcut.off': 'متوقف',
  'settings.liveSetup.title': 'Qwen Live',
  'settings.liveSetup.experimental': 'تجريبي',
  'settings.liveSetup.description':
    'تحدث إلى Qwen من أي مكان على جهاز Mac هذا عبر الصوت الفوري وAppshot وتسليم المهام.',
  'settings.liveSetup.browserDescription':
    'تحدث إلى Qwen عبر الصوت الفوري وتسليم المهام باستخدام هذا المتصفح كميكروفون ومكبر صوت.',
  'settings.liveSetup.enable': 'تفعيل Qwen Live',
  'settings.liveSetup.apiKey': 'مفتاح DashScope Realtime API',
  'settings.liveSetup.apiKeyPlaceholder': 'أدخل مفتاح DashScope API',
  'settings.liveSetup.apiKeyReplace': 'أدخل مفتاحاً جديداً لاستبداله',
  'settings.liveSetup.keyFromModel':
    'يستخدم النموذج المحدد مفتاح API من تهيئة مزوّد النموذج الخاص به.',
  'settings.liveSetup.keyFromEnv': (v) =>
    `يُقرأ من متغير البيئة ${v?.env ?? ''} للنموذج المحدد.`,
  'settings.liveSetup.keyFromEnvMissing': (v) =>
    `يقرأ النموذج المحدد مفتاحه من ${v?.env ?? ''}، وهو غير مضبوط في بيئة الخادم الخفي.`,
  'settings.liveSetup.model': 'نموذج Realtime',
  'settings.liveSetup.modelHint':
    'اختر “معرّف نموذج آخر…” لاستخدام أي نموذج Realtime.',
  'settings.liveSetup.modelCustom': 'معرّف نموذج آخر…',
  'settings.liveSetup.endpoint': 'نقطة نهاية Realtime',
  'settings.liveSetup.endpointUnchanged':
    'دون تغيير — الاحتفاظ بنقطة النهاية المحفوظة',
  'settings.liveSetup.endpointHint':
    'العنوان الأساسي المتوافق مع OpenAI لمنطقة مفتاحك أو نطاقك المخصص. امسح الحقل لاستخدام الافتراضي (بكين).',
  'settings.liveSetup.endpointFromRoute':
    'يتبع العنوان الأساسي لمسار modelProviders الخاص بالنموذج المحدد.',
  'settings.liveSetup.voice': 'الصوت',
  'settings.liveSetup.voiceHint':
    'اسم صوت للنموذج المحدد. يتم التحقق منه مع المزوّد عند تشغيل Live Voice.',
  'settings.liveSetup.appliesNextCall': 'ينطبق على المكالمة التالية.',
  'settings.liveSetup.configured': 'مهيأ',
  'settings.liveSetup.notConfigured': 'مطلوب',
  'settings.liveSetup.save': 'حفظ',
  'settings.liveSetup.removeKey': 'إزالة المفتاح',
  'settings.liveSetup.shortcut': 'الاختصار العام',
  'settings.liveSetup.host': 'Qwen Live Host',
  'settings.liveSetup.openHost': 'فتح Host',
  'settings.liveSetup.retry': 'إعادة المحاولة',
  'settings.liveSetup.permission.microphone': 'الميكروفون',
  'settings.liveSetup.permission.accessibility': 'إمكانية الوصول',
  'settings.liveSetup.permission.screenRecording': 'تسجيل الشاشة',
  'settings.liveSetup.permissionHint':
    'أكمل أي مطالبات أذونات معلقة في Qwen Live Host. يبقى البث المباشر غير متاح حتى تجهز جميع الأذونات.',
  'settings.liveSetup.requirement.ready': 'جاهز',
  'settings.liveSetup.requirement.missing': 'مفقود',
  'settings.liveSetup.requirement.denied': 'غير مسموح',
  'settings.liveSetup.requirement.unavailable': 'غير متوفر',
  'settings.liveSetup.requirement.checking': 'جارٍ الفحص',
  'settings.liveSetup.install.missing': 'في انتظار التثبيت',
  'settings.liveSetup.install.checking': 'جارٍ فحص التثبيت…',
  'settings.liveSetup.install.downloading': 'جارٍ تنزيل Host الموقّع…',
  'settings.liveSetup.install.verifying':
    'جارٍ التحقق من التوقيع والمجموع الاختباري…',
  'settings.liveSetup.install.installing': 'جارٍ التثبيت…',
  'settings.liveSetup.install.launching': 'جارٍ فتح Host…',
  'settings.liveSetup.install.installed': 'مثبّت',
  'settings.liveSetup.install.error': 'الإعداد يتطلب انتباهاً',
  'settings.liveSetup.confirmTitle': 'تفعيل Qwen Live التجريبي؟',
  'settings.liveSetup.confirmDescription':
    'سيقوم Qwen Code بتنزيل تطبيق Qwen Live Host الموقّع والتحقق منه وتثبيته وفتحه. سيطلب منك macOS بعد ذلك منح أذونات الميكروفون وإمكانية الوصول وتسجيل الشاشة.',
  'settings.liveSetup.conflict':
    'تغيّرت الإعدادات من مكان آخر أثناء تعديلك. لم تُحفظ مسودتك. حمّل أحدث الإعدادات وراجع تغييراتك قبل الحفظ.',
  'settings.liveSetup.reloadSettings': 'تجاهل المسودة وتحميل أحدث الإعدادات',
  'settings.liveSetup.keyRemovalPending': 'ستتم إزالة المفتاح عند الحفظ',
  'settings.liveSetup.undoRemoveKey': 'تراجع عن الإزالة',
  'settings.liveSetup.cancel': 'إلغاء',
  'settings.liveSetup.confirm': 'تفعيل وتثبيت',
  'live.providerConfig':
    'تحقق من النموذج ومفتاح API في إعدادات Live قبل بدء المكالمة.',
  'live.refresh': 'تحديث الحالة',
  'live.startOrResume': 'بدء أو استئناف',
  'live.newConversation': 'محادثة جديدة',
  'live.stop': 'إيقاف البث المباشر',
  'live.muteInput': 'كتم الميكروفون',
  'live.unmuteInput': 'إلغاء كتم الميكروفون',
  'live.muteOutput': 'كتم مكبر الصوت',
  'live.unmuteOutput': 'إلغاء كتم مكبر الصوت',
  'live.state.unavailable': 'المحادثة الصوتية غير متاحة',
  'live.state.idle': 'جاهز للمحادثة الصوتية',
  'live.state.starting': 'جارٍ تحضير المحادثة الصوتية…',
  'live.state.listening': 'يستمع',
  'live.state.thinking': 'يفكّر',
  'live.state.speaking': 'يتحدث',
  'live.state.stopping': 'جارٍ الإيقاف…',
  'live.state.error': 'توقفت المحادثة الصوتية',
  'live.requirement.host': 'Qwen Live Host',
  'live.requirement.microphone': 'الميكروفون',
  'live.requirement.accessibility': 'إمكانية الوصول',
  'live.requirement.screenRecording': 'تسجيل الشاشة',
  'live.requirement.audioInput': 'إدخال الصوت',
  'live.requirement.audioOutput': 'إخراج الصوت',
  'live.requirement.globalShortcut': 'الاختصار العام',
  'live.requirement.appshot': 'Appshot',
  'live.requirement.provider': 'مزوّد Realtime',
  'live.requirementState.ready': 'جاهز',
  'live.requirementState.missing': 'مفقود',
  'live.requirementState.denied': 'غير مسموح',
  'live.requirementState.unavailable': 'غير متوفر',
  'live.requirementState.checking': 'جارٍ الفحص',
};
