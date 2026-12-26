/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import type { DOMElement } from 'ink';
import stringWidth from 'string-width';
import {
  BaseTextInput,
  defaultRenderLine,
  getAbsolutePosition,
  getPhysicalCursorPosition,
} from './BaseTextInput.js';
import { useKeypress } from '../hooks/useKeypress.js';
import type { Key } from '../hooks/useKeypress.js';
import type { TextBuffer } from './shared/text-buffer.js';
import { renderSoftwareCursor } from '../utils/software-cursor.js';
import { VirtualViewportContext } from '../contexts/VirtualViewportContext.js';
import { TextInputMouseController } from './shared/TextInputMouseController.js';

const mockSetCursorPosition = vi.hoisted(() => vi.fn());
const mockUseBoxMetrics = vi.hoisted(() =>
  vi.fn(() => ({
    width: 0,
    height: 0,
    top: 0,
    left: 0,
    hasMeasured: true,
  })),
);

vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useBoxMetrics: mockUseBoxMetrics,
    useCursor: () => ({
      setCursorPosition: mockSetCursorPosition,
    }),
  };
});

vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));
vi.mock('./shared/TextInputMouseController.js', () => ({
  TextInputMouseController: vi.fn(() => null),
}));

const mockedUseKeypress = vi.mocked(useKeypress);

function makeKey(overrides: Partial<Key>): Key {
  return {
    name: '',
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: '',
    ...overrides,
  };
}

function createBuffer() {
  return {
    text: '',
    viewportVisualLines: [''],
    visualCursor: [0, 0],
    visualScrollRow: 0,
    setText: vi.fn(),
    newline: vi.fn(),
    move: vi.fn(),
    killLineRight: vi.fn(),
    killLineLeft: vi.fn(),
    deleteWordLeft: vi.fn(),
    openInExternalEditor: vi.fn(),
    backspace: vi.fn(),
    handleInput: vi.fn(),
  } as unknown as TextBuffer;
}

function createElement(
  top: number,
  left: number,
  parentNode?: DOMElement,
): DOMElement {
  return {
    yogaNode: {
      getComputedLayout: () => ({ top, left }),
    },
    parentNode,
  } as unknown as DOMElement;
}

function captureKeypressHandler(): (key: Key) => void {
  const calls = mockedUseKeypress.mock.calls;
  if (calls.length === 0) {
    throw new Error('useKeypress was not called');
  }
  return calls[calls.length - 1]![0] as (key: Key) => void;
}

describe('BaseTextInput', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseBoxMetrics.mockReturnValue({
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      hasMeasured: true,
    });
  });

  it('does not type the render-mode shortcut into the buffer', () => {
    const buffer = createBuffer();

    render(<BaseTextInput buffer={buffer} onSubmit={vi.fn()} />);

    const handler = captureKeypressHandler();
    handler(makeKey({ name: 'm', meta: true, sequence: 'µ' }));

    expect(buffer.handleInput).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'enables the shared input mouse layer by default only in VP mode (VP=%s)',
    (isVp) => {
      render(
        <VirtualViewportContext.Provider value={isVp}>
          <BaseTextInput buffer={createBuffer()} onSubmit={vi.fn()} />
        </VirtualViewportContext.Provider>,
      );
      expect(vi.mocked(TextInputMouseController).mock.calls.length > 0).toBe(
        isVp,
      );
    },
  );

  it('preserves an explicit mouse-disabled override in VP mode', () => {
    render(
      <VirtualViewportContext.Provider value={true}>
        <BaseTextInput
          buffer={createBuffer()}
          onSubmit={vi.fn()}
          mouseEnabled={false}
        />
      </VirtualViewportContext.Provider>,
    );
    expect(TextInputMouseController).not.toHaveBeenCalled();
  });

  it.each([
    { modifier: 'Shift', key: { shift: true } },
    { modifier: 'Ctrl', key: { ctrl: true } },
    { modifier: 'Meta', key: { meta: true } },
  ])(
    'uses the logical newline for an unconsumed $modifier+Return',
    ({ key }) => {
      const buffer = createBuffer();
      const onSubmit = vi.fn();
      const onKeypress = vi.fn(() => false);
      render(
        <BaseTextInput
          buffer={buffer}
          onSubmit={onSubmit}
          onKeypress={onKeypress}
        />,
      );
      const event = makeKey({ name: 'return', sequence: '\r', ...key });
      captureKeypressHandler()(event);
      expect(onKeypress).toHaveBeenCalledWith(event);
      expect(buffer.newline).toHaveBeenCalledTimes(1);
      expect(buffer.handleInput).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it('still passes pasted µ text through to the buffer', () => {
    const buffer = createBuffer();

    render(<BaseTextInput buffer={buffer} onSubmit={vi.fn()} />);

    const handler = captureKeypressHandler();
    const pastedKey = makeKey({ sequence: 'µ', paste: true });
    handler(pastedKey);

    expect(buffer.handleInput).toHaveBeenCalledWith(pastedKey);
  });

  it('passes typed µ text through to the buffer', () => {
    const buffer = createBuffer();

    render(<BaseTextInput buffer={buffer} onSubmit={vi.fn()} />);

    const handler = captureKeypressHandler();
    const typedKey = makeKey({ name: 'µ', sequence: 'µ' });
    handler(typedKey);

    expect(buffer.handleInput).toHaveBeenCalledWith(typedKey);
  });

  it('hides the physical cursor when showCursor is false', () => {
    const buffer = createBuffer();

    render(
      <BaseTextInput buffer={buffer} onSubmit={vi.fn()} showCursor={false} />,
    );

    expect(mockSetCursorPosition).toHaveBeenCalledWith(undefined);
  });

  it('leaves cursor cleanup to the useCursor hook', () => {
    const buffer = createBuffer();
    const { unmount } = render(
      <BaseTextInput buffer={buffer} onSubmit={vi.fn()} />,
    );

    mockSetCursorPosition.mockClear();
    unmount();

    expect(mockSetCursorPosition).not.toHaveBeenCalled();
  });

  it('positions the physical cursor from absolute Ink DOM position', () => {
    const root = createElement(2, 3);
    const parent = createElement(5, 7, root);
    const child = createElement(11, 13, parent);

    expect(
      getPhysicalCursorPosition(child, {
        hasMeasured: true,
        showCursor: true,
        cursorVisualRow: 2,
        cursorVisualCol: 3,
        scrollVisualRow: 1,
        linesToRender: ['', 'ab😀cd'],
        prefixWidth: 2,
      }),
    ).toEqual({ x: 29, y: 20 });
  });

  it.each([
    { columns: 11, label: 'session', expectedLabel: 's…' },
    { columns: 12, label: '会话标题', expectedLabel: '会…' },
    { columns: 20, label: 'session', expectedLabel: 'session' },
    { columns: 4, label: 'session', expectedLabel: '' },
  ])(
    'keeps the top border within $columns columns for "$label"',
    ({ columns, label, expectedLabel }) => {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        process.stdout,
        'columns',
      );
      Object.defineProperty(process.stdout, 'columns', {
        configurable: true,
        value: columns,
      });

      try {
        const { lastFrame } = render(
          <BaseTextInput
            buffer={createBuffer()}
            onSubmit={vi.fn()}
            topRightLabel={label}
          />,
        );
        const topBorderLine = lastFrame()?.split('\n')[0] ?? '';

        expect(stringWidth(topBorderLine)).toBeLessThanOrEqual(columns);
        const borderWidth = columns >= 8 ? columns - 4 : columns;
        expect(stringWidth(topBorderLine.trimStart())).toBe(borderWidth);
        if (expectedLabel) {
          expect(topBorderLine).toContain(` ${expectedLabel} `);
        } else {
          expect(topBorderLine.trimStart()).toBe('─'.repeat(borderWidth));
        }
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(process.stdout, 'columns', originalDescriptor);
        } else {
          Reflect.deleteProperty(process.stdout, 'columns');
        }
      }
    },
  );

  it.each([
    { columns: 11, label: 'permissions', expectedLabel: 'p…' },
    { columns: 12, label: '询问权限', expectedLabel: '询…' },
    { columns: 30, label: 'YOLO mode', expectedLabel: 'YOLO mode' },
    { columns: 4, label: 'permissions', expectedLabel: '' },
  ])(
    'keeps both border labels within $columns columns without adding height',
    ({ columns, label, expectedLabel }) => {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        process.stdout,
        'columns',
      );
      Object.defineProperty(process.stdout, 'columns', {
        configurable: true,
        value: columns,
      });
      try {
        const buffer = createBuffer();
        const { lastFrame, rerender } = render(
          <BaseTextInput
            buffer={buffer}
            onSubmit={vi.fn()}
            topRightLabel="session"
          />,
        );
        const before = (lastFrame() ?? '').split('\n');
        rerender(
          <BaseTextInput
            buffer={buffer}
            onSubmit={vi.fn()}
            topRightLabel="session"
            bottomRightLabel={label}
            bottomRightLabelColor="red"
          />,
        );
        const after = (lastFrame() ?? '').split('\n');
        expect(after).toHaveLength(before.length);
        expect(after[0]).toBe(before[0]);
        const bottom = after.at(-1) ?? '';
        expect(stringWidth(bottom.trimStart())).toBe(
          columns >= 8 ? columns - 4 : columns,
        );
        expect(after.every((line) => stringWidth(line) <= columns)).toBe(true);
        if (expectedLabel) expect(bottom).toContain(` ${expectedLabel} ──`);
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(process.stdout, 'columns', originalDescriptor);
        } else {
          Reflect.deleteProperty(process.stdout, 'columns');
        }
      }
    },
  );
});

describe('getAbsolutePosition', () => {
  it('returns undefined for a missing node', () => {
    expect(getAbsolutePosition(null)).toBeUndefined();
  });

  it('sums computed layout offsets across parent nodes', () => {
    const root = createElement(2, 3);
    const parent = createElement(5, 7, root);
    const child = createElement(11, 13, parent);

    expect(getAbsolutePosition(child)).toEqual({ top: 18, left: 23 });
  });

  it('skips nodes without yogaNode in the parent chain', () => {
    const root = createElement(2, 3);
    const middle = { parentNode: root } as unknown as DOMElement;
    const child = createElement(11, 13, middle);

    expect(getAbsolutePosition(child)).toEqual({ top: 13, left: 16 });
  });

  it('skips nodes whose getComputedLayout returns undefined', () => {
    const root = createElement(2, 3);
    const middle = {
      yogaNode: {
        getComputedLayout: () => undefined,
      },
      parentNode: root,
    } as unknown as DOMElement;
    const child = createElement(11, 13, middle);

    expect(getAbsolutePosition(child)).toEqual({ top: 13, left: 16 });
  });
});

describe('BaseTextInput vim external editor hand-off', () => {
  it('passes the active vim mode to openInExternalEditor', () => {
    const buffer = createBuffer();
    render(
      <BaseTextInput buffer={buffer} onSubmit={vi.fn()} vimMode="NORMAL" />,
    );

    captureKeypressHandler()(
      makeKey({ name: 'x', ctrl: true, sequence: '\x18' }),
    );

    expect(buffer.openInExternalEditor).toHaveBeenCalledWith({
      vimMode: 'NORMAL',
    });
  });
});

describe('defaultRenderLine', () => {
  it('renders the software cursor on the current character', () => {
    const { lastFrame } = render(
      <>
        {defaultRenderLine({
          lineText: 'hello',
          isOnCursorLine: true,
          cursorCol: 2,
          showCursor: true,
          visualLineIndex: 0,
          absoluteVisualIndex: 0,
          buffer: createBuffer(),
          scrollVisualRow: 0,
        })}
      </>,
    );

    expect(lastFrame()).toContain(`he${renderSoftwareCursor('l')}lo`);
  });

  it('renders the software cursor as a trailing space', () => {
    const { lastFrame } = render(
      <>
        {defaultRenderLine({
          lineText: 'hello',
          isOnCursorLine: true,
          cursorCol: 5,
          showCursor: true,
          visualLineIndex: 0,
          absoluteVisualIndex: 0,
          buffer: createBuffer(),
          scrollVisualRow: 0,
        })}
      </>,
    );

    expect(lastFrame()).toContain(`hello${renderSoftwareCursor(' ')}`);
  });
});
