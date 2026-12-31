/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { homedir, SkillManager, type Config } from '@qwen-code/core';
import { cleanup, renderWithProviders } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { SkillBrowser, type SkillDisplayInfo } from './SkillBrowser.js';
import { SkillDetailView } from './SkillDetailView.js';
import * as skillSettings from '../../utils/skillSettings.js';

const skillStateRuntime = {
  waitForSkillState: async () => {},
  assertSkillStateCurrent: () => {},
  getStartupRuntime: () => ({ onChange: () => () => {} }),
};
const skillStates = {
  getSkillManagementLocks: () => new Map(),
  getSkillState: () => ({ state: 'on' }),
};

const FAKE_KEY = {
  name: '',
  shift: false,
  alt: false,
  ctrl: false,
  cmd: false,
  insertable: false,
  sequence: '',
};

describe('SkillBrowser', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the refresh error when the Skill list cannot load', async () => {
    const config = {
      ...skillStateRuntime,
      waitForSkillState: vi
        .fn()
        .mockRejectedValue(new Error('Skill snapshot refresh failed')),
      getSkillManager: () => new SkillManager(),
    } as unknown as Config;
    const { lastFrame, waitUntilReady, unmount } = await renderWithProviders(
      <SkillBrowser
        config={config}
        settings={createMockSettings()}
        onOpenConfig={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    await waitUntilReady();
    expect(lastFrame()).toContain('Skill snapshot refresh failed');
    expect(lastFrame()).not.toContain('No skills available.');
    unmount();
  });

  it('infers a loaded ~/.agents/skills entry as a user source', async () => {
    const skill = {
      name: 'legacy-agent-skill',
      description: 'legacy skill',
      location: path.join(
        homedir(),
        '.agents',
        'skills',
        'legacy-agent-skill',
        'SKILL.md',
      ),
      body: '',
    };
    const manager = {
      ...skillStates,
      getAllDiscoveredSkills: vi.fn().mockReturnValue([skill]),
      getAllSkills: vi.fn().mockReturnValue([skill]),
      isConditionallyVisible: vi.fn().mockReturnValue(true),
      getLoadErrors: vi.fn().mockReturnValue([]),
    };
    const config = {
      ...skillStateRuntime,
      getSkillManager: vi.fn().mockReturnValue(manager),
      getManagedSkillResource: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;

    const { lastFrame, unmount } = await renderWithProviders(
      <SkillBrowser
        config={config}
        settings={createMockSettings()}
        onOpenConfig={vi.fn()}
        onExit={vi.fn()}
      />,
    );

    const frame = lastFrame();
    expect(frame).toContain('Project (0)');
    expect(frame).toContain('User (1)');
    unmount();
  });

  it('shows a lower-priority discovered skill as shadowed by the active source', async () => {
    const projectSkill = {
      name: 'shared-skill',
      description: 'project version',
      location: '/repo/.qwen/skills/shared-skill/SKILL.md',
      body: '',
      source: 'project',
    };
    const userSkill = {
      ...projectSkill,
      description: 'user version',
      location: '/home/user/.qwen/skills/shared-skill/SKILL.md',
      source: 'user',
    };
    const manager = {
      ...skillStates,
      getAllDiscoveredSkills: vi
        .fn()
        .mockReturnValue([projectSkill, userSkill]),
      getAllSkills: vi.fn().mockReturnValue([userSkill]),
      isConditionallyVisible: vi.fn().mockReturnValue(true),
      getLoadErrors: vi.fn().mockReturnValue([]),
    };
    const config = {
      ...skillStateRuntime,
      getSkillManager: vi.fn().mockReturnValue(manager),
      getManagedSkillResource: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;

    const { lastFrame, unmount } = await renderWithProviders(
      <SkillBrowser
        config={config}
        settings={createMockSettings()}
        onOpenConfig={vi.fn()}
        onExit={vi.fn()}
      />,
    );

    const frame = lastFrame();
    expect(frame).toContain('Project (1)');
    expect(frame).toContain('User (1)');
    expect(frame).toContain('shared-skill');
    expect(frame).toContain('shadowed by User');
    unmount();
  });

  it('does not reload the skill list when toggling fails to persist', async () => {
    const skill = {
      name: 'project-skill',
      description: 'project skill',
      location: '/repo/.qwen/skills/project-skill/SKILL.md',
      body: '',
      source: 'project',
    };
    const manager = {
      ...skillStates,
      getAllDiscoveredSkills: vi.fn().mockReturnValue([skill]),
      getAllSkills: vi.fn().mockReturnValue([skill]),
      isConditionallyVisible: vi.fn().mockReturnValue(true),
      getLoadErrors: vi.fn().mockReturnValue([]),
    };
    const reloadSkills = vi.fn().mockResolvedValue(undefined);
    const config = {
      ...skillStateRuntime,
      getSkillManager: vi.fn().mockReturnValue(manager),
      getManagedSkillResource: vi.fn().mockReturnValue(undefined),
      reloadSkills,
    } as unknown as Config;
    const settings = createMockSettings();
    const edit = vi
      .spyOn(skillSettings, 'disableSkill')
      .mockReturnValue({
        status: 'error',
        action: 'disable',
        skillName: skill.name,
        modifiedScopes: [],
        alreadyInStateScopes: [],
        error: 'Write failed',
      });

    const { capturedRegistry, waitUntilReady, unmount } =
      await renderWithProviders(
        <SkillBrowser
          config={config}
          settings={settings}
          onOpenConfig={vi.fn()}
          onExit={vi.fn()}
        />,
        { settings },
      );
    await waitUntilReady();
    await act(async () => {
      capturedRegistry?.invokeAction(
        'Dialog',
        'dialog:navigate:down',
        FAKE_KEY,
      );
    });
    await waitUntilReady();
    await act(async () => {
      capturedRegistry?.invokeAction(
        'Dialog',
        'dialog:navigate:down',
        FAKE_KEY,
      );
    });
    await waitUntilReady();
    await act(async () => {
      capturedRegistry?.invokeFallback('Dialog', {
        ...FAKE_KEY,
        name: 'c',
        sequence: 'c',
        insertable: true,
      });
    });
    await waitUntilReady();

    expect(edit).toHaveBeenCalled();
    expect(reloadSkills).not.toHaveBeenCalled();
    unmount();
  });

  it('shows a disabled conditional skill in the browser before any path matches', async () => {
    const manager = new SkillManager();
    manager.addSkills([
      {
        name: 'conditional-review',
        description: 'Review source files',
        source: 'project',
        location: '/repo/.qwen/skills/conditional-review/SKILL.md',
        skillRoot: '/repo/.qwen/skills/conditional-review',
        paths: ['src/**'],
        body: '',
      },
    ]);
    manager.setSkillOverrideLayers({ local: { 'conditional-review': 'off' } });
    const config = {
      ...skillStateRuntime,
      getSkillManager: () => manager,
      getManagedSkillResource: () => undefined,
    } as unknown as Config;
    const { lastFrame, waitUntilReady, unmount } = await renderWithProviders(
      <SkillBrowser
        config={config}
        settings={createMockSettings()}
        onOpenConfig={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    await waitUntilReady();

    expect(lastFrame()).toContain('conditional-review');
    expect(lastFrame()).toContain('off');
    unmount();
  });

  it.each([false, true])(
    'uses enterprise persistence and displays a rejected detail toggle (locked=%s)',
    async (locked) => {
      const skill = {
        name: 'review',
        description: 'Enterprise review',
        location: '/cache/SKILL.md',
        source: 'managed' as const,
        enabled: true,
      };
      const setManagedSkillEnabled = locked
        ? vi.fn().mockRejectedValue(new Error('Required by organization'))
        : vi.fn().mockResolvedValue(undefined);
      const reloadSkills = vi.fn();
      const config = {
        setManagedSkillEnabled,
        reloadSkills,
      } as unknown as Config;
      const settings = createMockSettings();
      settings.setValue = vi.fn();
      const { capturedRegistry, lastFrame, waitUntilReady, unmount } =
        await renderWithProviders(
          <SkillDetailView
            skill={skill}
            config={config}
            settings={settings}
            onClose={vi.fn()}
          />,
          { settings },
        );
      await waitUntilReady();
      await act(async () => {
        capturedRegistry?.invokeAction(
          'Dialog',
          'dialog:navigate:right',
          FAKE_KEY,
        );
      });
      await waitUntilReady();
      expect(setManagedSkillEnabled).toHaveBeenCalledExactlyOnceWith(
        'review',
        false,
      );
      expect(reloadSkills).not.toHaveBeenCalled();
      expect(settings.setValue).not.toHaveBeenCalled();
      expect(lastFrame()).toContain('enterprise skill, cannot edit');
      expect(lastFrame()).toContain('enterprise skill, cannot delete');
      if (locked) {
        expect(lastFrame()).toContain('Required by organization');
      } else {
        expect(
          lastFrame()
            ?.split('\n')
            .find((line) => line.includes('Enabled')),
        ).toContain('No');
      }
      unmount();
    },
  );

  it('keeps the skill detail state when toggling fails to persist', async () => {
    const skill = {
      name: 'project-skill',
      description: 'project skill',
      location: '/repo/.qwen/skills/project-skill/SKILL.md',
      source: 'project' as const,
      enabled: true,
    };
    const reloadSkills = vi.fn().mockResolvedValue(undefined);
    const config = {
      ...skillStateRuntime,
      reloadSkills,
      getSkillManager: () => ({ getAllDiscoveredSkills: () => [skill] }),
    } as unknown as Config;
    const settings = createMockSettings();
    const edit = vi
      .spyOn(skillSettings, 'editSkillOverride')
      .mockImplementation(() => {
        throw new Error('Write failed');
      });
    const { capturedRegistry, lastFrame, waitUntilReady, unmount } =
      await renderWithProviders(
        <SkillDetailView
          skill={skill}
          config={config}
          settings={settings}
          onClose={vi.fn()}
        />,
        { settings },
      );
    await act(async () => {
      capturedRegistry?.invokeAction(
        'Dialog',
        'dialog:navigate:right',
        FAKE_KEY,
      );
    });
    await waitUntilReady();

    const enabledLine = lastFrame()
      ?.split('\n')
      .find((line) => line.includes('State'));
    expect(edit).toHaveBeenCalled();
    expect(enabledLine).toContain('on');
    expect(enabledLine).not.toContain('name-only');
    expect(reloadSkills).not.toHaveBeenCalled();
    unmount();
  });

  it.each([undefined, 'author'] as const)('cycles states %s', async (lock) => {
    const start = lock ? 'user-invocable-only' : 'on';
    const states = lock
      ? ['off', start]
      : ['name-only', 'user-invocable-only', 'off'];
    const skill: SkillDisplayInfo = {
      name: 'review',
      description: 'Review',
      location: '/repo/SKILL.md',
      source: 'project',
      enabled: true,
      state: start,
      lockedBy: lock,
    };
    let currentState: string = start;
    const edit = vi
      .spyOn(skillSettings, 'editSkillOverride')
      .mockImplementation((_settings, written) => {
        currentState = written.state;
        return { ok: true, written, changed: true };
      });
    const reloadSkills = vi.fn(async () => {});
    const config = {
      ...skillStateRuntime,
      reloadSkills,
      getSkillManager: () => ({
        getAllDiscoveredSkills: () => [skill],
        getSkillState: () => ({ state: currentState }),
      }),
    } as unknown as Config;
    const settings = createMockSettings();
    const { capturedRegistry, lastFrame, waitUntilReady, unmount } =
      await renderWithProviders(
        <SkillDetailView
          skill={skill}
          config={config}
          settings={settings}
          onClose={vi.fn()}
        />,
        { settings },
      );
    for (const state of states) {
      const direction = state === start ? 'left' : 'right';
      await act(async () => {
        capturedRegistry?.invokeAction(
          'Dialog',
          `dialog:navigate:${direction}`,
          FAKE_KEY,
        );
      });
      await waitUntilReady();
      expect(edit).toHaveBeenLastCalledWith(
        settings,
        { name: 'review', state },
        { identities: [skill] },
      );
      expect(lastFrame()).toContain(state);
    }
    expect(reloadSkills).toHaveBeenCalledTimes(states.length);
    unmount();
  });

  it('distinguishes a local legacy disable from a removable local override', async () => {
    const skill = {
      name: 'review',
      description: 'Review',
      location: '/repo/SKILL.md',
      source: 'project' as const,
      state: 'off' as const,
      stateSource: 'local' as const,
      enabled: false,
    };
    const settings = createMockSettings();
    settings.local.originalSettings.skills = { disabled: ['$LEGACY_SKILL'] };
    const configuredBy = 'local' as const;
    const edit = vi
      .spyOn(skillSettings, 'editSkillOverride')
      .mockImplementation((_settings, written) => {
        settings.local.originalSettings.skillOverrides = { review: written.state };
        return { ok: true, written, changed: false };
      });
    const restore = vi
      .spyOn(skillSettings, 'restoreSkillInheritance')
      .mockImplementation(() => {
        delete settings.local.originalSettings.skillOverrides;
        return { state: 'off', configuredBy };
      });
    const reloadSkills = vi.fn(async () => {});
    const config = {
      ...skillStateRuntime,
      reloadSkills,
      getSkillManager: () => ({
        getAllDiscoveredSkills: () => [skill],
        getSkillState: () => ({ state: 'off', configuredBy }),
      }),
    } as unknown as Config;
    const { capturedRegistry, lastFrame, waitUntilReady, unmount } =
      await renderWithProviders(
        <SkillDetailView
          skill={skill}
          config={config}
          settings={settings}
          onClose={vi.fn()}
        />,
        { settings },
      );
    const invoke = async (action: string) => {
      await act(async () => {
        capturedRegistry?.invokeAction('Dialog', action, FAKE_KEY);
      });
      await waitUntilReady();
    };
    await waitUntilReady();
    expect(lastFrame()).toContain('from local');
    expect(lastFrame()).toContain('(already inherited)');

    await invoke('dialog:confirm');
    expect(edit).toHaveBeenCalledExactlyOnceWith(
      settings,
      { name: 'review', state: 'off' },
      { identities: [skill] },
    );
    expect(lastFrame()).toContain('off');
    expect(lastFrame()).toContain('· local');
    expect(restore).not.toHaveBeenCalled();

    await invoke('dialog:navigate:down');
    await invoke('dialog:confirm');
    expect(restore).toHaveBeenCalledExactlyOnceWith(settings, 'review', [
      skill,
    ]);
    expect(lastFrame()).toContain('from local');
    expect(lastFrame()).toContain('(already inherited)');
    expect(reloadSkills).toHaveBeenCalledTimes(2);
    unmount();
  });
});
