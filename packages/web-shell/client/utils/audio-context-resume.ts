/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const POST_MIC_RESUME_TIMEOUT_MS = 500;

/**
 * Best-effort resume for an AudioContext the OS may have interrupted or
 * suspended while getUserMedia switches the audio session. Bounded so a
 * stalled resume() cannot hang the caller.
 */
export async function resumeAudioContextAfterMic(
  context: AudioContext,
): Promise<void> {
  if (context.state === 'running') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      context.resume().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, POST_MIC_RESUME_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
