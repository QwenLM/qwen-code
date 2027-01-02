/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef, useState, type ReactNode } from 'react';
import {
  Box,
  getFrameController,
  render,
  Text,
  useBoxMetrics,
  type DOMElement,
  type Instance,
} from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';

const BSU = '\u001B[?2026h';
const ESU = '\u001B[?2026l';
const ERASE_LINE = '\u001B[2K';
const ERASE_END_LINE = '\u001B[K';

const mountedApps = new Set<Instance>();

afterEach(async () => {
  for (const app of mountedApps) {
    await act(async () => {
      app.unmount();
    });
    await app.waitUntilRenderFlush();
  }
  mountedApps.clear();
  vi.unstubAllEnvs();
});

function createCaptureStdout(columns = 20, rows = 6) {
  const writes: string[] = [];
  const stdout = Object.create(process.stdout, {
    columns: { value: columns },
    rows: { value: rows },
    isTTY: { value: true },
    write: {
      value(
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | (() => void),
        callback?: () => void,
      ) {
        const str = String(chunk);
        if (str.length > 0) {
          writes.push(str);
        }
        const done =
          typeof encodingOrCallback === 'function'
            ? encodingOrCallback
            : callback;
        done?.();
        return true;
      },
    },
  }) as NodeJS.WriteStream;

  return {
    stdout,
    writes,
    reset: () => {
      writes.length = 0;
    },
  };
}

async function mountIncremental(
  node: ReactNode,
  stdout: NodeJS.WriteStream,
): Promise<Instance> {
  let app!: Instance;
  await act(async () => {
    app = render(node, {
      stdout,
      interactive: true,
      incrementalRendering: true,
      maxFps: 1_000,
      patchConsole: false,
      exitOnCtrlC: false,
    });
  });
  mountedApps.add(app);
  await app.waitUntilRenderFlush();
  return app;
}

describe('Ink incremental rendering & atomic synchronized output', () => {
  it('updates a single changed line without full-screen eraseLines and in one atomic BSU/ESU write', async () => {
    const capture = createCaptureStdout(40, 5);
    let setTick!: (value: number) => void;

    function Screen() {
      const [tick, setTickState] = useState(0);
      setTick = setTickState;
      return (
        <Box flexDirection="column" height={5}>
          <Text>header line</Text>
          <Text>transcript line 1</Text>
          <Text>transcript line 2</Text>
          <Text>{`spinner frame ${tick}`}</Text>
          <Text>footer line</Text>
        </Box>
      );
    }

    const app = await mountIncremental(<Screen />, capture.stdout);
    capture.reset();

    await act(async () => {
      setTick(1);
    });
    await app.waitUntilRenderFlush();

    expect(capture.writes).toHaveLength(1);
    const frameWrite = capture.writes[0]!;
    expect(frameWrite.startsWith(BSU)).toBe(true);
    expect(frameWrite.endsWith(ESU)).toBe(true);
    expect(frameWrite.split(BSU).length - 1).toBe(1);
    expect(frameWrite.split(ESU).length - 1).toBe(1);
    expect(frameWrite).not.toContain(ERASE_LINE);
    expect(frameWrite).toContain('spinner frame 1');
    expect(frameWrite).not.toContain('header line');
    expect(frameWrite).not.toContain('footer line');
    // eslint-disable-next-line no-control-regex
    expect(frameWrite).not.toMatch(/\u001B\[\d*E/);
    expect(frameWrite).toContain('\u001B[1B\r');
    expect(getFrameController(capture.stdout)?.getLastOutput()).toContain(
      'spinner frame 1',
    );
  });

  it('omits trailing eraseEndLine on full-width lines so the rightmost cell is preserved', async () => {
    const capture = createCaptureStdout(10, 3);
    let setLabel!: (value: string) => void;

    function FullWidthRow() {
      const [label, setLabelState] = useState('A');
      setLabel = setLabelState;
      return (
        <Box flexDirection="column" height={3} width={10}>
          <Box justifyContent="space-between" width={10}>
            <Text>{label}</Text>
            <Text>│</Text>
          </Box>
          <Text>short</Text>
          <Text>bottom</Text>
        </Box>
      );
    }

    const app = await mountIncremental(<FullWidthRow />, capture.stdout);
    capture.reset();

    await act(async () => {
      setLabel('B');
    });
    await app.waitUntilRenderFlush();

    expect(capture.writes).toHaveLength(1);
    const frameWrite = capture.writes[0]!;
    expect(frameWrite).toContain('B        │');
    expect(frameWrite).not.toContain(`│${ERASE_END_LINE}`);
  });

  it('respects QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT=1', async () => {
    vi.stubEnv('QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT', '1');
    const capture = createCaptureStdout(30, 3);
    let setValue!: (v: string) => void;

    function Sample() {
      const [value, setValueState] = useState('one');
      setValue = setValueState;
      return <Text>{value}</Text>;
    }

    const app = await mountIncremental(<Sample />, capture.stdout);
    capture.reset();

    await act(async () => {
      setValue('two');
    });
    await app.waitUntilRenderFlush();

    expect(capture.writes).toHaveLength(1);
    expect(capture.writes[0]).not.toContain(BSU);
    expect(capture.writes[0]).not.toContain(ESU);
  });

  it('coalesces useBoxMetrics layout corrections before writing to stdout', async () => {
    const capture = createCaptureStdout(30, 8);
    let setExpanded!: (v: boolean) => void;

    function LayoutMeasured() {
      const [expanded, setExpandedState] = useState(true);
      setExpanded = setExpandedState;
      const controlsRef = useRef<DOMElement>(null);
      const { height: controlsHeight } = useBoxMetrics(controlsRef);
      const viewportHeight = Math.max(1, 8 - controlsHeight);
      return (
        <Box flexDirection="column" height={8}>
          <Box height={viewportHeight}>
            <Text>{`vp=${viewportHeight}`}</Text>
          </Box>
          <Box flexDirection="column" flexShrink={0} ref={controlsRef}>
            {expanded && <Text>loading</Text>}
            <Text>input</Text>
          </Box>
        </Box>
      );
    }

    const app = await mountIncremental(<LayoutMeasured />, capture.stdout);
    // Let initial measurement settle
    await new Promise((r) => setTimeout(r, 20));
    await app.waitUntilRenderFlush();
    capture.reset();

    await act(async () => {
      setExpanded(false);
    });
    await new Promise((r) => setTimeout(r, 20));
    await app.waitUntilRenderFlush();

    // Only the settled frame (vp=7) should be written, never an intermediate
    // stale-metrics frame with vp=6 while loading is already gone.
    expect(capture.writes).toHaveLength(1);
    expect(capture.writes[0]).toContain('vp=7');
    expect(capture.writes[0]).not.toContain('vp=6');
  });

  it('combines alternate-screen shrink clear and redraw into one atomic sync write', async () => {
    let cols = 30;
    const writes: string[] = [];
    const stdout = Object.create(process.stdout, {
      columns: {
        get: () => cols,
        configurable: true,
      },
      rows: { value: 4, configurable: true },
      isTTY: { value: true },
      write: {
        value(
          chunk: string | Uint8Array,
          encodingOrCallback?: BufferEncoding | (() => void),
          callback?: () => void,
        ) {
          const str = String(chunk);
          if (str.length > 0) writes.push(str);
          const done =
            typeof encodingOrCallback === 'function'
              ? encodingOrCallback
              : callback;
          done?.();
          return true;
        },
      },
    }) as NodeJS.WriteStream;

    let app!: Instance;
    await act(async () => {
      app = render(
        <Box flexDirection="column" height={4}>
          <Text>line-1</Text>
          <Text>line-2</Text>
          <Text>line-3</Text>
          <Text>line-4</Text>
        </Box>,
        {
          stdout,
          interactive: true,
          incrementalRendering: true,
          alternateScreen: true,
          maxFps: 1_000,
          patchConsole: false,
          exitOnCtrlC: false,
        },
      );
    });
    mountedApps.add(app);
    await app.waitUntilRenderFlush();
    writes.length = 0;

    cols = 22;
    await act(async () => {
      stdout.emit('resize');
    });
    await new Promise((r) => setTimeout(r, 20));
    await app.waitUntilRenderFlush();

    expect(writes).toHaveLength(1);
    const frame = writes[0]!;
    expect(frame.startsWith(BSU)).toBe(true);
    expect(frame.endsWith(ESU)).toBe(true);
    expect(frame).toContain('\u001B[2J\u001B[H');
    expect(frame).toContain('line-1');
  });
});
