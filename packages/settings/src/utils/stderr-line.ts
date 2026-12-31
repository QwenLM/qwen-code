/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Copies of two writers, and of the decorator the second one applies, from the
// CLI's stdio helpers, which live in the serve package's
// support/utils/stdioHelpers.ts. This package cannot import them. That file
// cannot re-export these in turn: a scripts test loads it in a CI job that
// builds no package. The daemon sets the decorator on both copies.

/**
 * Writes a message to stderr with a trailing newline.
 * Avoids double newlines if the message already ends with one.
 */
export const writeStderrLine = (message: string): void => {
  process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
};

let stderrLineDecorator: ((line: string) => string) | undefined;

/**
 * Registers an optional decorator invoked by {@link writeStderrLineSafe}, as
 * the CLI's `setStderrLineDecorator` does for its copy.
 */
export function setStderrLineDecorator(
  decorator: ((line: string) => string) | undefined,
): void {
  stderrLineDecorator = decorator;
}

/**
 * `writeStderrLine` that cannot throw.
 *
 * `process.stderr.write` throws on EPIPE or a closed fd — reachable whenever
 * the reader goes away (`qwen … | head`) or a daemon redirects its stderr. Use
 * it only where the write is incidental to the work in hand.
 */
export const writeStderrLineSafe = (message: string): void => {
  let decorated = message;
  if (stderrLineDecorator) {
    try {
      decorated = stderrLineDecorator(message);
    } catch {
      decorated = message;
    }
  }
  try {
    writeStderrLine(decorated);
  } catch {
    // stderr is gone. There is, definitionally, nowhere to report that.
  }
};
