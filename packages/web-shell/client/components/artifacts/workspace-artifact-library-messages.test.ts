/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import {
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_AR,
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN,
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_JA,
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU,
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH,
} from './workspace-artifact-library-messages';
import * as transcriptStub from './workspace-artifact-library-messages.transcript-stub';

describe('workspace artifact library messages', () => {
  it('reach the app through the main dictionary, in every language', () => {
    expect(getTranslator('en')('workspaceArtifactLibrary.title')).toBe(
      'Artifacts',
    );
    expect(getTranslator('zh-CN')('workspaceArtifactLibrary.title')).toBe(
      '产物',
    );
    expect(getTranslator('zh-TW')('workspaceArtifactLibrary.title')).toBe(
      '產物',
    );
    expect(getTranslator('ru')('workspaceArtifactLibrary.title')).toBe(
      'Артефакты',
    );
    expect(getTranslator('ja')('workspaceArtifactLibrary.title')).toBe(
      'アーティファクト',
    );
    expect(getTranslator('ar')('workspaceArtifactLibrary.title')).toBe(
      'المخرجات',
    );
  });

  it('hold only workspace-artifact-library keys, translated one for one', () => {
    const en = Object.keys(WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN);
    expect(en.length).toBeGreaterThan(0);
    expect(en.every((key) => key.startsWith('workspaceArtifactLibrary.'))).toBe(
      true,
    );
    const english = getTranslator('en');
    const vars = {
      workspace: 'current-project',
      managedWorkspace: 'managed-project',
      daemonWorkspace: 'local-project',
    };
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      for (const key of en) {
        const expected = english(key, vars);
        const translated = t(key, vars);
        if (language !== 'en') {
          expect(translated, `${language} ${key}`).not.toBe(expected);
        }
        for (const value of Object.values(vars)) {
          if (expected.includes(value)) expect(translated).toContain(value);
        }
      }
    }
    for (const catalog of [
      WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_AR,
      WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH,
      WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU,
      WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_JA,
    ]) {
      expect(Object.keys(catalog).sort()).toEqual([...en].sort());
    }
  });

  it('are replaced by a stub of the same shape in the transcript build', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual([
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_AR',
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN',
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_JA',
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU',
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH',
    ]);
    for (const catalog of Object.values(transcriptStub)) {
      expect(catalog).toEqual({});
    }
  });
});
