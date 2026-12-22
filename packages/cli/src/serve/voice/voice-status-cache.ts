/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import { preResolveHomeEnvOverrides } from '@qwen-code/settings/config/environment.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
  getUserSettingsPath,
} from '@qwen-code/settings/config/settings.js';
import { getTrustedFoldersPath } from '@qwen-code/settings/config/trustedFolders.js';
import type { WorkspaceVoiceStatus } from '@qwen-code/serve/support/services/voice-service.js';
import {
  realpathOr,
  statSig,
} from '@qwen-code/serve/support/serve/stat-cache-utils.js';

export interface VoiceStatusCacheReadInput {
  workspaceCwd: string;
  workspaceTrusted: boolean | undefined;
  includeModels: boolean;
  externalVersion?: number;
  catalogKey?: string;
  compute: () => WorkspaceVoiceStatus;
}

interface CachedVoiceStatusEntry {
  baseKey: string;
  basicStatus?: WorkspaceVoiceStatus;
  fullKey?: string;
  fullStatus?: WorkspaceVoiceStatus;
}

function cloneVoiceStatus(
  status: WorkspaceVoiceStatus,
  includeModels: boolean,
): WorkspaceVoiceStatus {
  return {
    ...status,
    availableVoiceModels: includeModels
      ? status.availableVoiceModels.map((model) => ({ ...model }))
      : [],
  };
}

/**
 * Per-runtime cache for workspace voice status projections.
 *
 * Scoped to one workspace runtime/generation (never process-global and never
 * shared across primary and secondary workspaces). Computes a pre-load stat
 * fingerprint of the active settings files plus explicit invalidation counters
 * and trust state so external edits, in-daemon writes, and trust transitions
 * invalidate deterministically.
 */
export class WorkspaceVoiceStatusCache {
  private localVersion = 0;
  private entry: CachedVoiceStatusEntry | undefined;

  invalidate(): void {
    this.localVersion += 1;
    this.entry = undefined;
  }

  read(input: VoiceStatusCacheReadInput): WorkspaceVoiceStatus {
    const baseKey = this.computeBaseKey(
      input.workspaceCwd,
      input.workspaceTrusted,
      input.externalVersion ?? 0,
    );
    const fullKey =
      baseKey !== undefined && input.includeModels
        ? `${baseKey}\0${input.catalogKey ?? ''}`
        : undefined;

    if (baseKey !== undefined && this.entry?.baseKey === baseKey) {
      if (input.includeModels) {
        if (this.entry.fullStatus && this.entry.fullKey === fullKey) {
          return cloneVoiceStatus(this.entry.fullStatus, true);
        }
      } else if (this.entry.basicStatus) {
        return cloneVoiceStatus(this.entry.basicStatus, false);
      } else if (this.entry.fullStatus) {
        return cloneVoiceStatus(this.entry.fullStatus, false);
      }
    }

    const versionBeforeLoad = this.localVersion;
    const status = input.compute();

    if (baseKey !== undefined && this.localVersion === versionBeforeLoad) {
      const existing =
        this.entry && this.entry.baseKey === baseKey ? this.entry : { baseKey };
      if (input.includeModels) {
        existing.fullKey = fullKey;
        existing.fullStatus = cloneVoiceStatus(status, true);
        existing.basicStatus = cloneVoiceStatus(status, false);
      } else {
        existing.basicStatus = cloneVoiceStatus(status, false);
      }
      this.entry = existing;
    }

    return cloneVoiceStatus(status, input.includeModels);
  }

  private computeBaseKey(
    workspaceCwd: string,
    workspaceTrusted: boolean | undefined,
    externalVersion: number,
  ): string | undefined {
    try {
      preResolveHomeEnvOverrides();
      const systemPath = getSystemSettingsPath();
      const systemDefaultsPath = getSystemDefaultsPath();
      const userPath = getUserSettingsPath();
      const subscriptionCredentialsPath = path.join(
        Storage.getGlobalQwenDir(),
        'subscription_credentials.json',
      );
      const parts = [
        String(this.localVersion),
        String(externalVersion),
        workspaceTrusted === undefined ? 'u' : workspaceTrusted ? '1' : '0',
        realpathOr(workspaceCwd),
        realpathOr(os.homedir()),
        `${systemPath}=${statSig(systemPath)}`,
        `${systemDefaultsPath}=${statSig(systemDefaultsPath)}`,
        `${userPath}=${statSig(userPath)}`,
        `${subscriptionCredentialsPath}=${statSig(subscriptionCredentialsPath)}`,
      ];
      if (workspaceTrusted !== false) {
        const workspacePath = new Storage(
          workspaceCwd,
        ).getWorkspaceSettingsPath();
        parts.push(`${workspacePath}=${statSig(workspacePath)}`);
      }
      if (workspaceTrusted === undefined) {
        const trustedPath = getTrustedFoldersPath();
        parts.push(
          `${trustedPath}=${statSig(trustedPath)}`,
          `ideTrust=${String(ideContextStore.get()?.workspaceState?.isTrusted)}`,
        );
      }
      return parts.join('\0');
    } catch {
      return undefined;
    }
  }
}
