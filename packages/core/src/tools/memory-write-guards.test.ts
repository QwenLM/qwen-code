/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode, type Config } from '../config/config.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from '../memory/paths.js';
import { rebuildUserAutoMemoryIndex } from '../memory/indexer.js';
import {
  managedMemoryIndexWriteError,
  managedMemoryTopicWriteError,
} from '../memory/project-write.js';
import { FileReadCache } from '../services/fileReadCache.js';
import {
  FileEncoding,
  type FileEncodingType,
  StandardFileSystemService,
} from '../services/fileSystemService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { EditTool } from './edit.js';
import { ToolErrorType } from './tool-error.js';
import { WriteFileTool } from './write-file.js';

describe('managed memory write and edit guards', () => {
  let tempDir: string;
  let rootDir: string;
  let writeTool: WriteFileTool;
  let editTool: EditTool;
  let defaultFileEncoding: FileEncodingType | undefined;
  const abortSignal = new AbortController().signal;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mem-guards-'));
    rootDir = path.join(tempDir, 'project');
    fs.mkdirSync(path.join(rootDir, '.git'), { recursive: true });
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', path.join(tempDir, 'memory-base'));
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
    vi.stubEnv('QWEN_CODE_MEMORY_PROJECT_SCOPE', 'workspace');
    clearAutoMemoryRootCache();
    defaultFileEncoding = undefined;

    const fsService = new StandardFileSystemService();
    const readCache = new FileReadCache();
    const mockConfig = {
      getTargetDir: () => rootDir,
      getProjectRoot: () => rootDir,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      setApprovalMode: vi.fn(),
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileSystemService: () => fsService,
      getFileReadCache: () => readCache,
      getFileReadCacheDisabled: () => true,
      getDefaultFileEncoding: () => defaultFileEncoding,
      getIdeMode: () => false,
      getDebugMode: () => false,
      getUsageStatisticsEnabled: () => false,
      isRecordArtifactEnabled: () => false,
      getTruncateToolOutputThreshold: () => 10_000,
      getTruncateToolOutputLines: () => 500,
      storage: {
        getProjectTempDir: () => path.join(tempDir, 'project-temp'),
      },
    } as unknown as Config;

    writeTool = new WriteFileTool(mockConfig);
    editTool = new EditTool(mockConfig);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    clearAutoMemoryRootCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('blocks direct WriteFile and Edit to generated MEMORY.md across project, user, and team roots', () => {
    const cases: Array<[string, string]> = [
      [
        path.join(getAutoMemoryRoot(rootDir), 'MEMORY.md'),
        'The project MEMORY.md index is generated automatically. Write a topic file.',
      ],
      [
        path.join(getUserAutoMemoryRoot(), 'MEMORY.md'),
        'The user MEMORY.md index is generated automatically. Write a topic file.',
      ],
      [
        path.join(getTeamAutoMemoryRoot(rootDir), 'MEMORY.md'),
        'The team MEMORY.md index is generated automatically. Write a topic file.',
      ],
    ];

    for (const [indexPath, expectedMessage] of cases) {
      expect(() =>
        writeTool.build({ file_path: indexPath, content: '- [x](x.md)' }),
      ).toThrow(expectedMessage);
      expect(
        editTool.validateToolParams({
          file_path: indexPath,
          old_string: 'a',
          new_string: 'b',
        }),
      ).toBe(expectedMessage);
    }
  });

  it('rejects unindexable topic writes with category-as-type or missing frontmatter, while allowing valid topics, archive/, and non-.md files', async () => {
    const badTypeContent =
      '---\nname: Pitfall\ndescription: Trap\ntype: tool_experience\ncategory: tool_experience\n---\nBody\n';
    const validContent =
      '---\nname: Ok\ndescription: Valid\ntype: reference\ncategory: tool_experience\n---\nBody\n';

    for (const root of [
      getAutoMemoryRoot(rootDir),
      getUserAutoMemoryRoot(),
      getTeamAutoMemoryRoot(rootDir),
    ]) {
      expect(() =>
        writeTool.build({
          file_path: path.join(root, 'tool_experience', 'entry.md'),
          content: badTypeContent,
        }),
      ).toThrow(/memory category, not a type/i);
      expect(() =>
        writeTool.build({
          file_path: path.join(root, 'plain.md'),
          content: 'No frontmatter at all',
        }),
      ).toThrow(/YAML frontmatter/i);
      // `path.extname('.md')` is '', yet the scanner still indexes this name.
      expect(() =>
        writeTool.build({
          file_path: path.join(root, '.md'),
          content: 'No frontmatter at all',
        }),
      ).toThrow(/YAML frontmatter/i);
      expect(() =>
        writeTool.build({
          file_path: path.join(root, 'reference', 'ok.md'),
          content: validContent,
        }),
      ).not.toThrow();
      // A Windows checkout yields CRLF; a valid topic must still be accepted.
      expect(() =>
        writeTool.build({
          file_path: path.join(root, 'reference', 'crlf.md'),
          content: validContent.replaceAll('\n', '\r\n'),
        }),
      ).not.toThrow();
      expect(() =>
        writeTool.build({
          file_path: path.join(root, 'archive', 'legacy.md'),
          content: 'Archived note without frontmatter',
        }),
      ).not.toThrow();
      expect(() =>
        writeTool.build({
          file_path: path.join(root, 'meta.json'),
          content: '{"version":1}',
        }),
      ).not.toThrow();
    }

    // Also blocks invalid frontmatter injected after build() before execute().
    const userTopic = path.join(getUserAutoMemoryRoot(), 'reference', 'ok.md');
    const invocation = writeTool.build({
      file_path: userTopic,
      content: validContent,
    });
    invocation.params.content = badTypeContent;
    const result = await invocation.execute(abortSignal);
    expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(result.error?.message).toMatch(/memory category, not a type/i);
    expect(fs.existsSync(userTopic)).toBe(false);
  });

  it('rejects EditTool changes that make a topic unindexable and allows edits that fix type', async () => {
    const userTopic = path.join(
      getUserAutoMemoryRoot(),
      'tool_experience',
      'entry.md',
    );
    fs.mkdirSync(path.dirname(userTopic), { recursive: true });
    fs.writeFileSync(
      userTopic,
      '---\nname: Entry\ndescription: Valid\ntype: reference\ncategory: tool_experience\n---\nBody\n',
      'utf8',
    );

    const broken = await editTool
      .build({
        file_path: userTopic,
        old_string: 'type: reference',
        new_string: 'type: tool_experience',
      })
      .execute(abortSignal);
    expect(broken.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(broken.error?.message).toMatch(/memory category, not a type/i);
    expect(fs.readFileSync(userTopic, 'utf8')).toContain('type: reference');

    const legacyBroken = path.join(
      getUserAutoMemoryRoot(),
      'common_pitfall',
      'legacy.md',
    );
    fs.mkdirSync(path.dirname(legacyBroken), { recursive: true });
    fs.writeFileSync(
      legacyBroken,
      '---\nname: Legacy\ndescription: Broken\ntype: common_pitfall\ncategory: common_pitfall\n---\nBody\n',
      'utf8',
    );
    const repaired = await editTool
      .build({
        file_path: legacyBroken,
        old_string: 'type: common_pitfall',
        new_string: 'type: project',
      })
      .execute(abortSignal);
    expect(repaired.error).toBeUndefined();
    expect(fs.readFileSync(legacyBroken, 'utf8')).toContain('type: project');
  });

  it('refuses topics in the repo-local project memory root and nested MEMORY.md files', () => {
    const localRoot = path.join(rootDir, '.qwen', 'memory');
    expect(
      managedMemoryTopicWriteError(
        path.join(localRoot, 'plain.md'),
        'No frontmatter at all',
        rootDir,
      ),
    ).toMatch(/YAML frontmatter/i);

    for (const root of [
      getAutoMemoryRoot(rootDir),
      getUserAutoMemoryRoot(),
      getTeamAutoMemoryRoot(rootDir),
    ]) {
      expect(
        managedMemoryTopicWriteError(
          path.join(root, 'reference', 'MEMORY.md'),
          '---\nname: Nested\ntype: reference\n---\nBody\n',
          rootDir,
        ),
      ).toMatch(/MEMORY\.md/);
      // The scanner excludes only the exact basename at depth; a lowercase
      // sibling in a category directory is still indexed and must stay allowed.
      expect(
        managedMemoryTopicWriteError(
          path.join(root, 'reference', 'memory.md'),
          '---\nname: Note\ntype: reference\n---\nBody\n',
          rootDir,
        ),
      ).toBeUndefined();
    }
  });

  it('stores managed topics without a UTF-8 BOM so the scanner can index them', async () => {
    defaultFileEncoding = FileEncoding.UTF8_BOM;
    const userTopic = path.join(
      getUserAutoMemoryRoot(),
      'reference',
      'bom-note.md',
    );
    const validContent =
      '---\nname: BomNote\ndescription: Written with a BOM default\ntype: reference\ncategory: tool_experience\n---\nBody\n';

    const written = await writeTool
      .build({ file_path: userTopic, content: validContent })
      .execute(abortSignal);
    expect(written.error).toBeUndefined();
    const bytes = fs.readFileSync(userTopic);
    expect(bytes.subarray(0, 3).toString('hex')).not.toBe('efbbbf');

    // A pre-existing BOM'd topic must be repaired by a rewrite and by an edit.
    const existingBomTopic = path.join(
      getUserAutoMemoryRoot(),
      'reference',
      'legacy-bom.md',
    );
    fs.mkdirSync(path.dirname(existingBomTopic), { recursive: true });
    fs.writeFileSync(
      existingBomTopic,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(validContent, 'utf8'),
      ]),
    );
    const rewritten = await writeTool
      .build({ file_path: existingBomTopic, content: validContent })
      .execute(abortSignal);
    expect(rewritten.error).toBeUndefined();
    expect(
      fs.readFileSync(existingBomTopic).subarray(0, 3).toString('hex'),
    ).not.toBe('efbbbf');

    const editedBomTopic = path.join(
      getUserAutoMemoryRoot(),
      'reference',
      'edited-bom.md',
    );
    fs.writeFileSync(
      editedBomTopic,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(validContent, 'utf8'),
      ]),
    );
    const edited = await editTool
      .build({
        file_path: editedBomTopic,
        old_string: 'Body',
        new_string: 'Body2',
      })
      .execute(abortSignal);
    expect(edited.error).toBeUndefined();
    expect(
      fs.readFileSync(editedBomTopic).subarray(0, 3).toString('hex'),
    ).not.toBe('efbbbf');

    const index = await rebuildUserAutoMemoryIndex();
    expect(index).toContain('bom-note.md');
    expect(index).toContain('legacy-bom.md');
    expect(index).toContain('edited-bom.md');
  });

  it('supports lexical workspace-only checks when followAliases is false', () => {
    const virtualWorkspace = path.join(tempDir, 'nested', 'workspace');
    const teamIndex = path.join(
      virtualWorkspace,
      '.qwen',
      'team-memory',
      'MEMORY.md',
    );
    const teamTopic = path.join(
      virtualWorkspace,
      '.qwen',
      'team-memory',
      'common_pitfall',
      'note.md',
    );
    expect(
      managedMemoryIndexWriteError(teamIndex, virtualWorkspace, {
        followAliases: false,
      }),
    ).toBe(
      'The team MEMORY.md index is generated automatically. Write a topic file.',
    );
    expect(
      managedMemoryTopicWriteError(
        teamTopic,
        '---\nname: Note\ntype: common_pitfall\n---\nBody\n',
        virtualWorkspace,
        { followAliases: false },
      ),
    ).toMatch(/memory category, not a type/i);
  });
});
