// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type {
  DaemonSessionActions,
  DaemonSessionContextPreviewRequest,
  DaemonSessionContextPreviewStatus,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { ContextUsagePanel } from './ContextUsagePanel';
import { ContextUsageMessage } from '../messages/ContextUsageMessage';

afterEach(cleanup);

function makeUsageStatus(
  sessionId = 'sess-1',
): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: '/repo',
    usage: {
      modelName: 'qwen3-coder',
      totalTokens: 20_000,
      contextWindowSize: 200_000,
      contextWindowKnown: true,
      showDetails: true,
      breakdown: {
        systemPrompt: 3_000,
        builtinTools: 4_000,
        mcpTools: 1_500,
        instructionFiles: 500,
        memoryFiles: 800,
        skills: 2_200,
        startupContext: 1_000,
        messages: 7_000,
        freeSpace: 147_000,
        autocompactBuffer: 33_000,
      },
      builtinTools: [{ name: 'read_file', tokens: 2_500 }],
      mcpTools: [{ name: 'docs__search', tokens: 1_500 }],
      instructionFiles: [
        { path: 'QWEN.md', absolutePath: '/repo/QWEN.md', tokens: 500 },
      ],
      memoryFiles: [{ path: 'auto memory', tokens: 800 }],
      skills: [
        { name: 'alpha-skill', tokens: 200, loaded: true, bodyTokens: 1_500 },
        { name: 'beta-skill', tokens: 150, loaded: false },
        { name: 'gamma-skill', tokens: 120, loaded: false },
      ],
    },
  };
}

describe('ContextUsagePanel inspector integration (P0)', () => {
  it('groups skills into Loaded (expanded) and Description only (collapsed when loaded exists) and fetches previews strictly on click', async () => {
    const getContextUsage = vi.fn(async () => makeUsageStatus('sess-1'));
    const getContextPreview = vi.fn(
      async (
        req: DaemonSessionContextPreviewRequest,
      ): Promise<DaemonSessionContextPreviewStatus> => {
        if (req.kind === 'skill') {
          return {
            v: 1,
            sessionId: 'sess-1',
            workspaceCwd: '/repo',
            capturedAt: '2026-12-15T10:00:00.000Z',
            preview: {
              kind: 'skill',
              name: req.name,
              loaded: true,
              level: 'project',
              description: {
                text: 'Alpha description text',
                evidence: 'description_only',
              },
              loadedBody: {
                content: 'Loaded snapshot v1 body',
                truncated: false,
                evidence: 'loaded_snapshot',
                bodyTokens: 1_500,
                differsFromCurrentSource: true,
              },
              currentSource: {
                allowed: true,
                evidence: 'current_source',
                content: 'Edited disk v2 body',
                truncated: false,
                displayPath: '.qwen/skills/alpha-skill/SKILL.md',
                differsFromLoaded: true,
              },
            },
          };
        }
        if (req.kind === 'mcp_tool') {
          return {
            v: 1,
            sessionId: 'sess-1',
            workspaceCwd: '/repo',
            capturedAt: '2026-12-15T10:00:00.000Z',
            preview: {
              kind: 'mcp_tool',
              name: req.name,
              serverName: 'docs',
              serverToolName: 'search',
              evidence: 'declared_schema',
              description: 'Search project documentation',
              parameters: [
                {
                  name: 'query',
                  type: 'string',
                  required: true,
                  description: 'Query text',
                },
              ],
              rawSchema: {
                type: 'object',
                properties: { query: { type: 'string' } },
              },
              declaredToModel: true,
            },
          };
        }
        if (req.kind === 'auto_memory' && req.entry) {
          return {
            v: 1,
            sessionId: 'sess-1',
            workspaceCwd: '/repo',
            capturedAt: '2026-12-15T10:00:00.000Z',
            preview: {
              kind: 'auto_memory',
              recallMode: 'legacy',
              protectedInstructionsOmitted: true,
              catalogEvidence: 'injected_catalog',
              entries: [
                {
                  scope: 'project',
                  entryId: 'feedback/rule.md',
                  title: 'Rule title',
                  description: 'Rule summary',
                  inInjectedCatalog: true,
                  previewable: true,
                },
              ],
              redactedCount: 1,
              selectedEntry: {
                scope: 'project',
                entryId: 'feedback/rule.md',
                title: 'Rule title',
                evidence: 'current_memory_entry',
                inInjectedCatalog: true,
                content: 'Public memory body text.',
                truncated: false,
              },
            },
          };
        }
        return {
          v: 1,
          sessionId: 'sess-1',
          workspaceCwd: '/repo',
          capturedAt: '2026-12-15T10:00:00.000Z',
          preview: {
            kind: 'auto_memory',
            recallMode: 'legacy',
            protectedInstructionsOmitted: true,
            catalogEvidence: 'injected_catalog',
            entries: [
              {
                scope: 'project',
                entryId: 'feedback/rule.md',
                title: 'Rule title',
                description: 'Rule summary',
                inInjectedCatalog: true,
                previewable: true,
              },
            ],
            redactedCount: 1,
          },
        };
      },
    );

    const actions = {
      getContextUsage,
      getContextPreview,
    } as unknown as DaemonSessionActions;

    const { container, rerender } = render(
      <I18nProvider language="en">
        <ContextUsagePanel
          sessionId="sess-1"
          sessionActions={actions}
          canInspectContextPreview
        />
      </I18nProvider>,
    );

    await screen.findByText('Skills');
    // Opening the panel must NOT prefetch any preview payload.
    expect(getContextPreview).not.toHaveBeenCalled();

    // Expand Skills category
    fireEvent.click(screen.getByText('Skills'));

    const loadedGroup = container.querySelector('[data-skill-group="loaded"]');
    const descGroup = container.querySelector(
      '[data-skill-group="description"]',
    );
    expect(loadedGroup).not.toBeNull();
    expect(descGroup).not.toBeNull();
    expect(loadedGroup?.hasAttribute('open')).toBe(true);
    expect(descGroup?.hasAttribute('open')).toBe(false);
    expect(loadedGroup?.textContent).toContain('Loaded (1)');
    expect(descGroup?.textContent).toContain('Description only (2)');

    // Click loaded skill -> fetches preview once and shows loaded snapshot + drift warning
    fireEvent.click(screen.getByRole('button', { name: 'alpha-skill' }));
    await waitFor(() =>
      expect(getContextPreview).toHaveBeenCalledWith(
        { kind: 'skill', name: 'alpha-skill' },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Loaded snapshot')).toBeTruthy();
    expect(within(dialog).getByText('Loaded snapshot v1 body')).toBeTruthy();
    expect(
      within(dialog).getByText(
        'The current file on disk differs from the body loaded into this session.',
      ),
    ).toBeTruthy();

    // Switch to Current source tab -> displays disk file with explicit current_source badge
    fireEvent.click(
      within(dialog).getByRole('tab', { name: 'Current source' }),
    );
    expect(
      dialog.querySelector('[data-context-preview-evidence="current_source"]')
        ?.textContent,
    ).toBe('Current source');
    expect(within(dialog).getByText('Edited disk v2 body')).toBeTruthy();

    // Close dialog, then inspect grouped MCP tool -> sends canonical `docs__search`
    fireEvent.click(within(dialog).getByRole('button', { name: /^close$/i }));
    fireEvent.click(screen.getByText('MCP tools'));
    fireEvent.click(screen.getByText(/docs ·/));
    fireEvent.click(screen.getByRole('button', { name: 'search' }));
    await waitFor(() =>
      expect(getContextPreview).toHaveBeenCalledWith(
        { kind: 'mcp_tool', name: 'docs__search' },
        expect.anything(),
      ),
    );
    const mcpDialog = await screen.findByRole('dialog');
    expect(within(mcpDialog).getByText('Declared schema')).toBeTruthy();
    expect(
      within(mcpDialog).getByText('Search project documentation'),
    ).toBeTruthy();
    expect(within(mcpDialog).getByText('query')).toBeTruthy();

    // Close dialog, then inspect Auto memory -> shows protected-omitted notice & drills down on demand
    fireEvent.click(
      within(mcpDialog).getByRole('button', { name: /^close$/i }),
    );
    fireEvent.click(screen.getByText('Auto memory'));
    fireEvent.click(screen.getByRole('button', { name: 'auto memory' }));
    await waitFor(() =>
      expect(getContextPreview).toHaveBeenCalledWith(
        { kind: 'auto_memory' },
        expect.anything(),
      ),
    );
    const memDialog = await screen.findByRole('dialog');
    expect(
      within(memDialog).getByText(
        'Protected system memory instructions are excluded from this preview.',
      ),
    ).toBeTruthy();
    expect(within(memDialog).getByText('Rule title')).toBeTruthy();

    fireEvent.click(within(memDialog).getByText('Rule title'));
    await waitFor(() =>
      expect(getContextPreview).toHaveBeenCalledWith(
        {
          kind: 'auto_memory',
          scope: 'project',
          entry: 'feedback/rule.md',
        },
        expect.anything(),
      ),
    );
    expect(
      await within(memDialog).findByText('Public memory body text.'),
    ).toBeTruthy();

    // Re-rendering with a fresh sessionActions wrapper (same getContextPreview fn)
    // must NOT close the open dialog or trigger a duplicate preview request.
    const callCountBeforeRerender = getContextPreview.mock.calls.length;
    rerender(
      <I18nProvider language="en">
        <ContextUsagePanel
          sessionId="sess-1"
          canInspectContextPreview
          sessionActions={
            {
              getContextUsage,
              getContextPreview,
            } as unknown as DaemonSessionActions
          }
        />
      </I18nProvider>,
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(getContextPreview).toHaveBeenCalledTimes(callCountBeforeRerender);

    // Switching sessions must close the preview dialog so sessions never share state
    rerender(
      <I18nProvider language="en">
        <ContextUsagePanel
          sessionId="sess-2"
          sessionActions={actions}
          canInspectContextPreview
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('does not infer or render preview buttons in static snapshots or when no inspector reader is supported', () => {
    render(
      <I18nProvider language="en">
        <ContextUsageMessage status={makeUsageStatus('sess-1')} />
      </I18nProvider>,
    );
    // Without onInspectTarget, skill/tool/auto-memory items remain plain text (not buttons).
    expect(screen.queryByRole('button', { name: 'alpha-skill' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'read_file' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'auto memory' })).toBeNull();
  });

  it('auto-collapses long description-only skill lists when no skill is loaded', () => {
    const status = makeUsageStatus('sess-1');
    status.usage.skills = Array.from({ length: 7 }, (_, i) => ({
      name: `skill-${i + 1}`,
      tokens: 100 + i,
      loaded: false,
    }));
    const { container } = render(
      <I18nProvider language="en">
        <ContextUsageMessage status={status} compact />
      </I18nProvider>,
    );
    const descGroup = container.querySelector(
      '[data-skill-group="description"]',
    );
    expect(descGroup).not.toBeNull();
    expect(descGroup?.hasAttribute('open')).toBe(false);
    expect(descGroup?.textContent).toContain('Description only (7)');
  });

  it('does not infer Description-only grouping when skill loaded state is unknown (e.g. Managed)', () => {
    const status = makeUsageStatus('managed-1');
    status.usage.skills = [
      { name: 'unknown-a', tokens: 200 },
      { name: 'unknown-b', tokens: 100 },
    ];
    const { container } = render(
      <I18nProvider language="en">
        <ContextUsageMessage status={status} compact />
      </I18nProvider>,
    );
    expect(container.querySelector('[data-skill-group="loaded"]')).toBeNull();
    expect(
      container.querySelector('[data-skill-group="description"]'),
    ).toBeNull();
    expect(screen.getByText('unknown-a')).toBeTruthy();
    expect(screen.getByText('unknown-b')).toBeTruthy();
  });

  it('does not expose inspect triggers for Managed source hosts without an explicit inspectorReader', async () => {
    const status = makeUsageStatus('managed-1');
    const source = {
      read: vi.fn(async () => status),
    };
    render(
      <I18nProvider language="en">
        <ContextUsagePanel sessionId="managed-1" source={source} />
      </I18nProvider>,
    );
    await screen.findByText('Skills');
    fireEvent.click(screen.getByText('Skills'));
    expect(screen.queryByRole('button', { name: 'alpha-skill' })).toBeNull();
  });

  it('suppresses inspect buttons when the daemon does not advertise session_context_preview', async () => {
    const getContextUsage = vi.fn(async () => makeUsageStatus('sess-old'));
    const getContextPreview = vi.fn();
    const actions = {
      getContextUsage,
      getContextPreview,
    } as unknown as DaemonSessionActions;

    render(
      <I18nProvider language="en">
        <ContextUsagePanel
          sessionId="sess-old"
          sessionActions={actions}
          canInspectContextPreview={false}
        />
      </I18nProvider>,
    );
    await screen.findByText('Skills');
    fireEvent.click(screen.getByText('Skills'));
    expect(screen.queryByRole('button', { name: 'alpha-skill' })).toBeNull();
    expect(getContextPreview).not.toHaveBeenCalled();
  });
});
