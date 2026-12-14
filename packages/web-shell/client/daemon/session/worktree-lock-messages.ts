/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKTREE_LOCK_MESSAGES_EN: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockedLive': (v) =>
    `Another git operation is currently locking ${v?.['lockPath'] ?? '.git/index.lock'}. Wait for it to finish, then try again.`,
  'daemon.worktree.gitLockedStale': (v) =>
    `A stale git lock (${v?.['lockPath'] ?? '.git/index.lock'}) is blocking worktree creation. Verify no git process is running, remove the lock file, and try again.`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `A stale git lock (${v?.['lockPath'] ?? '.git/index.lock'}, ${v?.['age'] ?? ''} old) is blocking worktree creation. Verify no git process is running, remove the lock file, and try again.`,
};

export const WORKTREE_LOCK_MESSAGES_ZH: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockedLive': (v) =>
    `另一个 git 操作正在锁定 ${v?.['lockPath'] ?? '.git/index.lock'}。请等待其完成后重试。`,
  'daemon.worktree.gitLockedStale': (v) =>
    `残留的 git 锁文件（${v?.['lockPath'] ?? '.git/index.lock'}）阻塞了 worktree 创建。请确认没有正在运行的 git 进程后删除该文件，再重试。`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `残留的 git 锁文件（${v?.['lockPath'] ?? '.git/index.lock'}，已存在 ${v?.['age'] ?? ''}）阻塞了 worktree 创建。请确认没有正在运行的 git 进程后删除该文件，再重试。`,
};

export const WORKTREE_LOCK_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockedLive': (v) =>
    `另一個 git 操作正在鎖定 ${v?.['lockPath'] ?? '.git/index.lock'}。請等待其完成後重試。`,
  'daemon.worktree.gitLockedStale': (v) =>
    `殘留的 git 鎖定檔案（${v?.['lockPath'] ?? '.git/index.lock'}）阻塞了 worktree 建立。請確認沒有正在執行的 git 程序後刪除該檔案，再重試。`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `殘留的 git 鎖定檔案（${v?.['lockPath'] ?? '.git/index.lock'}，已存在 ${v?.['age'] ?? ''}）阻塞了 worktree 建立。請確認沒有正在執行的 git 程序後刪除該檔案，再重試。`,
};

export const WORKTREE_LOCK_MESSAGES_RU: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockedLive': (v) =>
    `Другая операция git сейчас блокирует ${v?.['lockPath'] ?? '.git/index.lock'}. Дождитесь её завершения и повторите попытку.`,
  'daemon.worktree.gitLockedStale': (v) =>
    `Устаревший файл блокировки git (${v?.['lockPath'] ?? '.git/index.lock'}) блокирует создание worktree. Убедитесь, что процессы git не запущены, удалите файл блокировки и повторите попытку.`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `Устаревший файл блокировки git (${v?.['lockPath'] ?? '.git/index.lock'}, возраст: ${v?.['age'] ?? ''}) блокирует создание worktree. Убедитесь, что процессы git не запущены, удалите файл блокировки и повторите попытку.`,
};

export const WORKTREE_LOCK_MESSAGES_AR: Record<string, MessageEntry> = {
  'daemon.worktree.gitLockedLive': (v) =>
    `تُقفل عملية git أخرى الملف ${v?.['lockPath'] ?? '.git/index.lock'} حاليًا. انتظر حتى تنتهي ثم أعد المحاولة.`,
  'daemon.worktree.gitLockedStale': (v) =>
    `ملف قفل git قديم (${v?.['lockPath'] ?? '.git/index.lock'}) يمنع إنشاء شجرة العمل. تأكد من عدم تشغيل أي عملية git، ثم احذف ملف القفل وأعد المحاولة.`,
  'daemon.worktree.gitLockedStaleWithAge': (v) =>
    `ملف قفل git قديم (${v?.['lockPath'] ?? '.git/index.lock'}، منذ ${v?.['age'] ?? ''}) يمنع إنشاء شجرة العمل. تأكد من عدم تشغيل أي عملية git، ثم احذف ملف القفل وأعد المحاولة.`,
};
