/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKTREE_LOCK_MESSAGES_EN: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockPathInDaemonLog': (v) =>
    `${v?.['lockPath'] ?? 'index.lock'} (full path in daemon log)`,
  'daemon.worktree.gitLockedLive': (v) =>
    `Another git operation is currently locking ${v?.['lockPath'] ?? '.git/index.lock'}. Wait for it to finish, then try again.`,
  'daemon.worktree.gitLockedStale': (v) =>
    `A git lock (${v?.['lockPath'] ?? '.git/index.lock'}) appears to be stale and is blocking worktree creation. Verify no git process or other tool is using it, then remove the lock file and try again.`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `A git lock (${v?.['lockPath'] ?? '.git/index.lock'}, ${v?.['age'] ?? ''} old) appears to be stale and is blocking worktree creation. Verify no git process or other tool is using it, then remove the lock file and try again.`,
  'daemon.worktree.restoreCheckoutMissing':
    "This session's worktree no longer exists. Archive or delete the session, or recreate the worktree and try again.",
  'daemon.worktree.restoreSidecarMissing':
    "This session's worktree metadata references a workspace that no longer exists. Archive or delete the session, or open it from its original workspace.",
  'daemon.worktree.restoreSidecarForeignWorkspace':
    "This session's worktree belongs to another workspace. Archive or delete the session, or open it from its original workspace.",
  'daemon.worktree.restoreInvalid':
    "This session's worktree state is invalid. Archive or delete the session, or recreate the worktree and try again.",
};
export const WORKTREE_LOCK_MESSAGES_JA: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockPathInDaemonLog': (v) =>
    `${v?.['lockPath'] ?? 'index.lock'} (フルパスは daemon ログに記載)`,
  'daemon.worktree.gitLockedLive': (v) =>
    `別の git 操作が現在ロックしています ${v?.['lockPath'] ?? '.git/index.lock'}. 完了を待ってから再試行してください。`,
  'daemon.worktree.gitLockedStale': (v) =>
    `git ロック (${v?.['lockPath'] ?? '.git/index.lock'}）は古くなったようで、ワークツリーの作成をブロックしています。git プロセスや他のツールが使用していないことを確認してから、ロックファイルを削除して再試行してください。`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `git ロック (${v?.['lockPath'] ?? '.git/index.lock'}, ${v?.['age'] ?? ''} 経過) は古いもので、ワークツリーの作成をブロックしているようです。git プロセスや他のツールが使用していないことを確認してから、ロックファイルを削除して再試行してください。`,
  'daemon.worktree.restoreCheckoutMissing':
    'このセッションのワークツリーが存在しません。セッションをアーカイブまたは削除するか、ワークツリーを再作成して再試行してください。',
  'daemon.worktree.restoreSidecarMissing':
    'このセッションのワークツリーのメタデータが、すでに存在しないワークスペースを参照しています。セッションをアーカイブまたは削除するか、元のワークスペースから開いてください。',
  'daemon.worktree.restoreSidecarForeignWorkspace':
    'このセッションのワークツリーは別のワークスペースに属しています。セッションをアーカイブまたは削除するか、元のワークスペースから開いてください。',
  'daemon.worktree.restoreInvalid':
    'このセッションのワークツリーの状態が無効です。セッションをアーカイブまたは削除するか、ワークツリーを再作成して再試行してください。',
};

export const WORKTREE_LOCK_MESSAGES_ZH: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockPathInDaemonLog': (v) =>
    `${v?.['lockPath'] ?? 'index.lock'}（完整路径见 daemon 日志）`,
  'daemon.worktree.gitLockedLive': (v) =>
    `另一个 git 操作正在锁定 ${v?.['lockPath'] ?? '.git/index.lock'}。请等待其完成后重试。`,
  'daemon.worktree.gitLockedStale': (v) =>
    `git 锁文件（${v?.['lockPath'] ?? '.git/index.lock'}）疑似已过期并阻塞了 worktree 创建。请确认没有 git 进程或其他工具正在使用它，再删除该锁文件并重试。`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `git 锁文件（${v?.['lockPath'] ?? '.git/index.lock'}，已存在 ${v?.['age'] ?? ''}）疑似已过期并阻塞了 worktree 创建。请确认没有 git 进程或其他工具正在使用它，再删除该锁文件并重试。`,
  'daemon.worktree.restoreCheckoutMissing':
    '该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。',
  'daemon.worktree.restoreSidecarMissing':
    '该会话的 worktree 元数据指向了一个不存在的工作区。请归档或删除该会话，或从其原始工作区打开。',
  'daemon.worktree.restoreSidecarForeignWorkspace':
    '该会话的 worktree 属于另一个工作区。请归档或删除该会话，或从其原始工作区打开。',
  'daemon.worktree.restoreInvalid':
    '该会话的 worktree 状态无效。请归档或删除该会话，或重建 worktree 后重试。',
};

export const WORKTREE_LOCK_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockPathInDaemonLog': (v) =>
    `${v?.['lockPath'] ?? 'index.lock'}（完整路徑見 daemon 日誌）`,
  'daemon.worktree.gitLockedLive': (v) =>
    `另一個 git 操作正在鎖定 ${v?.['lockPath'] ?? '.git/index.lock'}。請等待其完成後重試。`,
  'daemon.worktree.gitLockedStale': (v) =>
    `git 鎖定檔案（${v?.['lockPath'] ?? '.git/index.lock'}）疑似已過期並阻塞了 worktree 建立。請確認沒有 git 程序或其他工具正在使用它，再刪除該鎖定檔案並重試。`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `git 鎖定檔案（${v?.['lockPath'] ?? '.git/index.lock'}，已存在 ${v?.['age'] ?? ''}）疑似已過期並阻塞了 worktree 建立。請確認沒有 git 程序或其他工具正在使用它，再刪除該鎖定檔案並重試。`,
  'daemon.worktree.restoreCheckoutMissing':
    '該會話的 worktree 已不存在。請歸檔或刪除該會話，或重建 worktree 後重試。',
  'daemon.worktree.restoreSidecarMissing':
    '該會話的 worktree 中繼資料指向了不存在的工作區。請歸檔或刪除該會話，或從其原始工作區開啟。',
  'daemon.worktree.restoreSidecarForeignWorkspace':
    '該會話的 worktree 屬於另一個工作區。請歸檔或刪除該會話，或從其原始工作區開啟。',
  'daemon.worktree.restoreInvalid':
    '該會話的 worktree 狀態無效。請歸檔或刪除該會話，或重建 worktree 後重試。',
};

export const WORKTREE_LOCK_MESSAGES_RU: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockPathInDaemonLog': (v) =>
    `${v?.['lockPath'] ?? 'index.lock'} (полный путь в журнале daemon)`,
  'daemon.worktree.gitLockedLive': (v) =>
    `Другая операция git сейчас блокирует ${v?.['lockPath'] ?? '.git/index.lock'}. Дождитесь её завершения и повторите попытку.`,
  'daemon.worktree.gitLockedStale': (v) =>
    `Файл блокировки git (${v?.['lockPath'] ?? '.git/index.lock'}), по-видимому, устарел и блокирует создание worktree. Убедитесь, что его не использует процесс git или другой инструмент, затем удалите файл блокировки и повторите попытку.`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `Файл блокировки git (${v?.['lockPath'] ?? '.git/index.lock'}, возраст: ${v?.['age'] ?? ''}), по-видимому, устарел и блокирует создание worktree. Убедитесь, что его не использует процесс git или другой инструмент, затем удалите файл блокировки и повторите попытку.`,
  'daemon.worktree.restoreCheckoutMissing':
    'Worktree этой сессии больше не существует. Архивируйте или удалите сессию либо пересоздайте worktree и повторите попытку.',
  'daemon.worktree.restoreSidecarMissing':
    'Метаданные worktree этой сессии указывают на рабочее пространство, которого больше не существует. Архивируйте или удалите сессию либо откройте её в исходном рабочем пространстве.',
  'daemon.worktree.restoreSidecarForeignWorkspace':
    'Worktree этой сессии принадлежит другому рабочему пространству. Архивируйте или удалите сессию либо откройте её в исходном рабочем пространстве.',
  'daemon.worktree.restoreInvalid':
    'Состояние worktree этой сессии недействительно. Архивируйте или удалите сессию либо пересоздайте worktree и повторите попытку.',
};

export const WORKTREE_LOCK_MESSAGES_AR: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockPathInDaemonLog': (v) =>
    `${v?.['lockPath'] ?? 'index.lock'} (المسار الكامل في سجل daemon)`,
  'daemon.worktree.gitLockedLive': (v) =>
    `تُقفل عملية git أخرى الملف ${v?.['lockPath'] ?? '.git/index.lock'} حاليًا. انتظر حتى تنتهي ثم أعد المحاولة.`,
  'daemon.worktree.gitLockedStale': (v) =>
    `يبدو أن ملف قفل git (${v?.['lockPath'] ?? '.git/index.lock'}) قديم ويمنع إنشاء شجرة العمل. تأكد من عدم استخدامه بواسطة عملية git أو أداة أخرى، ثم احذف ملف القفل وأعد المحاولة.`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `يبدو أن ملف قفل git (${v?.['lockPath'] ?? '.git/index.lock'}، منذ ${v?.['age'] ?? ''}) قديم ويمنع إنشاء شجرة العمل. تأكد من عدم استخدامه بواسطة عملية git أو أداة أخرى، ثم احذف ملف القفل وأعد المحاولة.`,
  'daemon.worktree.restoreCheckoutMissing':
    'شجرة عمل هذه الجلسة لم تعد موجودة. أرشِف الجلسة أو احذفها، أو أعد إنشاء شجرة العمل وحاول مرة أخرى.',
  'daemon.worktree.restoreSidecarMissing':
    'تشير بيانات وصفية لشجرة عمل هذه الجلسة إلى مساحة عمل لم تعد موجودة. أرشِف الجلسة أو احذفها، أو افتحها من مساحة العمل الأصلية.',
  'daemon.worktree.restoreSidecarForeignWorkspace':
    'تنتمي شجرة عمل هذه الجلسة إلى مساحة عمل أخرى. أرشِف الجلسة أو احذفها، أو افتحها من مساحة العمل الأصلية.',
  'daemon.worktree.restoreInvalid':
    'حالة شجرة عمل هذه الجلسة غير صالحة. أرشِف الجلسة أو احذفها، أو أعد إنشاء شجرة العمل وحاول مرة أخرى.',
};
