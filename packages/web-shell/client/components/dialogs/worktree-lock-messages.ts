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
};
