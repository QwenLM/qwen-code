/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Copies of two writers from the CLI's utils/stdioHelpers.ts, which this
// package cannot import. That file cannot re-export these in turn: a scripts
// test loads it in a CI job that builds no package.

/**
 * Writes a message to stderr with a trailing newline.
 * Avoids double newlines if the message already ends with one.
 */
export const writeStderrLine = (message: string): void => {
  process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
};

/**
 * `writeStderrLine` that cannot throw.
 *
 * `process.stderr.write` throws on EPIPE or a closed fd — reachable whenever
 * the reader goes away (`qwen … | head`) or a daemon redirects its stderr. Use
 * it only where the write is incidental to the work in hand.
 */
export const writeStderrLineSafe = (message: string): void => {
  try {
    writeStderrLine(message);
  } catch {
    // stderr is gone. There is, definitionally, nowhere to report that.
  }
};
