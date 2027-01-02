/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

export interface TeamCopy {
  gate: {
    teamAccount: string;
    workspaces: string;
  };
  workspace: {
    active: string;
    draining: string;
    removed: string;
    NONE: string;
    READER: string;
    OPERATOR: string;
    OWNER: string;
    save: string;
    revoke: string;
    manage: string;
    access: string;
    saved: string;
    created: (sessionId: string) => string;
    empty: string;
    canCreate: string;
    cannotCreate: string;
    create: string;
    loadMore: string;
    viewSessions: string;
  };
  sessions: {
    heading: string;
    back: string;
    refresh: string;
    readOnly: string;
    earlier: string;
    noMessages: string;
    user: string;
    assistant: string;
    empty: string;
    mine: string;
    shared: string;
    private: string;
    read: string;
    stopSharing: string;
    share: string;
    loadMore: string;
    chatHint: string;
    modelLabel: string;
    messageLabel: string;
    cancelled: string;
    cancelConflict: string;
    refreshSession: string;
    send: string;
    confirmShare: (title: string, workspace: string) => string;
    confirmStop: (title: string, workspace: string) => string;
  };
  models: {
    heading: string;
    saved: (username: string) => string;
    conflict: string;
    legacyFixed: string;
    emptyCatalog: string;
  };
  usage: {
    teamHeading: string;
    myHeading: string;
    team: string;
    monthLabel: string;
    loading: string;
    loadFailed: string;
    empty: string;
    knownTokens: (value: string) => string;
    unknownUsage: (value: string) => string;
    requests: (value: string) => string;
    monthlyBudget: (value: string) => string;
    limitReached: string;
    rowScope: (modelId: string, workspaceId: string) => string;
    budgetHint: string;
    budgetFor: string;
    monthlyTokensLabel: string;
    removeBudget: string;
    saveFailed: string;
  };
  login: {
    checking: string;
    statusFailed: string;
    retry: string;
    setupHeading: string;
    signInHeading: string;
    bootstrap: string;
    username: string;
    password: string;
    currentPassword: string;
    newPassword: string;
    confirmPassword: string;
    passwordHint: string;
    passwordRule: string;
    passwordMismatch: string;
    setupSubmit: string;
    signInSubmit: string;
    busy: string;
    setupFailed: string;
    signInFailed: string;
    rateLimited: string;
    setupComplete: string;
    originBlocked: string;
  };
  account: {
    aria: string;
    admin: string;
    member: string;
    changePassword: string;
    signOut: string;
    saveAndSignOut: string;
    currentPassword: string;
    newPassword: string;
    confirmPassword: string;
    passwordHint: string;
    passwordRule: string;
    passwordMismatch: string;
    discardDraft: string;
    failed: string;
    wrongPassword: string;
    rateLimited: string;
    originBlocked: string;
  };
  members: {
    heading: string;
    refresh: string;
    working: string;
    conflict: string;
    failure: string;
    full: string;
    password: string;
    reset: string;
    create: string;
    resetDone: (username: string) => string;
    created: (username: string) => string;
    username: string;
    usernameHint: string;
    newPassword: string;
    passwordHint: string;
    cancel: string;
    noMembers: string;
    admin: string;
    member: string;
    enabled: string;
    disabled: string;
    disable: string;
    enable: string;
    enabledNotice: (username: string) => string;
    disabledNotice: (username: string) => string;
    discardDraft: string;
  };
}

const EN: TeamCopy = {
  gate: {
    teamAccount: 'Team & account',
    workspaces: 'Workspaces',
  },
  workspace: {
    active: 'Active',
    draining: 'Draining',
    removed: 'Removed',
    NONE: 'No access',
    READER: 'Reader',
    OPERATOR: 'Operator',
    OWNER: 'Owner',
    save: 'Save',
    revoke: 'Revoke',
    manage: 'Manage access',
    access: 'Access',
    saved: 'Access saved.',
    created: (id) => `Empty session created: ${id}`,
    empty: 'No authorized workspaces',
    canCreate: 'Can create sessions',
    cannotCreate: 'Cannot create sessions',
    create: 'Create empty session',
    loadMore: 'Load more',
    viewSessions: 'View sessions',
  },
  sessions: {
    heading: 'Sessions',
    back: 'Back to sessions',
    refresh: 'Refresh sessions',
    readOnly: 'Read only',
    earlier: 'Load earlier messages',
    noMessages: 'No text messages',
    user: 'User',
    assistant: 'Assistant',
    empty: 'No sessions',
    mine: 'Mine',
    shared: 'Workspace shared',
    private: 'Private',
    read: 'Read',
    stopSharing: 'Stop sharing',
    share: 'Share with workspace',
    loadMore: 'Load more sessions',
    chatHint: 'Text only. The local model cannot read files or run tools.',
    modelLabel: 'Model',
    messageLabel: 'Message',
    cancelled: 'Cancelled.',
    cancelConflict:
      'Not cancelled. Refresh the session to see the latest messages.',
    refreshSession: 'Refresh session',
    send: 'Send',
    confirmShare: (title, workspace) =>
      `Share “${title}”? All authorized members of workspace ${workspace} can read the entire conversation, including future messages.`,
    confirmStop: (title, workspace) =>
      `Stop sharing “${title}”? Other members of workspace ${workspace} will lose read access.`,
  },
  models: {
    heading: 'Model access',
    saved: (username) => `Model access saved for ${username}.`,
    conflict: 'Model access changed. Review the updated grants and try again.',
    legacyFixed: 'Available to everyone, cannot be changed',
    emptyCatalog:
      'Set QWEN_TEAM_CHAT_MODELS to configure models for assignment.',
  },
  usage: {
    teamHeading: 'Team usage',
    myHeading: 'My usage',
    team: 'Team',
    monthLabel: 'Month (UTC)',
    loading: 'Loading…',
    loadFailed: 'Could not load usage. Refresh to retry.',
    empty: 'No requests for the selected month.',
    knownTokens: (value) => `Known tokens: ${value}`,
    unknownUsage: (value) => `Unknown usage: ${value}`,
    requests: (value) => `Requests: ${value}`,
    monthlyBudget: (value) => `Monthly budget: ${value}`,
    limitReached: 'Limit reached (advisory only)',
    rowScope: (modelId, workspaceId) =>
      `Model: ${modelId} · Workspace: ${workspaceId}`,
    budgetHint: 'Budgets repeat monthly. Alerts never block requests.',
    budgetFor: 'Budget for',
    monthlyTokensLabel: 'Monthly tokens (positive integer)',
    removeBudget: 'Remove budget',
    saveFailed: 'Could not update budget. Try again.',
  },
  login: {
    checking: 'Checking sign-in status…',
    statusFailed: 'Could not load team sign-in status.',
    retry: 'Retry',
    setupHeading: 'Set administrator password',
    signInHeading: 'Team sign in',
    bootstrap: 'Bootstrap token',
    username: 'Username',
    password: 'Password',
    currentPassword: 'Current password',
    newPassword: 'New password',
    confirmPassword: 'Confirm password',
    passwordHint: '12–128 characters',
    passwordRule: 'Password must be 12–128 characters.',
    passwordMismatch: 'Passwords do not match.',
    setupSubmit: 'Set password and sign in',
    signInSubmit: 'Sign in',
    busy: 'Please wait…',
    setupFailed: 'Setup failed. Check your bootstrap token and password.',
    signInFailed: 'Sign-in failed. Check your username and password.',
    rateLimited: 'Too many attempts. Wait a minute and try again.',
    setupComplete: 'Setup is already complete. Sign in instead.',
    originBlocked:
      'Request blocked by the origin check. Open the sign-in page from its local address.',
  },
  account: {
    aria: 'Team account',
    admin: 'Administrator',
    member: 'Member',
    changePassword: 'Change password',
    signOut: 'Sign out',
    saveAndSignOut: 'Save and sign out',
    currentPassword: 'Current password',
    newPassword: 'New password',
    confirmPassword: 'Confirm password',
    passwordHint: '12–128 characters',
    passwordRule: 'Password must be 12–128 characters.',
    passwordMismatch: 'Passwords do not match.',
    discardDraft:
      'Closing the password form will discard the fields you entered. Continue?',
    failed: 'Request failed. Check your account details and try again.',
    wrongPassword: 'Current password is incorrect.',
    rateLimited: 'Too many attempts. Wait a minute and try again.',
    originBlocked: 'Request blocked by the origin check. Try again locally.',
  },
  members: {
    heading: 'Team members',
    refresh: 'Refresh',
    working: 'Working…',
    conflict: 'User conflict. Check the username or refresh the list.',
    failure: 'Request failed. Please try again.',
    full: 'Member limit reached. No more members can be added.',
    password: 'Password must be 12–128 characters.',
    reset: 'Reset password',
    create: 'Create member',
    resetDone: (username) => `Password reset for ${username}.`,
    created: (username) => `Created ${username}.`,
    username: 'Username',
    usernameHint:
      '1–32 characters. Start with a lowercase letter; use lowercase letters, digits, _ or -.',
    newPassword: 'New password',
    passwordHint: '12–128 characters',
    cancel: 'Cancel',
    noMembers: 'No members yet',
    admin: 'Admin',
    member: 'Member',
    enabled: 'Enabled',
    disabled: 'Disabled',
    disable: 'Disable',
    enable: 'Enable',
    enabledNotice: (username) => `Enabled ${username}.`,
    disabledNotice: (username) => `Disabled ${username}.`,
    discardDraft:
      'Switching to Reset password will discard unsubmitted create fields. Continue?',
  },
};

const ZH_CN: TeamCopy = {
  gate: {
    teamAccount: '团队与账号',
    workspaces: '工作区',
  },
  workspace: {
    active: '活跃',
    draining: '排空中',
    removed: '已移除',
    NONE: '未授权',
    READER: '只读',
    OPERATOR: '操作员',
    OWNER: '所有者',
    save: '保存',
    revoke: '撤权',
    manage: '管理权限',
    access: '权限',
    saved: '权限已保存。',
    created: (id) => `已创建空会话：${id}`,
    empty: '暂无授权工作区',
    canCreate: '可创建会话',
    cannotCreate: '不可创建会话',
    create: '创建空会话',
    loadMore: '加载更多',
    viewSessions: '查看会话',
  },
  sessions: {
    heading: '会话',
    back: '返回会话列表',
    refresh: '刷新会话',
    readOnly: '只读',
    earlier: '加载更早消息',
    noMessages: '暂无文本消息',
    user: '用户',
    assistant: '助手',
    empty: '暂无会话',
    mine: '我的',
    shared: '工作区共享',
    private: '私有',
    read: '阅读',
    stopSharing: '撤回共享',
    share: '共享到工作区',
    loadMore: '加载更多会话',
    chatHint: '仅文本，本机模型，无法读取文件或执行工具',
    modelLabel: '模型',
    messageLabel: '消息',
    cancelled: '已取消。',
    cancelConflict: '未取消，请刷新会话查看最新消息。',
    refreshSession: '刷新会话',
    send: '发送',
    confirmShare: (title, workspace) =>
      `共享“${title}”？工作区 ${workspace} 的所有授权成员都能阅读整个会话，包括后续消息。`,
    confirmStop: (title, workspace) =>
      `撤回“${title}”的共享？工作区 ${workspace} 的其他成员将无法再阅读此会话。`,
  },
  models: {
    heading: '模型分配',
    saved: (username) => `已保存 ${username} 的模型权限。`,
    conflict: '模型权限已变更。请检查更新后的权限，再试一次。',
    legacyFixed: '全员可用，无法修改',
    emptyCatalog: '请设置 QWEN_TEAM_CHAT_MODELS 以配置可分配的模型。',
  },
  usage: {
    teamHeading: '团队用量',
    myHeading: '我的用量',
    team: '团队',
    monthLabel: '月份 (UTC)',
    loading: '加载中…',
    loadFailed: '加载失败，请刷新。',
    empty: '所选月份暂无请求。',
    knownTokens: (value) => `已知 token：${value}`,
    unknownUsage: (value) => `用量未知次数：${value}`,
    requests: (value) => `请求：${value}`,
    monthlyBudget: (value) => `月预算：${value}`,
    limitReached: '已达上限（仅提醒）',
    rowScope: (modelId, workspaceId) =>
      `模型：${modelId} · 工作区：${workspaceId}`,
    budgetHint: '预算每月重复生效，仅提醒，不阻止请求。',
    budgetFor: '预算对象',
    monthlyTokensLabel: '每月 token（正整数）',
    removeBudget: '删除预算',
    saveFailed: '预算更新失败，请重试。',
  },
  login: {
    checking: '正在检查登录状态…',
    statusFailed: '无法获取团队登录状态。',
    retry: '重试',
    setupHeading: '设置管理员密码',
    signInHeading: '团队登录',
    bootstrap: '初始化令牌',
    username: '用户名',
    password: '密码',
    currentPassword: '当前密码',
    newPassword: '新密码',
    confirmPassword: '确认密码',
    passwordHint: '12–128 个字符',
    passwordRule: '密码应为 12–128 个字符。',
    passwordMismatch: '两次输入的密码不一致。',
    setupSubmit: '设置并登录',
    signInSubmit: '登录',
    busy: '请稍候…',
    setupFailed: '设置失败，请检查初始化令牌和密码。',
    signInFailed: '登录失败，请检查用户名和密码。',
    rateLimited: '尝试次数过多，请稍后再试。',
    setupComplete: '初始化已完成，请直接登录。',
    originBlocked: '请求被来源校验拦截，请从本地地址打开登录页。',
  },
  account: {
    aria: '团队账户',
    admin: '管理员',
    member: '成员',
    changePassword: '修改密码',
    signOut: '退出登录',
    saveAndSignOut: '保存并退出登录',
    currentPassword: '当前密码',
    newPassword: '新密码',
    confirmPassword: '确认密码',
    passwordHint: '12–128 个字符',
    passwordRule: '密码应为 12–128 个字符。',
    passwordMismatch: '两次输入的密码不一致。',
    discardDraft: '收起修改密码表单会丢弃已输入的内容。是否继续？',
    failed: '操作失败，请检查账户信息后重试。',
    wrongPassword: '当前密码不正确。',
    rateLimited: '尝试次数过多，请稍后再试。',
    originBlocked: '请求被来源校验拦截，请从本地地址重试。',
  },
  members: {
    heading: '团队成员',
    refresh: '刷新',
    working: '处理中…',
    conflict: '用户信息冲突，请检查用户名或刷新列表。',
    failure: '请求失败，请重试。',
    full: '成员数量已达到上限，无法继续添加。',
    password: '密码应为 12–128 个字符。',
    reset: '重置密码',
    create: '创建成员',
    resetDone: (username) => `已重置 ${username} 的密码。`,
    created: (username) => `已创建 ${username}。`,
    username: '用户名',
    usernameHint: '1–32 位，以小写字母开头，仅限小写字母、数字、_ 和 -。',
    newPassword: '新密码',
    passwordHint: '12–128 个字符',
    cancel: '取消',
    noMembers: '暂无成员',
    admin: '管理员',
    member: '成员',
    enabled: '已启用',
    disabled: '已禁用',
    disable: '禁用',
    enable: '启用',
    enabledNotice: (username) => `已启用 ${username}。`,
    disabledNotice: (username) => `已禁用 ${username}。`,
    discardDraft: '切换到重置密码会丢弃未提交的创建内容。是否继续？',
  },
};

const ZH_TW: TeamCopy = {
  gate: {
    teamAccount: '團隊與帳號',
    workspaces: '工作區',
  },
  workspace: {
    active: '使用中',
    draining: '正在清空',
    removed: '已移除',
    NONE: '未授權',
    READER: '唯讀',
    OPERATOR: '操作員',
    OWNER: '擁有者',
    save: '儲存',
    revoke: '撤銷權限',
    manage: '管理權限',
    access: '權限',
    saved: '已儲存權限。',
    created: (id) => `已建立空白工作階段：${id}`,
    empty: '目前沒有已授權的工作區',
    canCreate: '可建立工作階段',
    cannotCreate: '無法建立工作階段',
    create: '建立空白工作階段',
    loadMore: '載入更多',
    viewSessions: '檢視工作階段',
  },
  sessions: {
    heading: '工作階段',
    back: '返回工作階段清單',
    refresh: '重新整理工作階段',
    readOnly: '唯讀',
    earlier: '載入較早的訊息',
    noMessages: '目前沒有文字訊息',
    user: '使用者',
    assistant: '助理',
    empty: '目前沒有工作階段',
    mine: '我的',
    shared: '已與工作區共用',
    private: '私人',
    read: '閱讀',
    stopSharing: '停止共用',
    share: '與工作區共用',
    loadMore: '載入更多工作階段',
    chatHint: '僅文字，本機模型，無法讀取檔案或執行工具。',
    modelLabel: '模型',
    messageLabel: '訊息',
    cancelled: '已取消。',
    cancelConflict: '未取消，請重新整理工作階段以檢視最新訊息。',
    refreshSession: '重新整理工作階段',
    send: '傳送',
    confirmShare: (title, workspace) =>
      `要共用「${title}」嗎？工作區 ${workspace} 的所有獲授權成員都能閱讀整段對話，包括後續訊息。`,
    confirmStop: (title, workspace) =>
      `要停止共用「${title}」嗎？工作區 ${workspace} 的其他成員將無法再閱讀此工作階段。`,
  },
  models: {
    heading: '模型分配',
    saved: (username) => `已儲存 ${username} 的模型權限。`,
    conflict: '模型權限已變更。請檢查更新後的權限，再試一次。',
    legacyFixed: '全員可用，無法修改',
    emptyCatalog: '請設定 QWEN_TEAM_CHAT_MODELS 以指定可分配的模型。',
  },
  usage: {
    teamHeading: '團隊用量',
    myHeading: '我的用量',
    team: '團隊',
    monthLabel: '月份 (UTC)',
    loading: '載入中…',
    loadFailed: '載入失敗，請重新整理。',
    empty: '所選月份尚無請求。',
    knownTokens: (value) => `已知 token：${value}`,
    unknownUsage: (value) => `用量未知次數：${value}`,
    requests: (value) => `請求：${value}`,
    monthlyBudget: (value) => `月預算：${value}`,
    limitReached: '已達上限（僅提醒）',
    rowScope: (modelId, workspaceId) =>
      `模型：${modelId} · 工作區：${workspaceId}`,
    budgetHint: '預算每月重複生效，僅提醒，不阻止請求。',
    budgetFor: '預算對象',
    monthlyTokensLabel: '每月 token（正整數）',
    removeBudget: '移除預算',
    saveFailed: '無法更新預算，請重試。',
  },
  login: {
    checking: '正在檢查登入狀態…',
    statusFailed: '無法取得團隊登入狀態。',
    retry: '重試',
    setupHeading: '設定管理員密碼',
    signInHeading: '團隊登入',
    bootstrap: '初始化權杖',
    username: '使用者名稱',
    password: '密碼',
    currentPassword: '目前密碼',
    newPassword: '新密碼',
    confirmPassword: '確認密碼',
    passwordHint: '12–128 個字元',
    passwordRule: '密碼應為 12–128 個字元。',
    passwordMismatch: '兩次密碼不一致。',
    setupSubmit: '設定並登入',
    signInSubmit: '登入',
    busy: '請稍候…',
    setupFailed: '設定失敗，請檢查初始化權杖和密碼。',
    signInFailed: '登入失敗，請檢查使用者名稱和密碼。',
    rateLimited: '嘗試次數過多，請稍後再試。',
    setupComplete: '初始化已完成，請直接登入。',
    originBlocked: '請求被來源校驗攔截，請從本地位址開啟登入頁。',
  },
  account: {
    aria: '團隊帳號',
    admin: '管理員',
    member: '成員',
    changePassword: '修改密碼',
    signOut: '登出',
    saveAndSignOut: '儲存並登出',
    currentPassword: '目前密碼',
    newPassword: '新密碼',
    confirmPassword: '確認密碼',
    passwordHint: '12–128 個字元',
    passwordRule: '密碼應為 12–128 個字元。',
    passwordMismatch: '兩次密碼不一致。',
    discardDraft: '收起修改密碼表單會捨棄已填寫內容。要繼續嗎？',
    failed: '操作失敗，請檢查帳號資訊後重試。',
    wrongPassword: '目前密碼不正確。',
    rateLimited: '嘗試次數過多，請稍後再試。',
    originBlocked: '請求被來源校驗攔截，請從本地位址重試。',
  },
  members: {
    heading: '團隊成員',
    refresh: '重新整理',
    working: '處理中…',
    conflict: '使用者資訊衝突，請檢查使用者名稱或重新整理列表。',
    failure: '請求失敗，請重試。',
    full: '成員數量已達上限，無法繼續新增。',
    password: '密碼應為 12–128 個字元。',
    reset: '重設密碼',
    create: '建立成員',
    resetDone: (username) => `已重設 ${username} 的密碼。`,
    created: (username) => `已建立 ${username}。`,
    username: '使用者名稱',
    usernameHint: '1–32 個字元，以小寫字母開始，僅限小寫字母、數字、_ 和 -。',
    newPassword: '新密碼',
    passwordHint: '12–128 個字元',
    cancel: '取消',
    noMembers: '暫無成員',
    admin: '管理員',
    member: '成員',
    enabled: '已啟用',
    disabled: '已停用',
    disable: '停用',
    enable: '啟用',
    enabledNotice: (username) => `已啟用 ${username}。`,
    disabledNotice: (username) => `已停用 ${username}。`,
    discardDraft: '切換到重設密碼會捨棄尚未提交的建立內容。要繼續嗎？',
  },
};

const JA: TeamCopy = {
  gate: {
    teamAccount: 'チームとアカウント',
    workspaces: 'ワークスペース',
  },
  workspace: {
    active: '稼働中',
    draining: '停止処理中',
    removed: '削除済み',
    NONE: 'アクセス権なし',
    READER: '閲覧者',
    OPERATOR: '操作者',
    OWNER: '所有者',
    save: '保存',
    revoke: '権限を取り消す',
    manage: '権限を管理',
    access: 'アクセス権',
    saved: '権限を保存しました。',
    created: (id) => `空のセッションを作成しました：${id}`,
    empty: 'アクセスできるワークスペースはありません',
    canCreate: 'セッションを作成できます',
    cannotCreate: 'セッションを作成できません',
    create: '空のセッションを作成',
    loadMore: 'さらに読み込む',
    viewSessions: 'セッションを表示',
  },
  sessions: {
    heading: 'セッション',
    back: 'セッション一覧に戻る',
    refresh: 'セッション一覧を更新',
    readOnly: '読み取り専用',
    earlier: '以前のメッセージを読み込む',
    noMessages: 'テキストメッセージはありません',
    user: 'ユーザー',
    assistant: 'アシスタント',
    empty: 'セッションはありません',
    mine: '自分のセッション',
    shared: 'ワークスペースで共有中',
    private: '非公開',
    read: '読む',
    stopSharing: '共有を停止',
    share: 'ワークスペースで共有',
    loadMore: 'セッションをさらに読み込む',
    chatHint:
      'テキストのみ。ローカルモデルはファイルの読み取りやツールの実行を行えません。',
    modelLabel: 'モデル',
    messageLabel: 'メッセージ',
    cancelled: 'キャンセルしました。',
    cancelConflict:
      'キャンセルできませんでした。最新のメッセージを見るにはセッションを更新してください。',
    refreshSession: 'セッションを更新',
    send: '送信',
    confirmShare: (title, workspace) =>
      `「${title}」を共有しますか？ワークスペース ${workspace} へのアクセス権を持つすべてのメンバーが、今後のメッセージを含む会話全体を閲覧できるようになります。`,
    confirmStop: (title, workspace) =>
      `「${title}」の共有を停止しますか？ワークスペース ${workspace} の他のメンバーはこのセッションを閲覧できなくなります。`,
  },
  models: {
    heading: 'モデルアクセス',
    saved: (username) => `${username} のモデル権限を保存しました。`,
    conflict:
      'モデル権限が変更されました。最新の権限を確認してから、もう一度お試しください。',
    legacyFixed: '全員が利用可能、変更不可',
    emptyCatalog:
      '割り当て可能なモデルを設定するには QWEN_TEAM_CHAT_MODELS を設定してください。',
  },
  usage: {
    teamHeading: 'チーム使用量',
    myHeading: '自分の使用量',
    team: 'チーム',
    monthLabel: '月 (UTC)',
    loading: '読み込み中…',
    loadFailed: '使用量を読み込めませんでした。更新して再試行してください。',
    empty: '選択した月にリクエストはありません。',
    knownTokens: (value) => `既知トークン：${value}`,
    unknownUsage: (value) => `使用量不明：${value}`,
    requests: (value) => `リクエスト：${value}`,
    monthlyBudget: (value) => `月間予算：${value}`,
    limitReached: '上限到達（通知のみ）',
    rowScope: (modelId, workspaceId) =>
      `モデル：${modelId} · ワークスペース：${workspaceId}`,
    budgetHint:
      '予算は毎月繰り返し適用されます。通知のみでリクエストは遮断しません。',
    budgetFor: '予算の対象',
    monthlyTokensLabel: '月間トークン数（正の整数）',
    removeBudget: '予算を削除',
    saveFailed: '予算を更新できませんでした。再試行してください。',
  },
  login: {
    checking: 'ログイン状態を確認しています…',
    statusFailed: 'チームのログイン状態を取得できませんでした。',
    retry: '再試行',
    setupHeading: '管理者パスワードを設定',
    signInHeading: 'チームにサインイン',
    bootstrap: 'ブートストラップトークン',
    username: 'ユーザー名',
    password: 'パスワード',
    currentPassword: '現在のパスワード',
    newPassword: '新しいパスワード',
    confirmPassword: 'パスワードの確認',
    passwordHint: '12～128 文字',
    passwordRule: 'パスワードは 12～128 文字にしてください。',
    passwordMismatch: 'パスワードが一致しません。',
    setupSubmit: '設定してサインイン',
    signInSubmit: 'サインイン',
    busy: 'お待ちください…',
    setupFailed:
      '設定に失敗しました。ブートストラップトークンとパスワードを確認してください。',
    signInFailed:
      'サインインに失敗しました。ユーザー名とパスワードを確認してください。',
    rateLimited: '試行回数が多すぎます。しばらくしてから再試行してください。',
    setupComplete: '設定は完了済みです。サインインしてください。',
    originBlocked:
      'オリジン検証によりリクエストがブロックされました。ローカルアドレスからログインページを開いてください。',
  },
  account: {
    aria: 'チームアカウント',
    admin: '管理者',
    member: 'メンバー',
    changePassword: 'パスワードを変更',
    signOut: 'サインアウト',
    saveAndSignOut: '保存してサインアウト',
    currentPassword: '現在のパスワード',
    newPassword: '新しいパスワード',
    confirmPassword: 'パスワードの確認',
    passwordHint: '12～128 文字',
    passwordRule: 'パスワードは 12～128 文字にしてください。',
    passwordMismatch: 'パスワードが一致しません。',
    discardDraft:
      'パスワード変更フォームを閉じると、入力した内容は破棄されます。続けますか？',
    failed: '操作に失敗しました。アカウント情報を確認して再試行してください。',
    wrongPassword: '現在のパスワードが正しくありません。',
    rateLimited: '試行回数が多すぎます。しばらくしてから再試行してください。',
    originBlocked:
      'オリジン検証によりリクエストがブロックされました。ローカルアドレスから再試行してください。',
  },
  members: {
    heading: 'チームメンバー',
    refresh: '更新',
    working: '処理中…',
    conflict:
      'ユーザー情報が競合しています。ユーザー名を確認するか一覧を更新してください。',
    failure: 'リクエストに失敗しました。再試行してください。',
    full: 'メンバー上限に達したため追加できません。',
    password: 'パスワードは 12～128 文字にしてください。',
    reset: 'パスワードをリセット',
    create: 'メンバーを作成',
    resetDone: (username) => `${username} のパスワードをリセットしました。`,
    created: (username) => `${username} を作成しました。`,
    username: 'ユーザー名',
    usernameHint:
      '1～32 文字。小文字で始め、小文字・数字・_・- のみ使用できます。',
    newPassword: '新しいパスワード',
    passwordHint: '12～128 文字',
    cancel: 'キャンセル',
    noMembers: 'メンバーはまだいません',
    admin: '管理者',
    member: 'メンバー',
    enabled: '有効',
    disabled: '無効',
    disable: '無効にする',
    enable: '有効にする',
    enabledNotice: (username) => `${username} を有効にしました。`,
    disabledNotice: (username) => `${username} を無効にしました。`,
    discardDraft:
      'パスワードリセットに切り替えると、未送信の作成内容は破棄されます。続けますか？',
  },
};

const RU: TeamCopy = {
  gate: {
    teamAccount: 'Команда и аккаунт',
    workspaces: 'Рабочие области',
  },
  workspace: {
    active: 'Активна',
    draining: 'Завершение работы',
    removed: 'Удалена',
    NONE: 'Нет доступа',
    READER: 'Читатель',
    OPERATOR: 'Оператор',
    OWNER: 'Владелец',
    save: 'Сохранить',
    revoke: 'Отозвать доступ',
    manage: 'Управление доступом',
    access: 'Доступ',
    saved: 'Права доступа сохранены.',
    created: (id) => `Создана пустая сессия: ${id}`,
    empty: 'Нет доступных рабочих областей',
    canCreate: 'Можно создавать сессии',
    cannotCreate: 'Нельзя создавать сессии',
    create: 'Создать пустую сессию',
    loadMore: 'Загрузить ещё',
    viewSessions: 'Показать сессии',
  },
  sessions: {
    heading: 'Сессии',
    back: 'К списку сессий',
    refresh: 'Обновить список сессий',
    readOnly: 'Только чтение',
    earlier: 'Загрузить предыдущие сообщения',
    noMessages: 'Нет текстовых сообщений',
    user: 'Пользователь',
    assistant: 'Ассистент',
    empty: 'Нет сессий',
    mine: 'Моя',
    shared: 'Общая в рабочей области',
    private: 'Личная',
    read: 'Читать',
    stopSharing: 'Закрыть доступ',
    share: 'Открыть доступ рабочей области',
    loadMore: 'Загрузить ещё сессии',
    chatHint:
      'Только текст. Локальная модель не может читать файлы или запускать инструменты.',
    modelLabel: 'Модель',
    messageLabel: 'Сообщение',
    cancelled: 'Отменено.',
    cancelConflict:
      'Не отменено. Обновите сессию, чтобы увидеть последние сообщения.',
    refreshSession: 'Обновить сессию',
    send: 'Отправить',
    confirmShare: (title, workspace) =>
      `Открыть доступ к сессии «${title}»? Все участники с доступом к рабочей области ${workspace} смогут читать всю переписку, включая будущие сообщения.`,
    confirmStop: (title, workspace) =>
      `Закрыть доступ к сессии «${title}»? Другие участники рабочей области ${workspace} больше не смогут её читать.`,
  },
  models: {
    heading: 'Доступ к моделям',
    saved: (username) => `Доступ к моделям для ${username} сохранён.`,
    conflict:
      'Доступ к моделям изменился. Проверьте обновлённые права и повторите попытку.',
    legacyFixed: 'Доступно всем, изменить нельзя',
    emptyCatalog:
      'Задайте QWEN_TEAM_CHAT_MODELS, чтобы настроить модели для назначения.',
  },
  usage: {
    teamHeading: 'Использование команды',
    myHeading: 'Моё использование',
    team: 'Команда',
    monthLabel: 'Месяц (UTC)',
    loading: 'Загрузка…',
    loadFailed: 'Не удалось загрузить использование. Обновите для повтора.',
    empty: 'За выбранный месяц запросов нет.',
    knownTokens: (value) => `Известные токены: ${value}`,
    unknownUsage: (value) => `Неизвестный расход: ${value}`,
    requests: (value) => `Запросы: ${value}`,
    monthlyBudget: (value) => `Месячный бюджет: ${value}`,
    limitReached: 'Лимит достигнут (только уведомление)',
    rowScope: (modelId, workspaceId) =>
      `Модель: ${modelId} · Рабочая область: ${workspaceId}`,
    budgetHint:
      'Бюджеты повторяются ежемесячно. Предупреждения не блокируют запросы.',
    budgetFor: 'Бюджет для',
    monthlyTokensLabel: 'Токенов в месяц (положительное целое)',
    removeBudget: 'Удалить бюджет',
    saveFailed: 'Не удалось обновить бюджет. Попробуйте ещё раз.',
  },
  login: {
    checking: 'Проверка состояния входа…',
    statusFailed: 'Не удалось получить состояние входа команды.',
    retry: 'Повторить',
    setupHeading: 'Задать пароль администратора',
    signInHeading: 'Вход в команду',
    bootstrap: 'Токен инициализации',
    username: 'Имя пользователя',
    password: 'Пароль',
    currentPassword: 'Текущий пароль',
    newPassword: 'Новый пароль',
    confirmPassword: 'Подтвердите пароль',
    passwordHint: '12–128 символов',
    passwordRule: 'Пароль должен содержать 12–128 символов.',
    passwordMismatch: 'Пароли не совпадают.',
    setupSubmit: 'Задать пароль и войти',
    signInSubmit: 'Войти',
    busy: 'Подождите…',
    setupFailed: 'Ошибка настройки. Проверьте токен инициализации и пароль.',
    signInFailed: 'Ошибка входа. Проверьте имя пользователя и пароль.',
    rateLimited: 'Слишком много попыток. Повторите через минуту.',
    setupComplete: 'Настройка уже завершена. Войдите в систему.',
    originBlocked:
      'Запрос заблокирован проверкой источника. Откройте страницу входа по локальному адресу.',
  },
  account: {
    aria: 'Учётная запись команды',
    admin: 'Администратор',
    member: 'Участник',
    changePassword: 'Изменить пароль',
    signOut: 'Выйти',
    saveAndSignOut: 'Сохранить и выйти',
    currentPassword: 'Текущий пароль',
    newPassword: 'Новый пароль',
    confirmPassword: 'Подтвердите пароль',
    passwordHint: '12–128 символов',
    passwordRule: 'Пароль должен содержать 12–128 символов.',
    passwordMismatch: 'Пароли не совпадают.',
    discardDraft:
      'Закрытие формы смены пароля удалит введённые данные. Продолжить?',
    failed: 'Ошибка запроса. Проверьте данные учётной записи и повторите.',
    wrongPassword: 'Неверный текущий пароль.',
    rateLimited: 'Слишком много попыток. Повторите через минуту.',
    originBlocked:
      'Запрос заблокирован проверкой источника. Повторите по локальному адресу.',
  },
  members: {
    heading: 'Участники команды',
    refresh: 'Обновить',
    working: 'Выполняется…',
    conflict:
      'Конфликт данных пользователя. Проверьте имя пользователя или обновите список.',
    failure: 'Ошибка запроса. Повторите.',
    full: 'Достигнут лимит участников. Добавить больше нельзя.',
    password: 'Пароль должен содержать 12–128 символов.',
    reset: 'Сбросить пароль',
    create: 'Создать участника',
    resetDone: (username) => `Пароль пользователя ${username} сброшен.`,
    created: (username) => `Пользователь ${username} создан.`,
    username: 'Имя пользователя',
    usernameHint:
      '1–32 символа. Начинайте со строчной буквы; используйте строчные буквы, цифры, _ и -.',
    newPassword: 'Новый пароль',
    passwordHint: '12–128 символов',
    cancel: 'Отмена',
    noMembers: 'Участников пока нет',
    admin: 'Администратор',
    member: 'Участник',
    enabled: 'Включён',
    disabled: 'Отключён',
    disable: 'Отключить',
    enable: 'Включить',
    enabledNotice: (username) => `Пользователь ${username} включён.`,
    disabledNotice: (username) => `Пользователь ${username} отключён.`,
    discardDraft:
      'Переход к сбросу пароля удалит неотправленные данные создания. Продолжить?',
  },
};

const AR: TeamCopy = {
  gate: {
    teamAccount: 'الفريق والحساب',
    workspaces: 'مساحات العمل',
  },
  workspace: {
    active: 'نشطة',
    draining: 'جارٍ إيقافها',
    removed: 'تمت إزالتها',
    NONE: 'لا توجد صلاحية',
    READER: 'قارئ',
    OPERATOR: 'مشغّل',
    OWNER: 'مالك',
    save: 'حفظ',
    revoke: 'سحب الصلاحية',
    manage: 'إدارة الصلاحيات',
    access: 'الصلاحية',
    saved: 'تم حفظ الصلاحيات.',
    created: (id) => `تم إنشاء جلسة فارغة: ${id}`,
    empty: 'لا توجد مساحات عمل مصرح بها',
    canCreate: 'يمكن إنشاء جلسات',
    cannotCreate: 'لا يمكن إنشاء جلسات',
    create: 'إنشاء جلسة فارغة',
    loadMore: 'تحميل المزيد',
    viewSessions: 'عرض الجلسات',
  },
  sessions: {
    heading: 'الجلسات',
    back: 'العودة إلى الجلسات',
    refresh: 'تحديث الجلسات',
    readOnly: 'للقراءة فقط',
    earlier: 'تحميل الرسائل السابقة',
    noMessages: 'لا توجد رسائل نصية',
    user: 'المستخدم',
    assistant: 'المساعد',
    empty: 'لا توجد جلسات',
    mine: 'جلستي',
    shared: 'مشتركة مع مساحة العمل',
    private: 'خاصة',
    read: 'قراءة',
    stopSharing: 'إيقاف المشاركة',
    share: 'المشاركة مع مساحة العمل',
    loadMore: 'تحميل المزيد من الجلسات',
    chatHint: 'نص فقط. لا يمكن للنموذج المحلي قراءة الملفات أو تشغيل الأدوات.',
    modelLabel: 'النموذج',
    messageLabel: 'الرسالة',
    cancelled: 'تم الإلغاء.',
    cancelConflict: 'لم يتم الإلغاء. حدّث الجلسة لعرض أحدث الرسائل.',
    refreshSession: 'تحديث الجلسة',
    send: 'إرسال',
    confirmShare: (title, workspace) =>
      `هل تريد مشاركة «${title}»؟ سيتمكن جميع الأعضاء المخوّلين في مساحة العمل ${workspace} من قراءة المحادثة بالكامل، بما في ذلك الرسائل المستقبلية.`,
    confirmStop: (title, workspace) =>
      `هل تريد إيقاف مشاركة «${title}»؟ لن يتمكن الأعضاء الآخرون في مساحة العمل ${workspace} من قراءة هذه الجلسة بعد الآن.`,
  },
  models: {
    heading: 'صلاحية النماذج',
    saved: (username) => `تم حفظ صلاحية النماذج لـ ${username}.`,
    conflict:
      'تغيّرت صلاحيات النماذج. راجع الصلاحيات المحدّثة ثم حاول مرة أخرى.',
    legacyFixed: 'متاح للجميع ولا يمكن تغييره',
    emptyCatalog: 'اضبط QWEN_TEAM_CHAT_MODELS لإعداد النماذج القابلة للتعيين.',
  },
  usage: {
    teamHeading: 'استخدام الفريق',
    myHeading: 'استخدامي',
    team: 'الفريق',
    monthLabel: 'الشهر (UTC)',
    loading: 'جارٍ التحميل…',
    loadFailed: 'تعذّر تحميل الاستخدام. حدّث لإعادة المحاولة.',
    empty: 'لا توجد طلبات في الشهر المحدد.',
    knownTokens: (value) => `الرموز المعروفة: ${value}`,
    unknownUsage: (value) => `الاستخدام غير المعروف: ${value}`,
    requests: (value) => `الطلبات: ${value}`,
    monthlyBudget: (value) => `الميزانية الشهرية: ${value}`,
    limitReached: 'تم بلوغ الحد (للتنبيه فقط)',
    rowScope: (modelId, workspaceId) =>
      `النموذج: ${modelId} · مساحة العمل: ${workspaceId}`,
    budgetHint: 'تتكرر الميزانيات شهريًا. التنبيهات لا تمنع الطلبات أبدًا.',
    budgetFor: 'الميزانية لـ',
    monthlyTokensLabel: 'الرموز الشهرية (عدد صحيح موجب)',
    removeBudget: 'إزالة الميزانية',
    saveFailed: 'تعذّر تحديث الميزانية. أعد المحاولة.',
  },
  login: {
    checking: 'جارٍ التحقق من حالة تسجيل الدخول…',
    statusFailed: 'تعذّر تحميل حالة تسجيل دخول الفريق.',
    retry: 'إعادة المحاولة',
    setupHeading: 'تعيين كلمة مرور المدير',
    signInHeading: 'تسجيل دخول الفريق',
    bootstrap: 'رمز التهيئة',
    username: 'اسم المستخدم',
    password: 'كلمة المرور',
    currentPassword: 'كلمة المرور الحالية',
    newPassword: 'كلمة المرور الجديدة',
    confirmPassword: 'تأكيد كلمة المرور',
    passwordHint: '12–128 حرفًا',
    passwordRule: 'يجب أن تتكون كلمة المرور من 12–128 حرفًا.',
    passwordMismatch: 'كلمتا المرور غير متطابقتين.',
    setupSubmit: 'تعيين كلمة المرور وتسجيل الدخول',
    signInSubmit: 'تسجيل الدخول',
    busy: 'يرجى الانتظار…',
    setupFailed: 'فشل الإعداد. تحقق من رمز التهيئة وكلمة المرور.',
    signInFailed: 'فشل تسجيل الدخول. تحقق من اسم المستخدم وكلمة المرور.',
    rateLimited: 'محاولات كثيرة جدًا. انتظر دقيقة ثم أعد المحاولة.',
    setupComplete: 'اكتمل الإعداد بالفعل. سجّل الدخول بدلًا من ذلك.',
    originBlocked:
      'تم حظر الطلب بسبب فحص الأصل. افتح صفحة الدخول من العنوان المحلي.',
  },
  account: {
    aria: 'حساب الفريق',
    admin: 'المدير',
    member: 'عضو',
    changePassword: 'تغيير كلمة المرور',
    signOut: 'تسجيل الخروج',
    saveAndSignOut: 'حفظ وتسجيل الخروج',
    currentPassword: 'كلمة المرور الحالية',
    newPassword: 'كلمة المرور الجديدة',
    confirmPassword: 'تأكيد كلمة المرور',
    passwordHint: '12–128 حرفًا',
    passwordRule: 'يجب أن تتكون كلمة المرور من 12–128 حرفًا.',
    passwordMismatch: 'كلمتا المرور غير متطابقتين.',
    discardDraft:
      'إغلاق نموذج تغيير كلمة المرور سيتجاهل البيانات المدخلة. هل تريد المتابعة؟',
    failed: 'فشل الطلب. تحقق من بيانات الحساب ثم أعد المحاولة.',
    wrongPassword: 'كلمة المرور الحالية غير صحيحة.',
    rateLimited: 'محاولات كثيرة جدًا. انتظر دقيقة ثم أعد المحاولة.',
    originBlocked:
      'تم حظر الطلب بسبب فحص الأصل. أعد المحاولة من العنوان المحلي.',
  },
  members: {
    heading: 'أعضاء الفريق',
    refresh: 'تحديث',
    working: 'جارٍ العمل…',
    conflict: 'تعارض في بيانات المستخدم. تحقق من اسم المستخدم أو حدّث القائمة.',
    failure: 'فشل الطلب. يرجى المحاولة ثانية.',
    full: 'تم بلوغ الحد الأقصى للأعضاء. لا يمكن الإضافة.',
    password: 'يجب أن تتكون كلمة المرور من 12–128 حرفًا.',
    reset: 'إعادة تعيين كلمة المرور',
    create: 'إنشاء عضو',
    resetDone: (username) => `تمت إعادة تعيين كلمة مرور ${username}.`,
    created: (username) => `تم إنشاء ${username}.`,
    username: 'اسم المستخدم',
    usernameHint:
      'من 1 إلى 32 حرفًا. ابدأ بحرف صغير واستخدم الحروف الصغيرة والأرقام و _ و -.',
    newPassword: 'كلمة المرور الجديدة',
    passwordHint: '12–128 حرفًا',
    cancel: 'إلغاء',
    noMembers: 'لا يوجد أعضاء بعد',
    admin: 'مدير',
    member: 'عضو',
    enabled: 'مفعّل',
    disabled: 'معطّل',
    disable: 'تعطيل',
    enable: 'تفعيل',
    enabledNotice: (username) => `تم تفعيل ${username}.`,
    disabledNotice: (username) => `تم تعطيل ${username}.`,
    discardDraft:
      'التبديل إلى إعادة تعيين كلمة المرور سيتجاهل بيانات الإنشاء غير المرسلة. هل تريد المتابعة؟',
  },
};

const COPIES: Record<WebShellLanguage, TeamCopy> = {
  en: EN,
  'zh-CN': ZH_CN,
  'zh-TW': ZH_TW,
  ja: JA,
  ru: RU,
  ar: AR,
};

export function getTeamCopy(language: WebShellLanguage): TeamCopy {
  return COPIES[language];
}
