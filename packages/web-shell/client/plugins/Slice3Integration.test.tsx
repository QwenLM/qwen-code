// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeOverviewUnit } from '../components/artifacts/change-overview';
import { GitDiffHunks } from '../components/changes/GitDiffHunks';
import { Markdown } from '../components/messages/Markdown';
import { SessionRowMeta } from '../components/sidebar/SessionRowMeta';
import {
  DropdownMenu,
  DropdownMenuContent,
} from '../components/ui/dropdown-menu';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { ChangesLensSlot } from './ChangesSlots';
import { SettingsSectionSlots } from './SettingsSlots';
import {
  SidebarSessionMenuSlots,
  SidebarSessionRowLeadingSlot,
  SidebarSessionRowTrailingSlot,
} from './SidebarSlots';
import type { WebShellPlugin } from './slot-registry';
import { WebShellSlotProvider } from './WebShellSlotProvider';

describe('Web Shell Slice 3 plugin slots integration', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('wires sidebar.session.row.leading, trailing, and sidebar.session.menu.item with isolation', async () => {
    const onMenuSelect = vi.fn();
    const session = {
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      displayName: 'Audit PR',
      updatedAt: '2027-01-01T00:00:00.000Z',
    } as DaemonSessionSummary;
    const plugin: WebShellPlugin = {
      id: 'sidebar-decor',
      setup(api) {
        api.registerList('sidebar.session.row.leading', {
          id: 'env-dot',
          render: ({ isActive }) => (
            <span data-testid="row-lead">{isActive ? 'ACTIVE' : 'IDLE'}</span>
          ),
        });
        api.registerList('sidebar.session.row.trailing', {
          id: 'sla-pill',
          render: ({ session: s }) => (
            <span data-testid="row-trail">{s.sessionId}</span>
          ),
        });
        api.registerList('sidebar.session.menu.item', {
          id: 'copy-link',
          render: ({ session: s, renderItem }) =>
            renderItem({
              label: `Inspect ${s.sessionId}`,
              onSelect: () => onMenuSelect(s.sessionId),
            }),
        });
      },
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <SidebarSessionRowLeadingSlot
              session={session}
              isActive
              isRunning={false}
              workspaceCwd="/repo"
            />
            <SessionRowMeta
              useActionSheet={false}
              reserveActionsWidth={false}
              actionsWidthPx={26}
              hasPrBadge={false}
              prBadge={null}
              goalMarker={null}
              scheduledTaskMarker={null}
              needsUserInput={false}
              needsContinuation={false}
              continuationLabel="Continue"
              continuationShortLabel="Cont"
              running={false}
              leftShowsRunningStatus={false}
              busyLabel="Working"
              gitIcon={null}
              pluginTrailing={
                <SidebarSessionRowTrailingSlot
                  session={session}
                  isActive
                  isRunning={false}
                  workspaceCwd="/repo"
                />
              }
              actionsContent={null}
            />
            <DropdownMenu open>
              <DropdownMenuContent>
                <SidebarSessionMenuSlots
                  session={session}
                  workspaceCwd="/repo"
                  isActive
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="row-lead"]')?.textContent,
    ).toBe('ACTIVE');
    expect(
      container.querySelector('[data-testid="row-trail"]')?.textContent,
    ).toBe('sess-1');
    const menuItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.includes('Inspect sess-1'));
    expect(menuItem).toBeDefined();
    await act(async () => {
      menuItem?.click();
    });
    expect(onMenuSelect).toHaveBeenCalledWith('sess-1');
  });

  it('renders settings.section cards per category and isolates throwing siblings', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const plugin: WebShellPlugin = {
      id: 'settings-ext',
      setup(api) {
        api.registerList('settings.section', {
          id: 'broken-card',
          order: 1,
          render: () => {
            throw new Error('settings card crash');
          },
        });
        api.registerList('settings.section', {
          id: 'general-card',
          order: 2,
          render: ({ categoryId, scope }) =>
            categoryId === 'General' ? (
              <section data-testid="plugin-settings-card">
                Custom {categoryId}:{scope}
              </section>
            ) : null,
        });
      },
    };

    await act(async () => {
      root.render(
        <WebShellSlotProvider plugins={[plugin]}>
          <SettingsSectionSlots
            categoryId="General"
            scope="workspace"
            workspaceSettingsWritable
            settings={[]}
            setValue={async (_scope, key) => ({
              key,
              scope: 'workspace',
              requiresRestart: false,
            })}
            reload={async () => {}}
          />
        </WebShellSlotProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="plugin-settings-card"]')
        ?.textContent,
    ).toBe('Custom General:workspace');
    errorSpy.mockRestore();
  });

  it('supports changes.lens filtering and changes.diff.line.annotation in GitDiffHunks', async () => {
    const unit: ChangeOverviewUnit = {
      id: 'uncommitted',
      kind: 'uncommitted',
      filesCount: 2,
      additions: 3,
      deletions: 0,
      hiddenCount: 0,
      files: [
        { path: 'src/auth.ts', additions: 2, deletions: 0, isBinary: false },
        { path: 'README.md', additions: 1, deletions: 0, isBinary: false },
      ],
    };
    const plugin: WebShellPlugin = {
      id: 'review-lens',
      setup(api) {
        api.registerList('changes.lens', {
          id: 'ts-only',
          render: ({ files, activeFilterPaths, setFilterPaths }) => (
            <button
              type="button"
              data-testid="lens-ts-only"
              onClick={() =>
                setFilterPaths(
                  activeFilterPaths
                    ? null
                    : new Set(
                        files
                          .filter((f) => f.path.endsWith('.ts'))
                          .map((f) => f.path),
                      ),
                )
              }
            >
              TS only
            </button>
          ),
        });
        api.registerList('changes.diff.line.annotation', {
          id: 'sec-note',
          render: ({ path, newLine, lineType }) =>
            path === 'src/auth.ts' && lineType === 'add' && newLine === 2 ? (
              <div data-testid="diff-line-note">Check token expiry</div>
            ) : null,
        });
      },
    };

    function ChangesHarness() {
      const [filter, setFilter] = useState<ReadonlySet<string> | null>(null);
      const visible = filter
        ? unit.files.filter((f) => filter.has(f.path))
        : unit.files;
      return (
        <>
          <ChangesLensSlot
            unit={unit}
            files={unit.files}
            workspaceCwd="/repo"
            activeFilterPaths={filter}
            setFilterPaths={setFilter}
          />
          <div data-testid="visible-files">
            {visible.map((f) => f.path).join(',')}
          </div>
          <GitDiffHunks
            path="src/auth.ts"
            workspaceCwd="/repo"
            hunks={[
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                lines: [' const a = 1;', '+const token = sign();'],
              },
            ]}
          />
        </>
      );
    }

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <ChangesHarness />
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });
    // Flush async shiki row builder inside GitDiffHunks.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(
      container.querySelector('[data-testid="visible-files"]')?.textContent,
    ).toBe('src/auth.ts,README.md');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="lens-ts-only"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="visible-files"]')?.textContent,
    ).toBe('src/auth.ts');
    expect(
      container.querySelector('[data-testid="diff-line-note"]')?.textContent,
    ).toBe('Check token expiry');
  });

  it('supports markdown.fence replacement, HOC wrapping via renderDefault, and ErrorBoundary fallback', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const plugin: WebShellPlugin = {
      id: 'fence-plugins',
      setup(api) {
        api.registerKeyed('markdown.fence', {
          key: 'typescript',
          render: ({ language, renderDefault }) => (
            <div data-testid="wrapped-ts" data-lang={language}>
              <span>HOC Header</span>
              {renderDefault()}
            </div>
          ),
        });
        api.registerKeyed('markdown.fence', {
          key: 'kpi-card',
          render: ({ code }) => (
            <div data-testid="custom-kpi">KPI:{code.trim()}</div>
          ),
        });
        api.registerKeyed('markdown.fence', {
          key: 'broken-dsl',
          render: () => {
            throw new Error('dsl crash');
          },
        });
      },
    };

    const md = [
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '```kpi-card',
      '99.9%',
      '```',
      '',
      '```broken-dsl',
      'fallback payload',
      '```',
    ].join('\n');

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellSlotProvider plugins={[plugin]}>
            <WebShellCustomizationProvider value={{}}>
              <Markdown content={md} />
            </WebShellCustomizationProvider>
          </WebShellSlotProvider>
        </I18nProvider>,
      );
    });

    // `ts` resolves to `typescript`, verifying resolved-language keyed lookup + HOC wrapping.
    const wrapped = container.querySelector('[data-testid="wrapped-ts"]');
    expect(wrapped?.getAttribute('data-lang')).toBe('ts');
    expect(wrapped?.textContent).toContain('HOC Header');
    expect(wrapped?.textContent).toContain('const answer = 42;');
    expect(
      container.querySelector('[data-testid="custom-kpi"]')?.textContent,
    ).toBe('KPI:99.9%');
    // Throwing fence degrades to default CodeBlock showing raw code.
    expect(container.textContent).toContain('fallback payload');
    errorSpy.mockRestore();
  });
});
