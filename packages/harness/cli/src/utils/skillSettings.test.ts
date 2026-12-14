/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'comment-json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_SKILL_OVERRIDES_ENV, resolveSkillState } from '@qwen-code/core';
import {
  SettingsService,
  SettingScope,
  type SettingsValues,
} from '@qwen-code/resource';
import {
  editSkillOverride,
  enableSkill,
  disableSkill,
  getSkillOverrideLayers,
  parseSkillOverrideEdit,
  restoreSkillInheritance,
} from './skillSettings.js';
import { renderSkillActionFeedback } from './skillUtils.js';

const cleanups: Array<() => Promise<void>> = [];
function fixture(
  seed: {
    user?: object;
    project?: object;
    local?: object;
    flag?: SettingsValues;
    policy?: object;
    environment?: NodeJS.ProcessEnv;
    sources?: Array<'user' | 'project' | 'local'>;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'skill-overrides-'));
  const user = join(root, 'user');
  const project = join(root, 'project');
  mkdirSync(user);
  mkdirSync(join(project, '.qwen'), { recursive: true });
  const userFile = join(user, 'settings.json');
  const projectFile = join(project, '.qwen', 'settings.json');
  const localFile = join(project, '.qwen', 'settings.local.json');
  for (const [file, value] of [
    [userFile, seed.user ?? {}],
    [projectFile, seed.project ?? {}],
    [localFile, seed.local ?? {}],
  ] as const)
    writeFileSync(file, JSON.stringify(value));
  const service = new SettingsService(undefined, {
    resolveTrust: () => true,
    environment: seed.environment,
  });
  const policyFile = join(user, 'managed-settings.json');
  if (seed.policy) writeFileSync(policyFile, JSON.stringify(seed.policy));
  service.initialize({ userConfigDir: user, policySettingsPath: policyFile });
  const settings = service.resolve({
    projectPath: project,
    flagSettings: seed.flag,
    sources: seed.sources,
  });
  cleanups.push(async () => {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return { settings, service, userFile, projectFile, localFile, policyFile };
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

describe('four-state skill writer', () => {
  it('keeps plugin edits locked when environment-enabled overrides are effective', () => {
    vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, 'true');
    const plugin = { name: 'example:review', source: 'plugin' };
    const f = fixture({
      local: { skillOverrides: { [plugin.name]: 'user-invocable-only' } },
    });
    expect(
      resolveSkillState(plugin, getSkillOverrideLayers(f.settings)),
    ).toMatchObject({ state: 'user-invocable-only', lockedBy: 'plugin' });
    expect(() =>
      editSkillOverride(
        f.settings,
        { name: plugin.name, state: 'on' },
        { identities: [plugin] },
      ),
    ).toThrow('locked by plugin');
    expect(() =>
      restoreSkillInheritance(f.settings, plugin.name, [plugin]),
    ).toThrow('locked by plugin');
    expect(read(f.localFile).skillOverrides).toEqual({
      [plugin.name]: 'user-invocable-only',
    });
  });

  it('writes local on over inherited off without changing user settings', () => {
    const f = fixture({ user: { skillOverrides: { review: 'off' } } });
    expect(
      editSkillOverride(f.settings, { name: 'review', state: 'on' }),
    ).toEqual({
      ok: true,
      written: { name: 'review', state: 'on' },
      changed: true,
    });
    expect(read(f.localFile).skillOverrides).toEqual({ review: 'on' });
    expect(read(f.userFile).skillOverrides).toEqual({ review: 'off' });
  });
  it('writes an explicit local setting even when it matches the project', () => {
    const f = fixture({
      project: { skillOverrides: { review: 'off' } },
      local: { skillOverrides: { other: 'name-only' } },
    });
    expect(
      editSkillOverride(f.settings, { name: 'review', state: 'off' }).changed,
    ).toBe(false);
    expect(read(f.localFile).skillOverrides).toEqual({
      review: 'off',
      other: 'name-only',
    });
    writeFileSync(
      f.projectFile,
      JSON.stringify({ skillOverrides: { review: 'on' } }),
    );
    f.settings.reload({ rejectInvalid: true });
    expect(f.settings.merged.skillOverrides?.['review']).toBe('off');
  });
  it.each(['user', 'project'] as const)(
    'keeps local off when the inherited %s state changed on disk',
    (scope) => {
      const f = fixture({
        [scope]: { skillOverrides: { review: 'off' } },
        local: { skillOverrides: { review: 'off' } },
      });
      writeFileSync(
        scope === 'user' ? f.userFile : f.projectFile,
        JSON.stringify({ skillOverrides: { review: 'on' } }),
      );
      expect(
        disableSkill(f.settings, 'review', SettingScope.Local),
      ).toMatchObject({
        status: 'success',
        effectiveState: 'off',
        effectiveSource: 'local',
      });
      expect(read(f.localFile).skillOverrides).toEqual({ review: 'off' });
      f.settings.reload({ rejectInvalid: true });
      expect(f.settings.merged.skillOverrides?.['review']).toBe('off');
    },
  );
  it('only removes the selected local key on explicit restore and reads the latest project state', () => {
    const f = fixture({
      project: { skillOverrides: { review: 'off' } },
      local: { skillOverrides: { review: 'off', other: 'name-only' } },
    });
    writeFileSync(
      f.projectFile,
      JSON.stringify({ skillOverrides: { review: 'on' } }),
    );
    expect(restoreSkillInheritance(f.settings, 'review')).toMatchObject({
      state: 'on',
      configuredBy: 'project',
    });
    expect(read(f.localFile).skillOverrides).toEqual({ other: 'name-only' });
    expect(read(f.projectFile).skillOverrides).toEqual({ review: 'on' });
    expect(restoreSkillInheritance(f.settings, 'review').state).toBe('on');
    writeFileSync(
      f.projectFile,
      JSON.stringify({ skillOverrides: { review: 'off' } }),
    );
    f.settings.reload({ rejectInvalid: true });
    expect(f.settings.merged.skillOverrides?.['review']).toBe('off');
  });
  it('does not clear a shared short-name override when restoring a qualified skill', () => {
    const overrides = { review: 'off', 'group:review': 'on' };
    const f = fixture({ local: { skillOverrides: overrides } });
    expect(() =>
      restoreSkillInheritance(f.settings, 'group:review', [
        { name: 'group:review', unqualifiedName: 'review' },
      ]),
    ).toThrow('local override under its short name');
    expect(read(f.localFile).skillOverrides).toEqual(overrides);
  });
  it.each(['project', 'local'] as const)(
    'restores the full-name legacy state from %s when a local short name is shadowed',
    (scope) => {
      const skills = { disabled: ['Group:Review'] };
      const f = fixture({
        project: scope === 'project' ? { skills } : {},
        local: {
          ...(scope === 'local' ? { skills } : {}),
          skillOverrides: { 'group:review': 'on', review: 'on' },
        },
      });
      expect(
        restoreSkillInheritance(f.settings, 'group:review', [
          { name: 'group:review', unqualifiedName: 'review' },
        ]),
      ).toMatchObject({ state: 'off', configuredBy: scope });
      expect(read(f.localFile).skillOverrides).toEqual({ review: 'on' });
      expect(read(scope === 'project' ? f.projectFile : f.localFile).skills)
        .toEqual(skills);
    },
  );
  it('enforces the state lock when restoring inheritance', () => {
    const f = fixture({
      flag: { skillOverrides: { review: 'on' } },
      local: { skillOverrides: { review: 'off' } },
    });
    expect(() => restoreSkillInheritance(f.settings, 'review')).toThrow(
      'locked by flag',
    );
    expect(read(f.localFile).skillOverrides).toEqual({ review: 'off' });
  });
  it('keeps an explicit canonical value when deleting it exposes a conflicting short name', () => {
    const f = fixture({
      local: { skillOverrides: { review: 'off', 'group:review': 'on' } },
    });
    editSkillOverride(f.settings, {
      name: 'group:review',
      state: 'on',
      handles: { unqualified_name: 'review' },
    });
    expect(read(f.localFile).skillOverrides['group:review']).toBe('on');
  });
  it('stores the canonical value even when the inherited short name has the same value', () => {
    const f = fixture({
      user: { skillOverrides: { review: 'off' } },
      local: { skillOverrides: { 'group:review': 'on' } },
    });
    const edit = {
      name: 'group:review',
      state: 'off' as const,
      handles: { bare_name_reserved: false },
    };
    const result = editSkillOverride(f.settings, edit, {
      identities: [
        { name: edit.name, unqualifiedName: 'review', bareNameReserved: true },
      ],
    });
    expect(result.changed).toBe(true);
    expect(result.written).toEqual(edit);
    expect(read(f.localFile).skillOverrides).toEqual({ 'group:review': 'off' });
  });
  it('allows off and restore while retaining a shadowed author restriction', () => {
    const f = fixture();
    const identities = [
      { name: 'review' },
      { name: 'review', disableModelInvocation: true },
    ];
    expect(() =>
      editSkillOverride(
        f.settings,
        { name: 'review', state: 'on' },
        { identities },
      ),
    ).toThrow('author');
    expect(
      disableSkill(f.settings, 'review', SettingScope.Local, identities),
    ).toMatchObject({ status: 'success', effectiveState: 'off' });
    expect(read(f.localFile).skillOverrides).toEqual({ review: 'off' });
    const enabled = enableSkill(
      f.settings,
      'review',
      SettingScope.Local,
      identities,
    );
    expect(enabled).toMatchObject({
      status: 'success',
      writtenState: 'on',
      effectiveState: 'on',
      lockedBy: 'author',
    });
    expect(read(f.localFile).skillOverrides).toEqual({ review: 'on' });
    expect(renderSkillActionFeedback(enabled, (scope) => scope)).toBe(
      'Skill "review": saved on in local settings. Effective state: on.',
    );
    expect(
      restoreSkillInheritance(f.settings, 'review', identities).state,
    ).toBe('on');
    expect(read(f.localFile).skillOverrides).toEqual({});
  });
  it.each([SettingScope.User, SettingScope.Project, SettingScope.Local] as const)(
    'persists enable intent without permanently saving the author restriction in %s',
    (scope) => {
      const f = fixture();
      const identity = { name: 'review', disableModelInvocation: true };
      expect(disableSkill(f.settings, 'review', scope, [identity])).toMatchObject({
        status: 'success',
        effectiveState: 'off',
      });

      const enabled = enableSkill(f.settings, 'review', scope, [identity]);

      expect(enabled).toMatchObject({
        status: 'success',
        writtenState: 'on',
        effectiveState: 'user-invocable-only',
        lockedBy: 'author',
      });
      expect(read(f.settings.forScope(scope).path).skillOverrides).toEqual({ review: 'on' });
      expect(renderSkillActionFeedback(enabled, (label) => label)).toBe(
        `Skill "review": saved on in ${scope.toLowerCase()} settings. Effective state: user-invocable-only. Model invocation is restricted by the skill author.`,
      );
      expect(resolveSkillState(
        { ...identity, disableModelInvocation: false },
        getSkillOverrideLayers(f.settings),
      ).state).toBe('on');

      editSkillOverride(f.settings, { name: 'review', state: 'user-invocable-only' }, { scope, identities: [identity] });
      expect(resolveSkillState(
        { ...identity, disableModelInvocation: false },
        getSkillOverrideLayers(f.settings),
      ).state).toBe('user-invocable-only');
    },
  );

  it('reports a higher-priority off setting separately from the author restriction', () => {
    const f = fixture({ local: { skillOverrides: { review: 'off' } } });
    const enabled = enableSkill(f.settings, 'review', SettingScope.User, [
      { name: 'review', disableModelInvocation: true },
    ]);
    expect(enabled).toMatchObject({ writtenState: 'on', effectiveState: 'off' });
    expect(renderSkillActionFeedback(enabled, (label) => label)).toBe(
      'Skill "review": saved on in user settings. Effective state: off. The local setting still applies.',
    );
  });

  it('does not attribute an inherited user-only override to a shadowed author lock', () => {
    const f = fixture({
      local: { skillOverrides: { review: 'user-invocable-only' } },
    });
    const enabled = enableSkill(f.settings, 'review', SettingScope.User, [
      { name: 'review' },
      { name: 'review', disableModelInvocation: true },
    ]);
    expect(enabled).toMatchObject({
      writtenState: 'on',
      effectiveState: 'user-invocable-only',
      effectiveSource: 'local',
      lockedBy: 'author',
      authorRestricted: false,
    });
    expect(renderSkillActionFeedback(enabled, (label) => label)).toBe(
      'Skill "review": saved on in user settings. Effective state: user-invocable-only. The local setting still applies.',
    );
  });

  it('enforces flag aliases for skills known only to the host', () => {
    const f = fixture({ flag: { skillOverrides: { reserved: 'off' } } });
    expect(() =>
      editSkillOverride(f.settings, {
        name: 'server:review',
        state: 'on',
        handles: { aliases: ['reserved'] },
      }),
    ).toThrow('flag');
  });
  it('rejects case mismatches while allowing unknown and prototype-like names', () => {
    const f = fixture();
    const override = (name: string, ...known: string[]) =>
      editSkillOverride(
        f.settings,
        { name, state: 'off' },
        {
          identities: known.map((name) => ({ name })),
        },
      );
    expect(() => override('review', 'Review')).toThrow('Use "Review"');
    expect(() => override('REVIEW', 'Review', 'review')).toThrow(
      'Use "Review" or "review"',
    );
    for (const name of ['unloaded', 'constructor', 'prototype', 'with.dot'])
      override(name);
    expect(read(f.localFile).skillOverrides).toEqual({
      unloaded: 'off',
      constructor: 'off',
      prototype: 'off',
      'with.dot': 'off',
    });
    expect(f.settings.merged.skillOverrides?.constructor).toBe('off');
    expect(getSkillOverrideLayers(f.settings).local?.['prototype']).toBe('off');
  });

  it('does not treat a reserved bare name as an unknown host skill handle', () => {
    const f = fixture({ flag: { skillOverrides: { review: 'off' } } });
    expect(
      editSkillOverride(f.settings, {
        name: 'group:review',
        state: 'off',
        handles: { unqualified_name: 'review', bare_name_reserved: true },
      }).ok,
    ).toBe(true);
  });
  it.each(['{', '{"skillOverrides":{"review":"invalid"}}'])(
    'rejects malformed policy while preserving the target file',
    (malformed) => {
      const f = fixture({ policy: { skillOverrides: { review: 'off' } } });
      expect(() =>
        editSkillOverride(f.settings, { name: 'review', state: 'on' }),
      ).toThrow('locked by policy');
      writeFileSync(f.policyFile, malformed);
      expect(() => getSkillOverrideLayers(f.settings)).toThrow(
        'managed-settings.json',
      );
      expect(() =>
        editSkillOverride(f.settings, { name: 'review', state: 'on' }),
      ).toThrow('managed-settings.json');
      expect(read(f.localFile)).toEqual({});
    },
  );
  it('accepts JSONC trailing commas in policy and other scope files', () => {
    const f = fixture();
    writeFileSync(
      f.policyFile,
      '\uFEFF{ "skillOverrides": { "locked": "off", }, }',
    );
    writeFileSync(f.projectFile, '{ "skills": { "disabled": ["legacy",], }, }');
    f.settings.reload({ rejectInvalid: true });
    expect(
      resolveSkillState({ name: 'legacy' }, getSkillOverrideLayers(f.settings)),
    ).toMatchObject({ state: 'off', configuredBy: 'project' });
    expect(getSkillOverrideLayers(f.settings).policy).toEqual({
      locked: 'off',
    });
    expect(() =>
      editSkillOverride(f.settings, { name: 'locked', state: 'on' }),
    ).toThrow('locked by policy');
    expect(enableSkill(f.settings, 'legacy')).toMatchObject({
      status: 'success',
      effectiveState: 'on',
      effectiveSource: 'local',
    });
    expect(
      editSkillOverride(f.settings, { name: 'ordinary', state: 'name-only' })
        .ok,
    ).toBe(true);
    expect(read(f.localFile)).toEqual({
      skillOverrides: { legacy: 'on', ordinary: 'name-only' },
    });
  });

  it('merges against locked fresh contents and preserves concurrent edits to other keys', () => {
    const f = fixture();
    writeFileSync(
      f.localFile,
      JSON.stringify({ skillOverrides: { other: 'name-only' }, unrelated: 42 }),
    );
    editSkillOverride(f.settings, { name: 'review', state: 'off' });
    expect(read(f.localFile)).toEqual({
      skillOverrides: { other: 'name-only', review: 'off' },
      unrelated: 42,
    });
  });
  it('migrates only the selected entry from a legacy list introduced before taking the lock', () => {
    const f = fixture();
    const readScope = vi.spyOn(SettingsService, 'readFile');
    const mutate = f.settings.mutateScope.bind(f.settings);
    const raced = `{"skills":{"disabled":[
      // Review note
      "review",
      // Keep this note with the other skill
      "other"
    ]}}`;
    vi.spyOn(f.settings, 'mutateScope').mockImplementation(
      (scope, callback) => {
        writeFileSync(f.localFile, raced);
        return mutate(scope, callback);
      },
    );
    expect(
      editSkillOverride(f.settings, { name: 'review', state: 'off' }, {
        identities: [{ name: 'review' }],
      }),
    ).toMatchObject({ changed: false });
    expect(readScope).toHaveBeenCalledWith(f.projectFile);
    expect(readScope).not.toHaveBeenCalledWith(f.localFile);
    const written = readFileSync(f.localFile, 'utf8');
    expect(parse(written, null, true)).toEqual({
      skills: { disabled: ['other'] },
      skillOverrides: { review: 'off' },
    });
    expect(written).toMatch(
      /\/\/ Keep this note with the other skill\s+"other"/,
    );
  });
  it('defaults quick enable to local settings', () => {
    const f = fixture({ project: { skillOverrides: { review: 'off' } } });
    expect(enableSkill(f.settings, 'review')).toMatchObject({
      status: 'success',
      effectiveState: 'on',
      effectiveSource: 'local',
      modifiedScopes: [{ scope: SettingScope.Local }],
    });
    expect(read(f.localFile).skillOverrides).toEqual({ review: 'on' });
    expect(read(f.projectFile).skillOverrides).toEqual({ review: 'off' });
  });
  it('reports a local override when explicitly enabling at project scope', () => {
    const f = fixture({
      user: { skillOverrides: { review: 'off' } },
      local: { skillOverrides: { review: 'off' } },
    });
    expect(
      enableSkill(f.settings, 'review', SettingScope.Project),
    ).toMatchObject({
      status: 'success',
      effectiveState: 'off',
      effectiveSource: 'local',
      modifiedScopes: [{ scope: SettingScope.Project }],
    });
    expect(read(f.projectFile).skillOverrides).toEqual({ review: 'on' });
    expect(read(f.userFile).skillOverrides).toEqual({ review: 'off' });
  });
  it('rejects excluded persistence targets and invalid scopes', () => {
    const f = fixture({ sources: ['user'] });
    expect(() =>
      editSkillOverride(f.settings, { name: 'review', state: 'off' }),
    ).toThrow('excluded');
    expect(
      disableSkill(f.settings, 'review', SettingScope.Session).status,
    ).toBe('error');
  });
  it('applies legacy lists on load and reload without rewriting settings', () => {
    const user = { skills: { disabled: ['$LEGACY_REVIEW_SKILL'] } };
    const project = { skills: { disabled: ['Audit', 'not-discovered-yet'] } };
    const local = { skillOverrides: { review: 'on' } };
    const f = fixture({
      user,
      project,
      local,
      flag: { skills: { disabled: ['Check'] } },
      environment: { LEGACY_REVIEW_SKILL: 'Review' },
    });
    for (let reads = 0; reads < 2; reads++) {
      const layers = getSkillOverrideLayers(f.settings);
      expect(layers.legacyDisabled).toEqual({
        user: { review: true },
        project: { audit: true, 'not-discovered-yet': true },
        flag: { check: true },
      });
      expect(resolveSkillState({ name: 'review' }, layers).state).toBe('on');
      expect(resolveSkillState({ name: 'audit' }, layers).state).toBe('off');
      expect(read(f.userFile)).toEqual(user);
      expect(read(f.projectFile)).toEqual(project);
      expect(read(f.localFile)).toEqual(local);
      f.settings.reload({ rejectInvalid: true });
    }
  });

  it('enables a known local skill and removes its legacy literal without changing placeholders', () => {
    const f = fixture({
      local: {
        skills: {
          disabled: ['$LEGACY_REVIEW_SKILL', '$OTHER_SKILL', 'REVIEW'],
          disableShellExecution: true,
        },
        skillOverrides: { other: 'name-only' },
      },
      environment: { LEGACY_REVIEW_SKILL: 'Review', OTHER_SKILL: 'audit' },
    });
    expect(
      enableSkill(f.settings, 'review', SettingScope.Local, [{ name: 'review' }]),
    ).toMatchObject({
      status: 'success',
      effectiveState: 'on',
      effectiveSource: 'local',
    });
    expect(read(f.localFile)).toEqual({
      skills: {
        disabled: ['$LEGACY_REVIEW_SKILL', '$OTHER_SKILL'],
        disableShellExecution: true,
      },
      skillOverrides: { other: 'name-only', review: 'on' },
    });
    expect(read(f.projectFile)).toEqual({});
    expect(
      resolveSkillState({ name: 'audit' }, getSkillOverrideLayers(f.settings))
        .state,
    ).toBe('off');
  });

  it('enables a project-disabled skill locally and restores the inherited off state', () => {
    const project = { skills: { disabled: ['review'] } };
    const f = fixture({ project });
    expect(enableSkill(f.settings, 'review', SettingScope.Local)).toMatchObject(
      {
        status: 'success',
        effectiveState: 'on',
        effectiveSource: 'local',
      },
    );
    expect(read(f.projectFile)).toEqual(project);
    expect(read(f.localFile).skillOverrides).toEqual({ review: 'on' });
    expect(restoreSkillInheritance(f.settings, 'review')).toMatchObject({
      state: 'off',
      configuredBy: 'project',
    });
    expect(read(f.projectFile)).toEqual(project);
  });

  it('deletes the old field when the last entry is replaced and preserves other scopes', () => {
    const user = { skills: { disabled: ['review'] } };
    const f = fixture({ user, local: { skills: { disabled: ['Review'] } } });
    expect(disableSkill(f.settings, 'review', SettingScope.Local, [
      { name: 'review' },
    ])).toMatchObject({
      status: 'success',
      effectiveState: 'off',
    });
    expect(read(f.userFile)).toEqual(user);
    expect(read(f.localFile).skills?.disabled).toBeUndefined();
    expect(read(f.localFile).skillOverrides).toEqual({ review: 'off' });
  });

  it.each([
    { layer: 'user', scope: SettingScope.User, identities: [{ name: 'review' }] },
    { layer: 'project', scope: SettingScope.Project, identities: [{ name: 'review' }] },
    { layer: 'local', scope: SettingScope.Local, identities: [] },
  ] as const)(
    'keeps the case-insensitive legacy entry when $layer cannot be safely cleaned',
    ({ layer, scope, identities }) => {
      const skills = { disabled: ['review'] };
      const f = fixture({ [layer]: { skills } });
      expect(enableSkill(f.settings, 'review', scope, identities)).toMatchObject({
        status: 'success',
        effectiveState: 'on',
        effectiveSource: layer,
      });
      expect(read(f.settings.forScope(scope).path)).toEqual({
        skills,
        skillOverrides: { review: 'on' },
      });
      expect(resolveSkillState({ name: 'Review' }, getSkillOverrideLayers(f.settings)))
        .toMatchObject({ state: 'off', configuredBy: layer });
    },
  );

  it.each(['name-only', 'user-invocable-only'] as const)(
    'writes %s while preserving a legacy entry shared by distinct names',
    (state) => {
      const local = { skills: { disabled: ['review'] } };
      const f = fixture({ local });
      editSkillOverride(
        f.settings,
        { name: 'Review', state },
        { identities: [{ name: 'Review' }, { name: 'review' }] },
      );
      expect(read(f.localFile)).toEqual({
        ...local,
        skillOverrides: { Review: state },
      });
      const layers = getSkillOverrideLayers(f.settings);
      expect(resolveSkillState({ name: 'Review' }, layers).state).toBe(state);
      expect(resolveSkillState({ name: 'review' }, layers).state).toBe('off');
    },
  );

  it('reports a higher-scope legacy off after saving a lower-scope on', () => {
    const project = { skills: { disabled: ['review'] } };
    const f = fixture({ project });
    expect(enableSkill(f.settings, 'review', SettingScope.User)).toMatchObject({
      status: 'success',
      effectiveState: 'off',
      effectiveSource: 'project',
    });
    expect(read(f.userFile).skillOverrides).toEqual({ review: 'on' });
    expect(read(f.projectFile)).toEqual(project);
  });

  it('blocks writes under a legacy policy and rejects an invalid policy list', () => {
    const f = fixture({ policy: { skills: { disabled: ['Review'] } } });
    expect(() =>
      editSkillOverride(f.settings, { name: 'review', state: 'on' }),
    ).toThrow('locked by policy');
    writeFileSync(f.policyFile, '{"skills":{"disabled":"review"}}');
    expect(() =>
      editSkillOverride(f.settings, { name: 'review', state: 'on' }),
    ).toThrow('Invalid skills.disabled');
    expect(read(f.localFile)).toEqual({});
  });

  it('ignores legacy lists from excluded settings sources', () => {
    const f = fixture({
      project: { skills: { disabled: ['audit'] } },
      sources: ['user'],
    });
    expect(
      resolveSkillState({ name: 'audit' }, getSkillOverrideLayers(f.settings)),
    ).toEqual({ state: 'on' });
  });
  it.each([true, null, {}, 'inherit'])('rejects invalid state %j', (state) => {
    expect(() => parseSkillOverrideEdit({ name: 'review', state })).toThrow();
  });
  it('rejects unknown fields and __proto__ without widening the reserved-name set', () => {
    expect(() =>
      parseSkillOverrideEdit({ name: 'review', state: 'off', scope: 'user' }),
    ).toThrow();
    expect(() =>
      parseSkillOverrideEdit({ name: '__proto__', state: 'off' }),
    ).toThrow();
    expect(() =>
      parseSkillOverrideEdit({
        name: 'review',
        state: 'off',
        handles: { scope: 'user' },
      }),
    ).toThrow();
  });
});
