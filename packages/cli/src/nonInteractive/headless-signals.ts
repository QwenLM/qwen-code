/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { limitStdoutFlush } from '../utils/flush-stdout.js';

export class HeadlessSignalAbort extends DOMException {
  constructor(readonly signal: NodeJS.Signals) {
    super('Operation cancelled.', 'AbortError');
  }
}

export function listenForHeadlessSignals(
  controller: AbortController,
): () => void {
  const abort = (signal: NodeJS.Signals) => {
    limitStdoutFlush();
    controller.abort(new HeadlessSignalAbort(signal));
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  return () => {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  };
}
