/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import {
  setPromptTimeSidecarBeforeWriteHookForTest,
  type SessionPromptTimeSidecar,
} from './session-prompt-time-sidecar.js';

export type SessionPromptTimeSidecarPayload = Omit<
  SessionPromptTimeSidecar,
  'version'
>;

export interface MakeSidecarPayloadInput {
  sessionId: string;
  dev: number;
  ino: number;
  snapshotSize: number;
  leafUuid: string;
  cwd?: string;
  lastUpdated?: string;
  lastUserPromptAt?: string | null;
  overrides?: Partial<SessionPromptTimeSidecarPayload>;
}

const DEFAULT_TIMESTAMP = '2026-12-10T00:00:00.000Z';

export function makeSidecarPayload(
  input: MakeSidecarPayloadInput,
): SessionPromptTimeSidecarPayload {
  const {
    sessionId,
    dev,
    ino,
    snapshotSize,
    leafUuid,
    cwd = '/repo',
    lastUpdated = DEFAULT_TIMESTAMP,
    lastUserPromptAt = DEFAULT_TIMESTAMP,
    overrides,
  } = input;
  return {
    fileIdentity: { dev, ino },
    snapshotSize,
    lastUpdated,
    lastUserPromptAt,
    leafUuid,
    firstRecordOwner: { sessionId, cwd },
    ...overrides,
  };
}

export interface ParkedSidecarWrite {
  reached: string[];
  release: () => void;
  waitUntilParked: (sidecarPath?: string) => Promise<void>;
  settleTurns: (turns?: number) => Promise<void>;
  dispose: () => void;
}

export function parkSidecarWrite(options?: {
  parkPath?: string;
  onParked?: (sidecarPath: string) => void | Promise<void>;
  onEnqueue?: (sidecarPath: string, snapshotSize: number) => void;
}): ParkedSidecarWrite {
  const reached: string[] = [];
  let parked = false;
  let released = false;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = () => {
      if (released) return;
      released = true;
      resolve();
    };
  });
  const parkResolved = options?.parkPath
    ? path.resolve(options.parkPath)
    : undefined;

  setPromptTimeSidecarBeforeWriteHookForTest(async (sidecarPath) => {
    const resolved = path.resolve(sidecarPath);
    reached.push(resolved);
    const shouldPark =
      !parked && (parkResolved === undefined || resolved === parkResolved);
    if (!shouldPark) return;
    parked = true;
    await gate;
    await options?.onParked?.(sidecarPath);
  }, options?.onEnqueue);

  const dispose = (): void => {
    releaseGate();
    setPromptTimeSidecarBeforeWriteHookForTest(undefined);
  };

  return {
    reached,
    release: releaseGate,
    waitUntilParked: async (sidecarPath?: string) => {
      const target = sidecarPath ? path.resolve(sidecarPath) : undefined;
      while (
        target === undefined ? !parked : !reached.includes(target) || !parked
      ) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    settleTurns: async (turns = 20) => {
      for (let i = 0; i < turns; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    dispose,
  };
}
