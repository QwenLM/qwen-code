/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { recoverLegacySessionWriter } from '@qwen-code/qwen-code-core/services/session-writer-recovery.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { initSessionService } from './common.js';

interface RecoverArgs {
  sessionId: string;
  writersStopped?: boolean;
  acceptAppend?: string;
}

export const recoverWriterCommand: CommandModule<unknown, RecoverArgs> = {
  command: 'recover-writer <sessionId>',
  describe: 'Preview or recover a legacy deletion lock after an offline review',
  builder: (yargs) =>
    yargs
      .positional('sessionId', {
        type: 'string',
        demandOption: true,
        describe: 'Original session UUID',
      })
      .option('writers-stopped', {
        type: 'boolean',
        describe:
          'Confirm every writer, including detached children, has stopped',
      })
      .option('accept-append', {
        type: 'string',
        describe: 'Accept the reviewed append using the exact preview digest',
      }),
  handler: async ({ sessionId, writersStopped, acceptAppend }) => {
    try {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId))
        throw new Error('Expected a session UUID.');
      if ((acceptAppend !== undefined) !== (writersStopped === true))
        throw new Error(
          'Recovery requires both --writers-stopped and --accept-append.',
        );
      const service = initSessionService();
      service.assertLegacySessionExecution(sessionId);
      const result = await recoverLegacySessionWriter(
        {
          runtimeBaseDir: Storage.getRuntimeBaseDir(),
          sessionId,
          transcriptPath: service.getSessionTranscriptPath(sessionId),
        },
        writersStopped && acceptAppend !== undefined
          ? { writersStopped, acceptAppend }
          : undefined,
      );
      if (result.backup) {
        writeStdoutLine(
          `Recovered ${sessionId}. Private backup: ${result.backup}`,
        );
      } else {
        writeStdoutLine(
          `Preview only. Review ${result.appendedRecords} appended records from byte ${result.sealedBytes} in ${result.transcriptPath}`,
        );
        writeStdoutLine(
          `After verifying the changes and stopping all writers, repeat with --writers-stopped --accept-append ${result.digest}`,
        );
      }
    } catch (error) {
      writeStderrLine(
        error instanceof Error ? error.message : 'Writer recovery failed.',
      );
      process.exitCode = 1;
    }
  },
};
