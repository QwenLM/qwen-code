/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { trace as otelTrace } from '@opentelemetry/api';
import { setStderrLineDecorator as setSettingsStderrLineDecorator } from '@qwen-code/settings/utils/stderr-line.js';
import { setStderrLineDecorator } from '@qwen-code/serve/support/utils/stdioHelpers.js';

/**
 * Prefixes the daemon's `writeStderrLineSafe` lines with the active span's
 * trace and span ids. The settings layer writes through its own copy of the
 * writer, so that copy gets the same decorator.
 */
export function installStderrTraceDecorator(): void {
  const decorate = (line: string): string => {
    if (line.includes('trace_id=')) return line;
    const spanContext = otelTrace.getActiveSpan()?.spanContext();
    if (
      !spanContext ||
      !spanContext.traceId ||
      spanContext.traceId === '00000000000000000000000000000000'
    ) {
      return line;
    }
    return `[trace_id=${spanContext.traceId} span_id=${spanContext.spanId}] ${line}`;
  };
  setStderrLineDecorator(decorate);
  setSettingsStderrLineDecorator(decorate);
}
