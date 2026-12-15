/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { preResolveHomeEnvOverrides } from '../../config/environment.js';
import { getOperatorSettingsPaths } from '../../config/execution-sandbox-settings.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
  getUserSettingsPath,
  loadSettings,
  readGlobalSettingsLayersSnapshot,
  type GlobalSettingsLayersSnapshot,
} from '../../config/settings.js';
import { getTrustedFoldersPath } from '../../config/trustedFolders.js';
import {
  realpathOr,
  setBoundedLru,
  statSig,
  touchLru,
} from '../stat-cache-utils.js';

const MAX_CACHE_ENTRIES = 64;

interface CachedSetting {
  fingerprint: string;
  enabled: boolean;
}

interface CachedGlobalLayers {
  fingerprint: string;
  snapshot: GlobalSettingsLayersSnapshot;
}

function globalSettingsFingerprint(): string | null {
  try {
    const homeDir = os.homedir();
    const userSettingsPath = getUserSettingsPath();
    // The reusable snapshot also freezes operatorSandboxSettings, which
    // resolves its user scope through the lite storage helper rather than
    // getUserSettingsPath(); validate the reader's own paths so an operator
    // policy edit cannot slip past a global-cache hit. Deduplicated because
    // statSig is an uncached statSync.
    const paths = [
      ...new Set([
        getSystemSettingsPath(),
        getSystemDefaultsPath(),
        userSettingsPath,
        ...(process.env['QWEN_HOME'] ? [] : [path.join(homeDir, '.env')]),
        path.join(path.dirname(userSettingsPath), '.env'),
        ...getOperatorSettingsPaths(),
      ]),
    ];
    return `${realpathOr(homeDir)}\0${paths
      .map((p) => `${p}=${statSig(p)}`)
      .join('\n')}`;
  } catch {
    return null;
  }
}

function trustedFoldersStatFingerprint(): string {
  const path = getTrustedFoldersPath();
  return `${path}=${statSig(path)}`;
}

function settingsFingerprint(
  workspaceCwd: string,
  globalFp: string | null,
  trustedFoldersFingerprint: () => string,
): string | null {
  if (globalFp === null) return null;
  try {
    const workspaceSettingsPath = new Storage(
      workspaceCwd,
    ).getWorkspaceSettingsPath();
    const ideTrust = ideContextStore.get()?.workspaceState?.isTrusted;
    const ideScope = ideContextStore.getWorkspaceTrustScope(workspaceCwd);
    // The argument already contains a stat fingerprint, not a path to stat.
    return `${globalFp}\0${realpathOr(workspaceCwd)}\0${String(
      ideTrust,
    )}\0${String(ideScope?.isTrusted)}:${ideScope?.root ?? ''}\0${trustedFoldersFingerprint()}\0${workspaceSettingsPath}=${statSig(workspaceSettingsPath)}`;
  } catch {
    return null;
  }
}

export type AgentCollaborationSettingsReader = ((
  workspaceCwd: string,
) => boolean) & {
  /**
   * Returns a reader scoped to one synchronous evaluation pass (for example a
   * single `GET /capabilities` request). The workspace-invariant global
   * fingerprint is computed lazily on the first workspace checked in that pass
   * and reused for the remaining workspaces; per-workspace stat validation
   * still runs for every workspace, and the next pass re-stats global files
   * fresh.
   */
  forPass: () => (workspaceCwd: string) => boolean;
};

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
): AgentCollaborationSettingsReader {
  const lastKnown = new Map<string, boolean>();
  const cache = new Map<string, CachedSetting>();
  let cachedGlobal: CachedGlobalLayers | undefined;

  const evaluate = (
    workspaceCwd: string,
    globalFp: string | null,
    trustedFoldersFingerprint: () => string,
  ): boolean => {
    const fingerprint = settingsFingerprint(
      workspaceCwd,
      globalFp,
      trustedFoldersFingerprint,
    );
    if (fingerprint !== null) {
      const hit = cache.get(workspaceCwd);
      if (hit && hit.fingerprint === fingerprint) {
        touchLru(cache, workspaceCwd, hit);
        return hit.enabled;
      }
    }

    try {
      // A daemon-level probe, evaluated at boot and per request: its settings
      // diagnostics belong to no session, and writing them into whichever one
      // is ambient breaks untrusted-read log isolation.
      const settings = runWithoutDebugLogSession(() => {
        let globalLayersSnapshot: GlobalSettingsLayersSnapshot | undefined;
        if (settingsLoader === loadSettings && globalFp !== null) {
          if (cachedGlobal && cachedGlobal.fingerprint === globalFp) {
            globalLayersSnapshot = cachedGlobal.snapshot;
          } else {
            let freshGlobal: GlobalSettingsLayersSnapshot;
            try {
              freshGlobal = readGlobalSettingsLayersSnapshot();
            } catch (error) {
              cachedGlobal = undefined;
              throw error;
            }
            if (freshGlobal.errors.length === 0) {
              cachedGlobal = {
                fingerprint: globalFp,
                snapshot: freshGlobal,
              };
            }
            globalLayersSnapshot = freshGlobal;
          }
        }
        return settingsLoader(workspaceCwd, {
          skipLoadEnvironment: true,
          preserveInvalidWorkspaceSettings: true,
          ...(globalLayersSnapshot !== undefined
            ? { globalLayersSnapshot }
            : {}),
        });
      });
      const enabled = settings.merged.experimental?.agentCollaboration === true;
      lastKnown.set(workspaceCwd, enabled);
      if (fingerprint !== null) {
        setBoundedLru(
          cache,
          workspaceCwd,
          { fingerprint, enabled },
          MAX_CACHE_ENTRIES,
        );
      }
      return enabled;
    } catch {
      // Never cache fallback answers: transient read errors or a broken
      // settings/trust file must recover on the next call once cleared.
      // A workspace-local failure must not invalidate the shared global snapshot.
      cache.delete(workspaceCwd);
      return lastKnown.get(workspaceCwd) ?? false;
    }
  };

  const readDirect = (workspaceCwd: string): boolean => {
    preResolveHomeEnvOverrides();
    return evaluate(
      workspaceCwd,
      globalSettingsFingerprint(),
      trustedFoldersStatFingerprint,
    );
  };

  return Object.assign(readDirect, {
    forPass: (): ((workspaceCwd: string) => boolean) => {
      let computed = false;
      let passGlobalFp: string | null = null;
      let passTrustedFoldersFp: string | undefined;
      return (workspaceCwd: string): boolean => {
        if (!computed) {
          preResolveHomeEnvOverrides();
          passGlobalFp = globalSettingsFingerprint();
          computed = true;
        }
        return evaluate(workspaceCwd, passGlobalFp, () => {
          passTrustedFoldersFp ??= trustedFoldersStatFingerprint();
          return passTrustedFoldersFp;
        });
      };
    },
  });
}
