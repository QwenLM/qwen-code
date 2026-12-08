/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { preResolveHomeEnvOverrides } from '../../config/environment.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
  getUserSettingsPath,
  loadSettings,
} from '../../config/settings.js';
import { getTrustedFoldersPath } from '../../config/trustedFolders.js';

const MAX_CACHE_ENTRIES = 64;

interface CachedSetting {
  fingerprint: string;
  enabled: boolean;
}

function statSig(filePath: string): string {
  const st = fs.statSync(filePath, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : 'missing';
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function settingsFingerprint(workspaceCwd: string): string | null {
  try {
    const paths = [
      getSystemSettingsPath(),
      getSystemDefaultsPath(),
      getUserSettingsPath(),
      getTrustedFoldersPath(),
      new Storage(workspaceCwd).getWorkspaceSettingsPath(),
    ];
    const ideTrust = ideContextStore.get()?.workspaceState?.isTrusted;
    const ideScope = ideContextStore.getWorkspaceTrustScope(workspaceCwd);
    return `${realpathOr(os.homedir())}\0${realpathOr(workspaceCwd)}\0${String(
      ideTrust,
    )}\0${String(ideScope?.isTrusted)}:${ideScope?.root ?? ''}\0${paths
      .map((p) => `${p}=${statSig(p)}`)
      .join('\n')}`;
  } catch {
    return null;
  }
}

/**
 * Stat-validated reader for `experimental.agentCollaboration`.
 *
 * `GET /capabilities` evaluates this flag for every trusted workspace on each
 * request. Validating the settings, trust-store, and IDE-trust inputs avoids
 * re-reading, parsing, and merging settings on every call while still
 * reflecting on-disk and trust changes immediately and keeping the last valid
 * answer (without locking it into the cache) when a load fails transiently or
 * catches a file mid-edit.
 */
export function createAgentCollaborationSettingsReader(
  settingsLoader: typeof loadSettings = loadSettings,
): (workspaceCwd: string) => boolean {
  const lastKnown = new Map<string, boolean>();
  const cache = new Map<string, CachedSetting>();

  return (workspaceCwd: string): boolean => {
    preResolveHomeEnvOverrides();
    const fingerprint = settingsFingerprint(workspaceCwd);
    if (fingerprint !== null) {
      const hit = cache.get(workspaceCwd);
      if (hit && hit.fingerprint === fingerprint) {
        cache.delete(workspaceCwd);
        cache.set(workspaceCwd, hit);
        return hit.enabled;
      }
    }

    try {
      // A daemon-level probe, evaluated at boot and per request: its settings
      // diagnostics belong to no session, and writing them into whichever one
      // is ambient breaks untrusted-read log isolation.
      const settings = runWithoutDebugLogSession(() =>
        settingsLoader(workspaceCwd, {
          preserveInvalidWorkspaceSettings: true,
        }),
      );
      const enabled = settings.merged.experimental?.agentCollaboration === true;
      lastKnown.set(workspaceCwd, enabled);
      if (fingerprint !== null) {
        cache.delete(workspaceCwd);
        cache.set(workspaceCwd, { fingerprint, enabled });
        if (cache.size > MAX_CACHE_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
      }
      return enabled;
    } catch {
      // Never cache fallback answers: transient read errors or a broken
      // settings/trust file must recover on the next call once cleared.
      cache.delete(workspaceCwd);
      return lastKnown.get(workspaceCwd) ?? false;
    }
  };
}
