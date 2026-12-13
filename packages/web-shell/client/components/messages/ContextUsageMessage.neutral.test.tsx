// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { ContextUsageMessage } from './ContextUsageMessage';
import type { ContextUsageReading } from '../artifacts/contextUsageView';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function daemonStatus(): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId: 'session-1',
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'test-model',
      totalTokens: 60,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 20,
        builtinTools: 10,
        mcpTools: 0,
        memoryFiles: 5,
        skills: 5,
        messages: 20,
        freeSpace: 30,
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
    },
  };
}

function neutralReading(
  patch: Partial<ContextUsageReading['usage']> = {},
): ContextUsageReading {
  const { usage } = daemonStatus();
  return {
    usage: {
      ...usage,
      breakdown: { ...usage.breakdown },
      ...patch,
    },
  };
}

function render(status: ContextUsageReading): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ContextUsageMessage status={status} />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

describe('ContextUsageMessage neutral reading', () => {
  it('renders a daemon status unchanged (meter, ratios, free/buffer rows)', () => {
    const container = render(daemonStatus());
    expect(
      container.querySelector('[data-web-shell-context-meter]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('60.0%');
    expect(container.textContent).toContain('Remaining');
    expect(container.textContent).toContain('Free');
    expect(container.textContent).toContain('Autocompact buffer');
    expect(container.textContent).toContain('(20.0%)');
  });

  it('omits free/buffer rows when the breakdown does not carry them', () => {
    const reading = neutralReading();
    delete reading.usage.breakdown.freeSpace;
    delete reading.usage.breakdown.autocompactBuffer;
    const container = render(reading);
    expect(container.textContent).not.toContain('Autocompact buffer');
    expect(container.textContent).not.toContain('Free');
    expect(
      container.querySelector('[data-web-shell-context-meter]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('60.0%');
    // The optional autocompactBuffer must degrade to a 0% buffer segment, not
    // NaN widths that collapse the free/buffer segments (Managed shape).
    const widths = [
      ...container.querySelector('[data-web-shell-context-meter]')!.children,
    ].map((node) => (node as HTMLElement).style.width);
    expect(widths).toEqual(['60%', '40%', '0%']);
  });

  it('suppresses percentage, meter, remaining, and ratios for an unknown window', () => {
    const container = render(
      neutralReading({ contextWindowSize: 0, contextWindowKnown: false }),
    );
    expect(container.textContent).toContain('60');
    expect(container.textContent).not.toContain('%');
    expect(container.textContent).not.toContain('Remaining');
    expect(container.textContent).not.toContain('/ 0');
    expect(
      container.querySelector('[data-web-shell-context-meter]'),
    ).toBeNull();
    // Categories keep their token counts.
    expect(container.textContent).toContain('System prompt');
    expect(container.textContent).toContain('20');
  });

  it('omits the window row in the estimate branch when the window is unknown', () => {
    const container = render(
      neutralReading({
        totalTokens: 0,
        contextWindowSize: 0,
        contextWindowKnown: false,
      }),
    );
    expect(container.textContent).not.toContain('Context window');
    expect(container.textContent).toContain(
      'Estimated usage, including the conversation',
    );
  });

  it('keeps the window row in the estimate branch for a known window', () => {
    const container = render(neutralReading({ totalTokens: 0 }));
    expect(container.textContent).toContain('Context window');
  });
});
