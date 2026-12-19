// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { ToolLine } from './ToolGroup';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function shellTool(callId: string): ACPToolCall {
  return {
    callId,
    toolName: 'run_shell_command',
    status: 'completed',
    args: { command: 'echo preview' },
    rawOutput: 'shell preview output',
  };
}

function renderToolLine(
  tool: ACPToolCall,
  props: Partial<Parameters<typeof ToolLine>[0]>,
  renderMode: 'interactive' | 'readonly',
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={{}}>
          <TranscriptRenderModeProvider value={renderMode}>
            <ToolLine tool={tool} {...props} />
          </TranscriptRenderModeProvider>
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
}

it('renders the full shell card rather than the preview in readonly transcripts', () => {
  renderToolLine(
    shellTool('shell-readonly'),
    { forceExpanded: true },
    'readonly',
  );
  expect(container.textContent).toContain('shell preview output');
  expect(container.querySelector('[data-shell-preview]')).toBeNull();
  expect(container.querySelector('[data-shell-command-card]')).not.toBeNull();
  expect(container.querySelector('button[aria-expanded]')).toBeNull();
});

it('keeps the shell preview unmounted while grouped details are hidden', () => {
  const tool = shellTool('shell-hidden');
  renderToolLine(
    tool,
    { forceExpanded: true, detailsVisible: false },
    'interactive',
  );
  expect(container.querySelector('[data-shell-preview]')).toBeNull();
  renderToolLine(
    tool,
    { forceExpanded: true, detailsVisible: true },
    'interactive',
  );
  expect(container.querySelector('[data-shell-preview]')).not.toBeNull();
});
