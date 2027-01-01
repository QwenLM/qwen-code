/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages } from '../../i18n.js';

export const WORKSPACE_REGISTRATION_MESSAGES_EN: Messages = {
  'managed.discovery.discoveredSkills': 'Discovered skills',
  'managed.discovery.contextFiles': 'Context files',
  'managed.discovery.rules': 'Rule files',
  'managed.creationModeChanged': (v) =>
    `Your previous selection (${v?.mode}) does not apply here. Confirm a mode or switch back.`,
  'managed.creationUseMode': (v) => `Use ${v?.mode}`,
  'managed.creationTextOnly':
    'This workspace accepts text only. Remove the attachments or switch workspaces. Your draft is intact.',
  'managed.remoteWorkspaceAdd': 'Add Workspace',
  'managed.remoteWorkspaceDescription':
    'Choose a machine and an existing directory to add to your Workspace list.',
  'managed.remoteWorkspaceMachine': 'Machine',
  'managed.remoteWorkspaceChooseMachine': 'Choose a machine',
  'managed.remoteWorkspaceDirectory': 'Directory on this machine',
  'managed.remoteWorkspaceName': 'Workspace name',
  'managed.remoteWorkspaceCheck': 'Check directory',
  'managed.remoteWorkspaceRegister': 'Register Workspace',
  'managed.remoteWorkspaceConfirm': 'Continue confirming registration',
  'managed.remoteWorkspaceStartAnother': 'Start another registration',
  'managed.remoteWorkspaceClose': 'Close',
  'managed.remoteWorkspaceWorking': 'Confirming Workspace…',
  'managed.remoteWorkspacePermission':
    'Your account does not have permission to use this machine or Workspace.',
  'managed.remoteWorkspaceInvalidDirectory':
    'The directory is unavailable. Check the machine and directory, then try again.',
  'managed.remoteWorkspaceFailed':
    'Registration failed. Check the machine and directory before trying again.',
  'managed.remoteWorkspaceBlocked':
    'The machine has not confirmed this registration yet. It completes, or releases the directory, on its own once the machine answers; if it stays blocked, it needs administrator review. You can clear this browser draft to register another directory.',
  'managed.remoteWorkspaceUnconfirmed':
    'Registration is unconfirmed. Continue confirming the saved request.',
  'managed.githubPrs.credential.title': 'Git HTTPS credentials',
  'managed.githubPrs.credential.description':
    'This workspace’s GitHub HTTPS token is also used for GitHub PRs. Clearing it removes only the workspace token and leaves fallback credentials intact.',
  'managed.githubPrs.credential.checking': 'Checking credentials…',
  'managed.githubPrs.credential.sourceWorkspace': 'Workspace GitHub token',
  'managed.githubPrs.credential.sourceChannel':
    'Fallback: GitHub Channel token',
  'managed.githubPrs.credential.sourceLocalGh': 'Fallback: Host gh CLI login',
  'managed.githubPrs.credential.sourceNone': 'No GitHub token configured',
  'managed.githubPrs.credential.loadFailed':
    'Failed to load GitHub credentials',
  'managed.githubPrs.credential.saveFailed': 'Failed to save GitHub token',
  'managed.githubPrs.credential.clearFailed': 'Failed to clear GitHub token',
  'managed.githubPrs.credential.retry': 'Retry',
  'managed.githubPrs.credential.clear': 'Clear token',
  'managed.githubPrs.credential.hide': 'Hide',
  'managed.githubPrs.credential.update': 'Update token',
  'managed.githubPrs.credential.configure': 'Configure token',
  'managed.githubPrs.credential.tokenPlaceholder':
    'GitHub Personal Access Token (ghp_... / github_pat_...)',
  'managed.githubPrs.credential.hostPlaceholder': 'Optional host (github.com)',
  'managed.githubPrs.credential.tokenAria': 'GitHub token',
  'managed.githubPrs.credential.hostAria': 'GitHub host',
  'managed.githubPrs.credential.saving': 'Saving…',
  'managed.githubPrs.credential.save': 'Save',
};
export const WORKSPACE_REGISTRATION_MESSAGES_JA: Messages = {
  'managed.discovery.discoveredSkills': '検出されたスキル',
  'managed.discovery.contextFiles': 'コンテキストファイル',
  'managed.discovery.rules': 'ルールファイル',
  'managed.creationModeChanged': (v) =>
    `以前の選択（${v?.mode}）はここでは適用されません。モードを確認するか、元の対象に戻してください。`,
  'managed.creationUseMode': (v) => `${v?.mode}を使用`,
  'managed.creationTextOnly':
    'このワークスペースではテキストのみ送信できます。添付を削除するか、ワークスペースを切り替えてください。下書きは保持されています。',
  'managed.remoteWorkspaceAdd': 'ワークスペースを追加',
  'managed.remoteWorkspaceDescription':
    'マシンと既存のディレクトリを選択して、ワークスペース一覧に追加します。',
  'managed.remoteWorkspaceMachine': 'マシン',
  'managed.remoteWorkspaceChooseMachine': 'マシンを選択',
  'managed.remoteWorkspaceDirectory': 'このマシン上のディレクトリ',
  'managed.remoteWorkspaceName': 'ワークスペース名',
  'managed.remoteWorkspaceCheck': 'ディレクトリを確認',
  'managed.remoteWorkspaceRegister': 'ワークスペースを登録',
  'managed.remoteWorkspaceConfirm': '登録の確認を続ける',
  'managed.remoteWorkspaceStartAnother': '別の登録を開始',
  'managed.remoteWorkspaceClose': '閉じる',
  'managed.remoteWorkspaceWorking': 'ワークスペースを確認中…',
  'managed.remoteWorkspacePermission':
    'お使いのアカウントには、このマシンまたは Workspace を使用する権限がありません。',
  'managed.remoteWorkspaceInvalidDirectory':
    'ディレクトリを利用できません。マシンとディレクトリを確認して、もう一度お試しください。',
  'managed.remoteWorkspaceFailed':
    '登録に失敗しました。マシンとディレクトリを確認してから再試行してください。',
  'managed.remoteWorkspaceBlocked':
    'マシンはまだこの登録を確認していません。マシンが応答すると、自動的に完了するかディレクトリを解放します。ブロックされたままの場合は、管理者による確認が必要です。このブラウザの下書きをクリアして、別のディレクトリを登録できます。',
  'managed.remoteWorkspaceUnconfirmed':
    '登録が未確認です。保存されたリクエストの確認を続けてください。',
  'managed.githubPrs.credential.title': 'Git HTTPS 認証情報',
  'managed.githubPrs.credential.description':
    'このワークスペースの GitHub HTTPS トークンは GitHub のプルリクエストにも使用されます。クリアしてもワークスペースのトークンだけが削除され、代替の認証情報は残ります。',
  'managed.githubPrs.credential.checking': '認証情報を確認中…',
  'managed.githubPrs.credential.sourceWorkspace':
    'ワークスペース GitHub トークン',
  'managed.githubPrs.credential.sourceChannel':
    '代替認証：GitHub チャネルトークン',
  'managed.githubPrs.credential.sourceLocalGh':
    '代替認証：ホストの gh CLI ログイン',
  'managed.githubPrs.credential.sourceNone':
    'GitHub トークンが設定されていません',
  'managed.githubPrs.credential.loadFailed':
    'GitHub 認証情報の読み込みに失敗しました',
  'managed.githubPrs.credential.saveFailed':
    'GitHub トークンの保存に失敗しました',
  'managed.githubPrs.credential.clearFailed':
    'GitHub トークンのクリアに失敗しました',
  'managed.githubPrs.credential.retry': '再試行',
  'managed.githubPrs.credential.clear': 'トークンをクリア',
  'managed.githubPrs.credential.hide': '隠す',
  'managed.githubPrs.credential.update': 'トークンを更新',
  'managed.githubPrs.credential.configure': 'トークンを設定',
  'managed.githubPrs.credential.tokenPlaceholder':
    'GitHub Personal Access Token (ghp_... / github_pat_...)',
  'managed.githubPrs.credential.hostPlaceholder':
    'ホスト（任意、既定: github.com）',
  'managed.githubPrs.credential.tokenAria': 'GitHub トークン',
  'managed.githubPrs.credential.hostAria': 'GitHub ホスト',
  'managed.githubPrs.credential.saving': '保存中…',
  'managed.githubPrs.credential.save': '保存',
};

export const WORKSPACE_REGISTRATION_MESSAGES_ZH: Messages = {
  'managed.discovery.discoveredSkills': '已发现的技能',
  'managed.discovery.contextFiles': '上下文文件',
  'managed.discovery.rules': '规则文件',
  'managed.creationModeChanged': (v) =>
    `之前选择的模式（${v?.mode}）不适用于此目标。请确认模式，或切回原目标。`,
  'managed.creationUseMode': (v) => `使用${v?.mode}`,
  'managed.creationTextOnly':
    '此工作区仅接受文本。请移除附件或切换工作区，草稿已保留。',
  'managed.remoteWorkspaceAdd': '添加工作空间',
  'managed.remoteWorkspaceDescription':
    '选择机器和已有目录，将其加入工作空间列表。',
  'managed.remoteWorkspaceMachine': '机器',
  'managed.remoteWorkspaceChooseMachine': '选择机器',
  'managed.remoteWorkspaceDirectory': '机器上的目录',
  'managed.remoteWorkspaceName': '工作空间名称',
  'managed.remoteWorkspaceCheck': '检查目录',
  'managed.remoteWorkspaceRegister': '登记工作空间',
  'managed.remoteWorkspaceConfirm': '继续确认登记结果',
  'managed.remoteWorkspaceStartAnother': '开始另一项登记',
  'managed.remoteWorkspaceClose': '关闭',
  'managed.remoteWorkspaceWorking': '正在确认工作空间…',
  'managed.remoteWorkspacePermission': '当前账号无权使用该机器或工作空间。',
  'managed.remoteWorkspaceInvalidDirectory':
    '目录不可用。请检查机器和目录后重试。',
  'managed.remoteWorkspaceFailed': '登记失败。请检查机器和目录后重试。',
  'managed.remoteWorkspaceBlocked':
    '机器尚未确认此登记。机器给出结果后，它会自动完成或释放该目录；若一直保持阻塞，则需要管理员检查。可以清除此浏览器草稿并登记其他目录。',
  'managed.remoteWorkspaceUnconfirmed':
    '登记结果尚未确认，请继续确认已保存的请求。',
  'managed.githubPrs.credential.title': 'Git HTTPS 凭据',
  'managed.githubPrs.credential.description':
    '此工作区的 GitHub HTTPS Token 也用于 GitHub PR。清除仅移除工作区 Token，不影响回退凭据。',
  'managed.githubPrs.credential.checking': '检查凭据状态…',
  'managed.githubPrs.credential.sourceWorkspace': '工作区 GitHub Token',
  'managed.githubPrs.credential.sourceChannel': '回退：GitHub Channel Token',
  'managed.githubPrs.credential.sourceLocalGh': '回退：本机 gh 登录态',
  'managed.githubPrs.credential.sourceNone': '未配置 GitHub Token',
  'managed.githubPrs.credential.loadFailed': '加载 GitHub 凭据状态失败',
  'managed.githubPrs.credential.saveFailed': '保存 GitHub Token 失败',
  'managed.githubPrs.credential.clearFailed': '清除 GitHub Token 失败',
  'managed.githubPrs.credential.retry': '重试',
  'managed.githubPrs.credential.clear': '清除 Token',
  'managed.githubPrs.credential.hide': '收起',
  'managed.githubPrs.credential.update': '更新 Token',
  'managed.githubPrs.credential.configure': '配置 Token',
  'managed.githubPrs.credential.tokenPlaceholder':
    'GitHub Personal Access Token (ghp_... / github_pat_...)',
  'managed.githubPrs.credential.hostPlaceholder': '可选主机 (默认 github.com)',
  'managed.githubPrs.credential.tokenAria': 'GitHub Token',
  'managed.githubPrs.credential.hostAria': 'GitHub 主机',
  'managed.githubPrs.credential.saving': '保存中…',
  'managed.githubPrs.credential.save': '保存',
};

export const WORKSPACE_REGISTRATION_MESSAGES_RU: Messages = {
  'managed.discovery.discoveredSkills': 'Найденные навыки',
  'managed.discovery.contextFiles': 'Файлы контекста',
  'managed.discovery.rules': 'Файлы правил',
  'managed.creationModeChanged': (v) =>
    `Прежний режим (${v?.mode}) здесь не применяется. Подтвердите режим или вернитесь назад.`,
  'managed.creationUseMode': (v) => `Использовать «${v?.mode}»`,
  'managed.creationTextOnly':
    'В этой рабочей области можно отправлять только текст. Удалите вложения или смените рабочую область. Черновик сохранён.',
  'managed.remoteWorkspaceAdd': 'Добавить Workspace',
  'managed.remoteWorkspaceDescription':
    'Выберите машину и существующий каталог, чтобы добавить его в список Workspace.',
  'managed.remoteWorkspaceMachine': 'Машина',
  'managed.remoteWorkspaceChooseMachine': 'Выберите машину',
  'managed.remoteWorkspaceDirectory': 'Каталог на этой машине',
  'managed.remoteWorkspaceName': 'Имя Workspace',
  'managed.remoteWorkspaceCheck': 'Проверить каталог',
  'managed.remoteWorkspaceRegister': 'Зарегистрировать Workspace',
  'managed.remoteWorkspaceConfirm': 'Продолжить подтверждение регистрации',
  'managed.remoteWorkspaceStartAnother': 'Начать другую регистрацию',
  'managed.remoteWorkspaceClose': 'Закрыть',
  'managed.remoteWorkspaceWorking': 'Подтверждение Workspace…',
  'managed.remoteWorkspacePermission':
    'У вашей учётной записи нет прав на эту машину или Workspace.',
  'managed.remoteWorkspaceInvalidDirectory':
    'Каталог недоступен. Проверьте машину и каталог, затем повторите.',
  'managed.remoteWorkspaceFailed':
    'Регистрация не удалась. Проверьте машину и каталог перед повторной попыткой.',
  'managed.remoteWorkspaceBlocked':
    'Машина ещё не подтвердила эту регистрацию. Она завершится или освободит каталог сама, как только машина ответит; если блокировка сохраняется, нужна проверка администратора. Можно очистить этот черновик браузера и зарегистрировать другой каталог.',
  'managed.remoteWorkspaceUnconfirmed':
    'Регистрация не подтверждена. Продолжите подтверждение сохранённого запроса.',
  'managed.githubPrs.credential.title': 'Учётные данные Git по HTTPS',
  'managed.githubPrs.credential.description':
    'Токен GitHub для HTTPS в этой рабочей области также используется для пул-реквестов GitHub. При удалении токена рабочей области резервные учётные данные сохраняются.',
  'managed.githubPrs.credential.checking': 'Проверка учётных данных…',
  'managed.githubPrs.credential.sourceWorkspace':
    'Токен GitHub рабочей области',
  'managed.githubPrs.credential.sourceChannel':
    'Резервный источник: токен канала GitHub',
  'managed.githubPrs.credential.sourceLocalGh':
    'Резервный источник: вход через локальный gh CLI',
  'managed.githubPrs.credential.sourceNone': 'Токен GitHub не настроен',
  'managed.githubPrs.credential.loadFailed':
    'Не удалось загрузить учётные данные GitHub',
  'managed.githubPrs.credential.saveFailed':
    'Не удалось сохранить токен GitHub',
  'managed.githubPrs.credential.clearFailed':
    'Не удалось очистить токен GitHub',
  'managed.githubPrs.credential.retry': 'Повторить',
  'managed.githubPrs.credential.clear': 'Очистить токен',
  'managed.githubPrs.credential.hide': 'Скрыть',
  'managed.githubPrs.credential.update': 'Обновить токен',
  'managed.githubPrs.credential.configure': 'Настроить токен',
  'managed.githubPrs.credential.tokenPlaceholder':
    'GitHub Personal Access Token (ghp_... / github_pat_...)',
  'managed.githubPrs.credential.hostPlaceholder':
    'Хост (необязательно, github.com)',
  'managed.githubPrs.credential.tokenAria': 'Токен GitHub',
  'managed.githubPrs.credential.hostAria': 'Хост GitHub',
  'managed.githubPrs.credential.saving': 'Сохранение…',
  'managed.githubPrs.credential.save': 'Сохранить',
};

export const WORKSPACE_REGISTRATION_MESSAGES_AR: Messages = {
  'managed.discovery.discoveredSkills': 'المهارات المكتشفة',
  'managed.discovery.contextFiles': 'ملفات السياق',
  'managed.discovery.rules': 'ملفات القواعد',
  'managed.creationModeChanged': (v) =>
    `لا ينطبق اختيارك السابق (${v?.mode}) هنا. أكّد الوضع أو ارجع إلى الوجهة السابقة.`,
  'managed.creationUseMode': (v) => `استخدام ${v?.mode}`,
  'managed.creationTextOnly':
    'تقبل مساحة العمل هذه النص فقط. أزل المرفقات أو بدّل مساحة العمل. لم تتغير مسودتك.',
  'managed.remoteWorkspaceAdd': 'إضافة مساحة عمل',
  'managed.remoteWorkspaceDescription':
    'اختر جهازاً ومجلداً موجوداً لإضافته إلى قائمة مساحات العمل لديك.',
  'managed.remoteWorkspaceMachine': 'الجهاز',
  'managed.remoteWorkspaceChooseMachine': 'اختر جهازاً',
  'managed.remoteWorkspaceDirectory': 'المجلد على هذا الجهاز',
  'managed.remoteWorkspaceName': 'اسم مساحة العمل',
  'managed.remoteWorkspaceCheck': 'فحص المجلد',
  'managed.remoteWorkspaceRegister': 'تسجيل مساحة العمل',
  'managed.remoteWorkspaceConfirm': 'متابعة تأكيد التسجيل',
  'managed.remoteWorkspaceStartAnother': 'بدء تسجيل آخر',
  'managed.remoteWorkspaceClose': 'إغلاق',
  'managed.remoteWorkspaceWorking': 'جارٍ تأكيد مساحة العمل…',
  'managed.remoteWorkspacePermission':
    'لا يملك حسابك إذن استخدام هذا الجهاز أو مساحة العمل هذه.',
  'managed.remoteWorkspaceInvalidDirectory':
    'المجلد غير متوفر. تحقق من الجهاز والمجلد ثم حاول مجدداً.',
  'managed.remoteWorkspaceFailed':
    'فشل التسجيل. تحقق من الجهاز والمجلد قبل المحاولة مجدداً.',
  'managed.remoteWorkspaceBlocked':
    'لم يؤكد الجهاز هذا التسجيل بعد. سيكتمل أو يحرر المجلد تلقائياً فور استجابة الجهاز؛ وإذا بقي محجوباً فسيحتاج مراجعة المسؤول. يمكنك مسح مسودة المتصفح هذه لتسجيل مجلد آخر.',
  'managed.remoteWorkspaceUnconfirmed':
    'التسجيل غير مؤكد. تابع تأكيد الطلب المحفوظ.',
  'managed.githubPrs.credential.title': 'بيانات اعتماد Git عبر HTTPS',
  'managed.githubPrs.credential.description':
    'يُستخدم رمز GitHub عبر HTTPS لمساحة العمل هذه أيضًا لطلبات السحب في GitHub. يؤدي مسحه إلى إزالة رمز مساحة العمل فقط، وتبقى بيانات الاعتماد البديلة كما هي.',
  'managed.githubPrs.credential.checking': 'جارٍ التحقق من بيانات الاعتماد…',
  'managed.githubPrs.credential.sourceWorkspace': 'رمز GitHub لمساحة العمل',
  'managed.githubPrs.credential.sourceChannel': 'البديل: رمز قناة GitHub',
  'managed.githubPrs.credential.sourceLocalGh':
    'البديل: تسجيل الدخول المحلي عبر gh CLI',
  'managed.githubPrs.credential.sourceNone': 'لم يتم إعداد رمز GitHub',
  'managed.githubPrs.credential.loadFailed': 'تعذر تحميل بيانات اعتماد GitHub',
  'managed.githubPrs.credential.saveFailed': 'تعذر حفظ رمز GitHub',
  'managed.githubPrs.credential.clearFailed': 'تعذر مسح رمز GitHub',
  'managed.githubPrs.credential.retry': 'إعادة المحاولة',
  'managed.githubPrs.credential.clear': 'مسح الرمز',
  'managed.githubPrs.credential.hide': 'إخفاء',
  'managed.githubPrs.credential.update': 'تحديث الرمز',
  'managed.githubPrs.credential.configure': 'إعداد الرمز',
  'managed.githubPrs.credential.tokenPlaceholder':
    'GitHub Personal Access Token (ghp_... / github_pat_...)',
  'managed.githubPrs.credential.hostPlaceholder': 'مضيف اختياري (github.com)',
  'managed.githubPrs.credential.tokenAria': 'رمز GitHub',
  'managed.githubPrs.credential.hostAria': 'مضيف GitHub',
  'managed.githubPrs.credential.saving': 'جارٍ الحفظ…',
  'managed.githubPrs.credential.save': 'حفظ',
};
