/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface TranscriptWriteBarrierRecorder {
  runWithWriteBarrier<T>(operation: () => Promise<T>): Promise<T>;
  flush(): Promise<void>;
  writeFailure?: unknown;
  acceptingWrites?: boolean;
  state?: string;
}

/**
 * A write-barrier refusal is only a lifecycle miss when the recorder has
 * stopped accepting writes and has not latched a writeFailure. Do not key
 * this on `instanceof SessionWriterUnavailableError`: the barrier rethrows
 * writeFailure first, and that failure can itself be that class.
 */
export function isWriterLifecycleUnavailable(recording: object): boolean {
  const writer = recording as {
    writeFailure?: unknown;
    acceptingWrites?: boolean;
    state?: string;
  };
  if (writer.writeFailure != null) {
    return false;
  }
  return (
    writer.acceptingWrites === false ||
    (writer.state !== undefined && writer.state !== 'active')
  );
}

/**
 * Sequences a backward/latest transcript disk read behind queued appends.
 * When the recorder is lifecycle-inactive with no latched writeFailure,
 * drains the queued tail via `flush()` before reading; any writeFailure
 * latched before or during `flush()` fails the read.
 */
export async function readBackwardTranscriptWithBarrier<T>(options: {
  recording: TranscriptWriteBarrierRecorder;
  sessionId: string;
  readPersistedPage: () => Promise<T>;
  logger: { debug: (message: string) => void };
}): Promise<T> {
  let readAttempted = false;
  const runRead = async (): Promise<T> => {
    readAttempted = true;
    return await options.readPersistedPage();
  };
  return await options.recording
    .runWithWriteBarrier(runRead)
    .catch(async (error: unknown) => {
      if (readAttempted || !isWriterLifecycleUnavailable(options.recording)) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      options.logger.debug(
        `[ACP] sessionTranscript lifecycle fallback session=${options.sessionId} error=${reason}`,
      );
      await options.recording.flush();
      return await runRead();
    });
}
