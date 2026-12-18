/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  assertSkillCanActivate,
  SkillManager,
  type Config,
  type SkillDefinition,
  type SlashCommand,
  getSkillListingConfig,
} from '@qwen-code/core';
import { createNonInteractiveCommandService } from './nonInteractiveCliCommands.js';
import {
  buildSdkCommandSnapshot,
  buildSdkSkillSnapshot,
  buildSystemInitSkillNames,
  buildSkillManagementSnapshot,
  SdkCommandCatalogPublisher,
} from './sdkCommandCatalog.js';

vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAbortError: () => false,
  runLogger: { warn: vi.fn() },
  getSkillListingConfig: vi.fn(async () => ({
    columnsPerToken: 4,
    maxDescChars: 200,
  })),
}));

const stateRuntime = {
  waitForSkillState: async () => {},
  assertSkillStateCurrent: () => {},
  getSkillStateRevision: () => 0,
  getModel: () => 'test-model',
  getModelRequestIdentity: () => 'test-identity',
};

vi.mock('./nonInteractiveCliCommands.js', () => ({
  createBestEffortNonInteractiveCommandService: vi.fn(),
  createNonInteractiveCommandService: vi.fn(),
}));

describe('buildSdkSkillSnapshot', () => {
  it('projects only displayable skills allowed for the main session', () => {
    const config = {
      ...stateRuntime,
      isSkillsSupportEnabled: () => true,
      getSkillManager: () => ({
        isAdminEnabled: () => true,
        getDisplayableSkills: () => [
          {
            name: 'review',
            description: 'Review code',
            argumentHint: '[path]',
            kind: 'skill',
          },
          {
            name: 'plugin-command',
            description: 'Plugin command',
            kind: 'plugin-command',
          },
          {
            name: 'hidden-by-setting',
            description: 'Hidden skill',
            kind: 'skill',
          },
          {
            name: 'hidden-by-allowlist',
            description: 'Skill outside the session allowlist',
            kind: 'skill',
          },
        ],
        getSkillVisibilityOverride: (name: string) =>
          name === 'hidden-by-setting' ? 'off' : undefined,
        isSkillAllowedForMainSession: (name: string) =>
          name !== 'hidden-by-allowlist',
      }),
    } as unknown as Config;

    expect(buildSdkSkillSnapshot(config)).toEqual([
      { name: 'review', description: 'Review code', argumentHint: '[path]' },
    ]);
  });
});

describe('skill catalog views', () => {
  function skill(
    name: string,
    overrides: Partial<SkillDefinition> = {},
  ): SkillDefinition {
    return {
      name,
      description: `${name} description`,
      body: '',
      location: `/skills/${name}/SKILL.md`,
      skillRoot: `/skills/${name}`,
      source: 'project',
      hasUserSpecifiedDescription: true,
      ...overrides,
    };
  }

  function configuredCatalog(shadowedAuthor = false) {
    const manager = new SkillManager();
    const definitions = [
      skill('on', { disableModelInvocation: shadowedAuthor }),
      skill('name-only'),
      skill('manual'),
      skill('off'),
      skill('model-only', { userInvocable: false }),
      skill('author', { disableModelInvocation: true }),
      skill('not-allowlisted'),
      skill('automatic-description', { hasUserSpecifiedDescription: false }),
      skill('builtin', { isBuiltin: true, source: 'built-in' }),
    ];
    manager.addSkills(definitions);
    manager.setSkillVisibilityOverrides({
      on: 'on',
      'name-only': 'name-only',
      manual: 'user-invocable-only',
      off: 'off',
    });
    manager.setSessionSkillAllowlist([
      'on',
      'name-only',
      'manual',
      'off',
      'model-only',
      'author',
      'automatic-description',
      'builtin',
    ]);
    return {
      manager,
      definitions,
      config: {
        ...stateRuntime,
        isSkillsSupportEnabled: () => true,
        getSkillManager: () => manager,
      } as unknown as Config,
    };
  }

  it('keeps the existing reload and system/init skill projections', () => {
    const { config } = configuredCatalog();
    const skills = buildSdkSkillSnapshot(config);
    expect(skills.map((entry) => entry.name)).toEqual([
      'on',
      'name-only',
      'manual',
      'author',
      'automatic-description',
      'builtin',
    ]);
    expect(skills.find((entry) => entry.name === 'name-only')?.description).toBe(
      'name-only description',
    );
    expect(buildSystemInitSkillNames(config)).toEqual([
      'on',
      'name-only',
      'manual',
      'model-only',
      'author',
      'not-allowlisted',
      'automatic-description',
      'builtin',
    ]);
  });

  it('shows the winning skill state separately from the shared author lock', async () => {
    const { config, manager } = configuredCatalog(true);
    const winner = skill('on', {
      source: 'user',
      location: '/user/skills/on/SKILL.md',
    });
    manager.addSkills([winner]);
    const rows = await buildSkillManagementSnapshot(config);
    expect(rows.find((entry) => entry.name === 'off')).toMatchObject({
      state: 'off',
      advertised: false,
    });
    expect(rows.filter((entry) => entry.name === 'on')).toMatchObject([
      {
        source: 'project',
        state: 'user-invocable-only',
        advertised: false,
        lockedBy: 'author',
      },
      { source: 'user', state: 'on', advertised: true, lockedBy: 'author' },
    ]);
    expect(manager.getModelVisibleSkills()).toContain(winner);
    expect(assertSkillCanActivate(config, 'on', { source: 'model' })).toBe(winner);
    expect(rows.find((entry) => entry.name === 'model-only')?.advertised).toBe(
      false,
    );
    expect(
      rows.find((entry) => entry.name === 'name-only')?.tokens,
    ).toBeLessThan(
      rows.find((entry) => entry.name === 'not-allowlisted')!.tokens,
    );
    expect(getSkillListingConfig).toHaveBeenCalledWith(config);
  });

  it('keeps a disabled conditional skill manageable before any path matches', async () => {
    const { config, manager } = configuredCatalog();
    manager.addSkills([skill('conditional', { paths: ['src/**'] })]);

    manager.setSkillOverrideLayers({ local: { conditional: 'off' } });
    await expect(buildSkillManagementSnapshot(config)).resolves.toContainEqual(
      expect.objectContaining({
        name: 'conditional',
        state: 'off',
        advertised: false,
      }),
    );
  });

  it('projects visible commands from the stable revision after a change', async () => {
    let revision = 1;
    const config = {
      ...stateRuntime,
      getSkillStateRevision: () => revision,
    } as Config;
    vi.mocked(createNonInteractiveCommandService)
      .mockImplementationOnce(async () => {
        revision = 2;
        return {
          getCommands: () => [
            { name: 'stale', description: 'Stale', argumentHint: '' },
          ],
        } as never;
      })
      .mockResolvedValueOnce({
        getCommands: () => [
          { name: 'fresh', description: 'Fresh', argumentHint: '' },
          { name: 'secret', hidden: true },
        ],
      } as never);
    await expect(buildSdkCommandSnapshot(config)).resolves.toEqual([
      { name: 'fresh', description: 'Fresh', argumentHint: '' },
    ]);
  });

  it.each(['model', 'identity'])(
    'rebuilds management tokens when the %s changes during lookup',
    async (changed) => {
      const { config } = configuredCatalog();
      let model = 'first-model';
      let identity = 'first-identity';
      config.getModel = () => model;
      config.getModelRequestIdentity = () => identity;
      let first = true;
      const lookup = vi.mocked(getSkillListingConfig);
      lookup.mockClear();
      lookup.mockImplementation(async () => {
        if (first) {
          first = false;
          if (changed === 'model') model = 'second-model';
          else identity = 'second-identity';
          return { columnsPerToken: 4, maxDescChars: 10 };
        }
        return { columnsPerToken: 3, maxDescChars: 200 };
      });
      try {
        const rows = await buildSkillManagementSnapshot(config);
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(rows.find((row) => row.name === 'on')?.tokens).toBe(7);
      } finally {
        lookup.mockResolvedValue({ columnsPerToken: 4, maxDescChars: 200 });
      }
    },
  );

  it('returns a retryable error when management revisions keep changing', async () => {
    let revision = 0;
    const config = {
      ...stateRuntime,
      getSkillStateRevision: () => Math.min(++revision, 10),
    } as Config;
    await expect(buildSkillManagementSnapshot(config)).rejects.toMatchObject({
      code: 'SKILL_CATALOG_BUSY',
    });
  });
});

describe('SdkCommandCatalogPublisher', () => {
  it('drains work accepted while an earlier catalog load was still pending', async () => {
    let finishFirst!: (commands: never[]) => void;
    let finishSecond!: (commands: never[]) => void;
    const load = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSecond = resolve;
          }),
      );
    const publisher = new SdkCommandCatalogPublisher(load, vi.fn());
    publisher.start([]);
    await Promise.resolve();
    const drained = vi.fn();
    const waiting = publisher.drain().then(drained);
    publisher.notify();
    finishFirst([]);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(drained).not.toHaveBeenCalled();
    finishSecond([]);
    await waiting;
    expect(drained).toHaveBeenCalledOnce();
  });
  it('reconciles the initial snapshot and suppresses duplicate refreshes', async () => {
    const publish = vi.fn();
    const changed = [
      { name: 'review', description: 'Review code', argumentHint: '' },
    ];
    const publisher = new SdkCommandCatalogPublisher(
      async () => changed,
      publish,
    );

    publisher.start([
      { name: 'help', description: 'Show help', argumentHint: '' },
    ]);
    publisher.notify();
    publisher.notify();
    await publisher.flush(new AbortController().signal);

    expect(publish).toHaveBeenCalledExactlyOnceWith(changed);
  });

  it('releases the publisher queue when an in-flight flush is cancelled', async () => {
    const load = vi.fn().mockResolvedValue([]);
    const publisher = new SdkCommandCatalogPublisher(load, vi.fn());
    publisher.start([]);
    await publisher.drain();

    load.mockImplementationOnce(() => new Promise(() => {}));
    const controller = new AbortController();
    const result = publisher
      .flush(controller.signal)
      .catch((error: unknown) => error);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(2);
    controller.abort();
    expect(await result).toBe(controller.signal.reason);
    await publisher.flush(new AbortController().signal);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('does not publish a snapshot that finishes loading after disposal', async () => {
    const publish = vi.fn();
    let resolveLoad!: (commands: SlashCommand[]) => void;
    const load = vi.fn(
      () =>
        new Promise<SlashCommand[]>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const publisher = new SdkCommandCatalogPublisher(load, publish);

    publisher.start([
      { name: 'help', description: 'Show help', argumentHint: '' },
    ]);
    await Promise.resolve();
    publisher.dispose();
    resolveLoad([
      { name: 'review', description: 'Review code', argumentHint: '' },
    ]);
    await publisher.drain();

    expect(publish).not.toHaveBeenCalled();
  });
});
