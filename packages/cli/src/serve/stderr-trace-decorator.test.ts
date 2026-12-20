/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { trace, type Span } from '@opentelemetry/api';
import {
  setStderrLineDecorator as setSettingsStderrLineDecorator,
  writeStderrLineSafe as writeSettingsStderrLineSafe,
} from '@qwen-code/settings/utils/stderr-line.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setStderrLineDecorator,
  writeStderrLineSafe,
} from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { installStderrTraceDecorator } from './stderr-trace-decorator.js';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const SPAN_ID = 'b7ad6b7169203331';

function setActiveTraceId(traceId: string): void {
  vi.spyOn(trace, 'getActiveSpan').mockReturnValue({
    spanContext: () => ({ traceId, spanId: SPAN_ID, traceFlags: 1 }),
  } as Span);
}

afterEach(() => {
  setStderrLineDecorator(undefined);
  setSettingsStderrLineDecorator(undefined);
  vi.restoreAllMocks();
});

describe('installStderrTraceDecorator', () => {
  it.each([
    ['the CLI', writeStderrLineSafe],
    ['the settings layer', writeSettingsStderrLineSafe],
  ])('prefixes the lines %s writes with the active span', (_, write) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    setActiveTraceId(TRACE_ID);
    installStderrTraceDecorator();

    write('warning');

    expect(stderr).toHaveBeenCalledWith(
      `[trace_id=${TRACE_ID} span_id=${SPAN_ID}] warning\n`,
    );
  });

  it('leaves a line alone without a valid span, or when it names a trace', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    installStderrTraceDecorator();

    writeSettingsStderrLineSafe('no span');
    setActiveTraceId('00000000000000000000000000000000');
    writeSettingsStderrLineSafe('invalid span');
    setActiveTraceId(TRACE_ID);
    writeSettingsStderrLineSafe('[trace_id=x span_id=y] tagged');

    expect(stderr.mock.calls).toEqual([
      ['no span\n'],
      ['invalid span\n'],
      ['[trace_id=x span_id=y] tagged\n'],
    ]);
  });
});
