/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { Storage } from '../../config/storage.js';
import { isNodeError } from '../../utils/errors.js';
import { writeFileAtomic } from '../../utils/fileWriteUtils.js';
import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseBoolean, parseEnabledGateValue } from './gateParseUtils.js';

// 恢复早于 QCS 首批配置，先沿用记忆值；关闭仅禁用保留段裁剪与正文跳读。
export const TRANSCRIPT_RESUME_FAST_READ_GATE = 'transcript_resume_fast_read';

/** 0 or 1, ahead of QCS and the remembered value. */
export const ENV_TRANSCRIPT_RESUME_FAST_READ = `${BRAND_FIXED_ENV_PREFIX}TRANSCRIPT_RESUME_FAST_READ`;

export interface TranscriptResumeFastRead {
  readonly enabled: boolean;
  readonly source: 'env' | 'qcs' | 'remembered' | 'default';
}

let remembered:
  | {
      readonly file: string;
      value: Promise<boolean | undefined>;
      writeFailed: boolean;
    }
  | undefined;

function rememberedValue(): Promise<boolean | undefined> {
  const file = path.join(
    Storage.getGlobalConfigDir(),
    'transcript-resume-fast-read.json',
  );
  if (remembered?.file !== file) {
    remembered = {
      file,
      writeFailed: false,
      value: fs.readFile(file, 'utf8').then(parseBoolean, (error: unknown) => {
        if (!isNodeError(error) || error.code !== 'ENOENT') {
          runLogger.warn(
            '[config-service] Could not read the remembered transcript_resume_fast_read value',
            { code: isNodeError(error) ? error.code : undefined },
          );
        }
        return undefined;
      }),
    };
  }
  return remembered.value;
}

export async function resolveTranscriptResumeFastRead(): Promise<TranscriptResumeFastRead> {
  const override = parseBoolean(process.env[ENV_TRANSCRIPT_RESUME_FAST_READ]);
  if (override !== undefined) return { enabled: override, source: 'env' };
  const live = getConfigValue(TRANSCRIPT_RESUME_FAST_READ_GATE);
  if (live !== undefined && live !== null) {
    const enabled = parseEnabledGateValue(live);
    if (enabled !== undefined) return { enabled, source: 'qcs' };
    runLogger.warn(
      '[config-service] Ignoring invalid transcript_resume_fast_read feature gate value',
    );
  }
  const last = await rememberedValue();
  return last === undefined
    ? { enabled: true, source: 'default' }
    : { enabled: last, source: 'remembered' };
}

export function rememberTranscriptResumeFastRead(value: unknown): Promise<void> {
  const next = parseEnabledGateValue(value);
  if (next === undefined) return Promise.resolve();
  const previous = rememberedValue();
  const entry = remembered!;
  entry.value = previous.then(async (current) => {
    if (current === next && !entry.writeFailed) return current;
    try {
      await fs.mkdir(path.dirname(entry.file), { recursive: true });
      await writeFileAtomic(entry.file, String(next));
      entry.writeFailed = false;
    } catch (error) {
      // 写盘失败不改变本进程生效值，同值更新也须重试落盘。
      entry.writeFailed = true;
      runLogger.warn(
        '[config-service] Could not remember the transcript_resume_fast_read value',
        { code: isNodeError(error) ? error.code : undefined },
      );
    }
    return next;
  });
  return entry.value.then(() => undefined);
}

export function registerTranscriptResumeFastReadFeature(): void {
  subscribeConfigValue(TRANSCRIPT_RESUME_FAST_READ_GATE, (value) => {
    void rememberTranscriptResumeFastRead(value);
  });
}
