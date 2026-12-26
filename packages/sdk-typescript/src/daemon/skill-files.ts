/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSkillCreateRequest,
  DaemonSkillFileContent,
  DaemonSkillFileDeleteResult,
  DaemonSkillFileWriteRequest,
  DaemonSkillFileWriteResult,
  DaemonSkillFilesResult,
  DaemonSkillSourceRefreshResult,
} from './skill-files-types.js';
import type {
  DaemonSkillLevel,
  DaemonSkillMutationResult,
  DaemonSkillScope,
} from './types.js';

const SKILL_SOURCE_REFRESH_TIMEOUT_MS = 130_000;

export interface DaemonSkillFilesRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DaemonSkillFilesReadOptions
  extends DaemonSkillFilesRequestOptions {
  level?: DaemonSkillLevel;
}

export interface DaemonSkillFilesClient {
  listFiles(
    skillName: string,
    options?: DaemonSkillFilesReadOptions,
  ): Promise<DaemonSkillFilesResult>;
  readFile(
    skillName: string,
    filePath: string,
    options?: DaemonSkillFilesReadOptions,
  ): Promise<DaemonSkillFileContent>;
  create(
    request: DaemonSkillCreateRequest,
    options?: DaemonSkillFilesRequestOptions,
  ): Promise<DaemonSkillMutationResult>;
  writeFile(
    skillName: string,
    request: DaemonSkillFileWriteRequest,
    options?: DaemonSkillFilesRequestOptions,
  ): Promise<DaemonSkillFileWriteResult>;
  deleteFile(
    skillName: string,
    filePath: string,
    scope: DaemonSkillScope,
    options?: DaemonSkillFilesRequestOptions,
  ): Promise<DaemonSkillFileDeleteResult>;
  refreshFromSource(
    skillName: string,
    scope: DaemonSkillScope,
    options?: DaemonSkillFilesRequestOptions,
  ): Promise<DaemonSkillSourceRefreshResult>;
}

export type SkillFilesJsonRequester = <T>(
  path: string,
  label: string,
  opts?: {
    method?: string;
    body?: unknown;
    timeoutMs?: number;
    mode?: 'transport' | 'rest';
    signal?: AbortSignal;
  },
) => Promise<T>;

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

export function createDaemonSkillFilesClient(
  request: SkillFilesJsonRequester,
  basePath: string,
): DaemonSkillFilesClient {
  return {
    listFiles(skillName, options) {
      const query = new URLSearchParams();
      if (options?.level) query.set('level', options.level);
      const suffix = query.toString() ? `?${query}` : '';
      return request<DaemonSkillFilesResult>(
        `${basePath}/${encodeSegment(skillName)}/files${suffix}`,
        `GET ${basePath}/:name/files`,
        {
          mode: 'rest',
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        },
      );
    },

    readFile(skillName, filePath, options) {
      const query = new URLSearchParams({ path: filePath });
      if (options?.level) query.set('level', options.level);
      return request<DaemonSkillFileContent>(
        `${basePath}/${encodeSegment(skillName)}/file?${query}`,
        `GET ${basePath}/:name/file`,
        {
          mode: 'rest',
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        },
      );
    },

    create(payload, options) {
      return request<DaemonSkillMutationResult>(
        `${basePath}/create`,
        `POST ${basePath}/create`,
        {
          method: 'POST',
          body: payload,
          mode: 'rest',
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        },
      );
    },

    writeFile(skillName, payload, options) {
      return request<DaemonSkillFileWriteResult>(
        `${basePath}/${encodeSegment(skillName)}/file`,
        `PUT ${basePath}/:name/file`,
        {
          method: 'PUT',
          body: payload,
          mode: 'rest',
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        },
      );
    },

    deleteFile(skillName, filePath, scope, options) {
      const query = new URLSearchParams({ scope, path: filePath });
      return request<DaemonSkillFileDeleteResult>(
        `${basePath}/${encodeSegment(skillName)}/file?${query}`,
        `DELETE ${basePath}/:name/file`,
        {
          method: 'DELETE',
          mode: 'rest',
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        },
      );
    },

    refreshFromSource(skillName, scope, options) {
      return request<DaemonSkillSourceRefreshResult>(
        `${basePath}/${encodeSegment(skillName)}/refresh-source`,
        `POST ${basePath}/:name/refresh-source`,
        {
          method: 'POST',
          body: { scope },
          mode: 'rest',
          timeoutMs: options?.timeoutMs ?? SKILL_SOURCE_REFRESH_TIMEOUT_MS,
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      );
    },
  };
}
