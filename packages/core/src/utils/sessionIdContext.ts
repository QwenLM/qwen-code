/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-async-context session ID, mirroring {@link promptIdContext}.
 *
 * `QWEN_CODE_SESSION_ID` historically lived only in `process.env`, which is
 * a single process-global slot. That is fine for the interactive CLI (one
 * session per process, switched via `Config.startNewSession()`), but breaks
 * in daemon mode where one process hosts many concurrent sessions: only the
 * first `Config` ever claims the env slot (see `sessionEnvClaimed` in
 * config.ts), so shells spawned by every later session would read a stale
 * session ID.
 *
 * Daemon-style hosts should wrap each session's execution entry points in
 * `sessionIdContext.run(sessionId, ...)`. `getShellContextEnvVars()` prefers
 * this context over `process.env`, falling back to the env var so the
 * single-session CLI behavior is unchanged.
 */
export const sessionIdContext = new AsyncLocalStorage<string>();

/**
 * Per-async-context project directory override for an in-flight call.
 *
 * Multi-session hosts that evict cached per-session registrations (e.g. LRU
 * eviction while a Shell invocation is still preparing or executing) can bind
 * the call's own project directory here so {@link getShellContextEnvVars}
 * never falls back to the process-global `QWEN_CODE_PROJECT_DIR` slot.
 */
export const sessionProjectDirContext = new AsyncLocalStorage<string>();

/**
 * Per-async-context model binding for an in-flight call.
 *
 * Keeps `QWEN_CODE_MODEL` and `QWEN_CODE_MODEL_IDENTITY` correct even when a
 * cached session registration is evicted by LRU while its tool load or shell
 * preparation is still in flight.
 */
export interface SessionModelBinding {
  readonly model: string;
  readonly identity?: string;
}

export const sessionModelContext = new AsyncLocalStorage<SessionModelBinding>();

/**
 * Each session's project dir, keyed by its session id.
 *
 * A subprocess needs this to find the harness's records for *its* session, and
 * cannot recompute it: the project dir is derived from the session's launch cwd,
 * and a subprocess may have `cd`-ed elsewhere (the /review skill moves into a PR
 * worktree). So it is passed down through the environment.
 *
 * A single process-global slot would be wrong for the same reason a single
 * session-id slot is: in daemon mode one process serves many sessions, the slot
 * holds whichever booted first, and every later session would hand its
 * subprocesses another session's directory. Keyed on the session, it is right for
 * all of them.
 */
const projectDirBySession = new Map<string, string>();

export function registerSessionProjectDir(
  sessionId: string,
  projectDir: string,
): void {
  if (sessionId && projectDir) projectDirBySession.set(sessionId, projectDir);
}

export function getSessionProjectDir(sessionId: string): string | undefined {
  return projectDirBySession.get(sessionId);
}

/**
 * Drop a session's entry when it ends.
 *
 * The map would otherwise grow one entry per session for the life of a daemon
 * process. A session's own dispose path calls this; a single-session CLI never
 * needs to, since the process is the session.
 */
export function unregisterSessionProjectDir(sessionId: string): void {
  projectDirBySession.delete(sessionId);
}

/**
 * Each session's active model id, keyed by its session id.
 *
 * A subprocess that reports which model ran (the /review compose step) needs
 * the model that is ACTIVE in this session, and settings files are not a
 * substitute: they miss /model switches and, under QWEN_HOME isolation,
 * describe a different home entirely. So the live model is passed down through
 * the environment.
 *
 * Keyed on the session for the same reason the project dir is: a single
 * process-global slot holds whichever session booted first, and in daemon mode
 * every later session would then hand its subprocesses another session's model
 * — a confidently-wrong id, worse than an absent one.
 */
const modelBySession = new Map<string, string>();

/**
 * The same model qualified by WHERE it resolves — `<model>@<8 hex of
 * authType+baseUrl>` — keyed per session for the reason above, and for one
 * more: a bare id is unique only inside one provider configuration, so a
 * session handed ANOTHER session's qualification is handed a confidently
 * wrong answer that passes gates the coarse id would have failed.
 */
const modelIdentityBySession = new Map<string, string>();

export function registerSessionModel(
  sessionId: string,
  model: string,
  identity?: string,
): void {
  if (!sessionId || !model) return;
  modelBySession.set(sessionId, model);
  // Registered together, dropped together: an identity left behind by an
  // earlier model would qualify the wrong one.
  if (identity) modelIdentityBySession.set(sessionId, identity);
  else modelIdentityBySession.delete(sessionId);
}

export function getSessionModel(sessionId: string): string | undefined {
  return modelBySession.get(sessionId);
}

export function getSessionModelIdentity(sessionId: string): string | undefined {
  return modelIdentityBySession.get(sessionId);
}

/**
 * Drop a session's entry when it ends, for the same reason as
 * {@link unregisterSessionProjectDir}: the map would otherwise grow one entry
 * per session for the life of a daemon process.
 */
export function unregisterSessionModel(sessionId: string): void {
  modelBySession.delete(sessionId);
  modelIdentityBySession.delete(sessionId);
}
