/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** A single configured remote. `pushUrl` equals `fetchUrl` unless a
 * push-URL override is configured (`git remote set-url --push`). */
export interface DaemonGitRemoteInfo {
  name: string;
  fetchUrl: string;
  /** URL after `url.*.insteadOf` rewrites when it differs from `fetchUrl`. */
  effectiveFetchUrl?: string;
  pushUrl: string;
  /** Configured fetch URLs beyond the first (multi-fetch remotes). */
  extraFetchUrls: number;
  /** Configured push URLs beyond the first (mirror-push remotes). */
  extraPushUrls: number;
  /** The remote feeds a partial clone (`remote.<name>.promisor`). */
  promisor: boolean;
  /** `remote.<name>.partialclonefilter` value when configured. */
  partialCloneFilter?: string;
  /** A configured fetch refspec differs from git's add-time default. */
  customRefspec: boolean;
  /** Other `remote.<name>.*` settings (proxy, mirror, tagopt, …) that
   * removal destroys and re-adding cannot restore. */
  otherSettings: number;
}

/** Response from `GET /workspaces/:workspace/git/remotes`. */
export interface DaemonGitRemotesResult {
  v: 1;
  workspaceCwd: string;
  available: boolean;
  remotes: DaemonGitRemoteInfo[];
}

/** Response from the remote add/remove mutations: the fresh list. */
export interface DaemonGitRemoteMutationResult {
  v: 1;
  workspaceCwd: string;
  remotes: DaemonGitRemoteInfo[];
}
