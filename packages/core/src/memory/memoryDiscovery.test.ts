/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadServerHierarchicalMemory,
  formatContextFileDisplayPath,
  buildRedactedExtensionDisplayPaths,
  buildRedactedExtensionRoots,
  isExtensionPathRedactionEnabled,
} from './memoryDiscovery.js';
import {
  setMemoryFilename,
  DEFAULT_CONTEXT_FILENAME,
  AGENT_CONTEXT_FILENAME,
  LOCAL_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { QWEN_DIR } from '../utils/paths.js';
import type { InstructionsLoadedNotification } from './memoryDiscovery.js';

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => mockLogger,
}));

vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(),
  };
});

describe('loadServerHierarchicalMemory', () => {
  const DEFAULT_FOLDER_TRUST = true;
  let testRootDir: string;
  let cwd: string;
  let projectRoot: string;
  let homedir: string;

  async function createEmptyDir(fullPath: string) {
    await fsPromises.mkdir(fullPath, { recursive: true });
    return fullPath;
  }

  async function createTestFile(fullPath: string, fileContents: string) {
    await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
    await fsPromises.writeFile(fullPath, fileContents);
    return path.resolve(testRootDir, fullPath);
  }

  beforeEach(async () => {
    testRootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'folder-structure-test-'),
    );

    vi.resetAllMocks();
    // Set environment variables to indicate test environment
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('VITEST', 'true');

    projectRoot = await createEmptyDir(path.join(testRootDir, 'project'));
    cwd = await createEmptyDir(path.join(projectRoot, 'src'));
    homedir = await createEmptyDir(path.join(testRootDir, 'userhome'));
    vi.mocked(os.homedir).mockReturnValue(homedir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Some tests set this to a different value.
    setMemoryFilename(DEFAULT_CONTEXT_FILENAME);
    // Clean up the temporary directory to prevent resource leaks.
    // Use maxRetries option for robust cleanup without race conditions
    await fsPromises.rm(testRootDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  describe('when untrusted', () => {
    it('does not load context files from untrusted workspaces', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'Project root memory',
      );
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'Src directory memory',
      );
      const { fileCount } = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        false, // untrusted
      );

      expect(fileCount).toEqual(0);
    });

    it('loads context from outside the untrusted workspace', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'Project root memory',
      ); // Untrusted
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'Src directory memory',
      ); // Untrusted

      const filepath = path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME);
      await createTestFile(filepath, 'default context content'); // In user home dir (outside untrusted space).
      const { fileCount, memoryContent } = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        false, // untrusted
      );

      expect(fileCount).toEqual(1);
      expect(memoryContent).toContain(path.relative(cwd, filepath).toString());
    });
  });

  it('should return empty memory and count if no context files are found', async () => {
    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: '',
      fileCount: 0,
      contextFilePaths: [],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should skip implicit global, project, and rule discovery in explicit-only mode', async () => {
    await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'cwd context',
    );
    await createTestFile(
      path.join(projectRoot, QWEN_DIR, 'rules', 'baseline.md'),
      'project rule',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      { explicitOnly: true },
    );

    expect(result).toEqual({
      memoryContent: '',
      fileCount: 0,
      contextFilePaths: [],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should still load context from explicit include directories in explicit-only mode', async () => {
    const extraDir = await createEmptyDir(path.join(testRootDir, 'explicit'));
    const explicitContextFile = await createTestFile(
      path.join(extraDir, DEFAULT_CONTEXT_FILENAME),
      'explicit context',
    );
    await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    await createTestFile(
      path.join(projectRoot, QWEN_DIR, 'rules', 'baseline.md'),
      'project rule',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [extraDir],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      { explicitOnly: true },
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, explicitContextFile)} ---\nexplicit context\n--- End of Context from: ${path.relative(cwd, explicitContextFile)} ---`,
      fileCount: 1,
      contextFilePaths: [path.relative(cwd, explicitContextFile)],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should load only the global context file if present and others are not (default filename)', async () => {
    const defaultContextFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'default context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, defaultContextFile)} ---\ndefault context content\n--- End of Context from: ${path.relative(cwd, defaultContextFile)} ---`,
      fileCount: 1,
      contextFilePaths: [
        path.join('~', path.relative(homedir, defaultContextFile)),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should load only the global custom context file if present and filename is changed', async () => {
    const customFilename = 'CUSTOM_AGENTS.md';
    setMemoryFilename(customFilename);

    const customContextFile = await createTestFile(
      path.join(homedir, QWEN_DIR, customFilename),
      'custom context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, customContextFile)} ---\ncustom context content\n--- End of Context from: ${path.relative(cwd, customContextFile)} ---`,
      fileCount: 1,
      contextFilePaths: [
        path.join('~', path.relative(homedir, customContextFile)),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should load context files by upward traversal with custom filename', async () => {
    const customFilename = 'PROJECT_CONTEXT.md';
    setMemoryFilename(customFilename);

    const projectContextFile = await createTestFile(
      path.join(projectRoot, customFilename),
      'project context content',
    );
    const cwdContextFile = await createTestFile(
      path.join(cwd, customFilename),
      'cwd context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, projectContextFile)} ---\nproject context content\n--- End of Context from: ${path.relative(cwd, projectContextFile)} ---\n\n--- Context from: ${path.relative(cwd, cwdContextFile)} ---\ncwd context content\n--- End of Context from: ${path.relative(cwd, cwdContextFile)} ---`,
      fileCount: 2,
      contextFilePaths: [
        path.relative(cwd, projectContextFile),
        path.relative(cwd, cwdContextFile),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should load context files from CWD with custom filename (not subdirectories)', async () => {
    const customFilename = 'LOCAL_CONTEXT.md';
    setMemoryFilename(customFilename);

    await createTestFile(
      path.join(cwd, 'subdir', customFilename),
      'Subdir custom memory',
    );
    await createTestFile(path.join(cwd, customFilename), 'CWD custom memory');

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Only upward traversal is performed, subdirectory files are not loaded
    expect(result).toEqual({
      memoryContent: `--- Context from: ${customFilename} ---\nCWD custom memory\n--- End of Context from: ${customFilename} ---`,
      fileCount: 1,
      contextFilePaths: [customFilename],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should load context files by upward traversal with default filename', async () => {
    const projectRootMemoryFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'Project root memory',
    );
    const srcMemoryFile = await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'Src directory memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\nProject root memory\n--- End of Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\n\n--- Context from: ${path.relative(cwd, srcMemoryFile)} ---\nSrc directory memory\n--- End of Context from: ${path.relative(cwd, srcMemoryFile)} ---`,
      fileCount: 2,
      contextFilePaths: [
        path.relative(cwd, projectRootMemoryFile),
        path.relative(cwd, srcMemoryFile),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should only load context files from CWD, not subdirectories', async () => {
    await createTestFile(
      path.join(cwd, 'subdir', DEFAULT_CONTEXT_FILENAME),
      'Subdir memory',
    );
    await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'CWD memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Subdirectory files are not loaded, only CWD and upward
    expect(result).toEqual({
      memoryContent: `--- Context from: ${DEFAULT_CONTEXT_FILENAME} ---\nCWD memory\n--- End of Context from: ${DEFAULT_CONTEXT_FILENAME} ---`,
      fileCount: 1,
      contextFilePaths: [DEFAULT_CONTEXT_FILENAME],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should load and correctly order global and upward context files', async () => {
    const defaultContextFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'default context content',
    );
    const rootMemoryFile = await createTestFile(
      path.join(testRootDir, DEFAULT_CONTEXT_FILENAME),
      'Project parent memory',
    );
    const projectRootMemoryFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'Project root memory',
    );
    const cwdMemoryFile = await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'CWD memory',
    );
    await createTestFile(
      path.join(cwd, 'sub', DEFAULT_CONTEXT_FILENAME),
      'Subdir memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Subdirectory files are not loaded, only global and upward from CWD
    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, defaultContextFile)} ---\ndefault context content\n--- End of Context from: ${path.relative(cwd, defaultContextFile)} ---\n\n--- Context from: ${path.relative(cwd, rootMemoryFile)} ---\nProject parent memory\n--- End of Context from: ${path.relative(cwd, rootMemoryFile)} ---\n\n--- Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\nProject root memory\n--- End of Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\n\n--- Context from: ${path.relative(cwd, cwdMemoryFile)} ---\nCWD memory\n--- End of Context from: ${path.relative(cwd, cwdMemoryFile)} ---`,
      fileCount: 4,
      contextFilePaths: [
        path.join('~', path.relative(homedir, defaultContextFile)),
        path.relative(cwd, rootMemoryFile),
        path.relative(cwd, projectRootMemoryFile),
        path.relative(cwd, cwdMemoryFile),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it.each(['directory', 'file'] as const)(
    'stops loading context at the Git root with a .git %s',
    async (gitMarker) => {
      setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
      if (gitMarker === 'directory') {
        await createEmptyDir(path.join(projectRoot, '.git'));
      } else {
        await createTestFile(
          path.join(projectRoot, '.git'),
          'gitdir: elsewhere',
        );
      }

      const expectedPaths: string[] = [];
      for (const filename of [
        DEFAULT_CONTEXT_FILENAME,
        AGENT_CONTEXT_FILENAME,
      ]) {
        await createTestFile(
          path.join(testRootDir, filename),
          `Parent ${filename} must stay out`,
        );
        const rootFile = await createTestFile(
          path.join(projectRoot, filename),
          `Root ${filename} is loaded`,
        );
        const cwdFile = await createTestFile(
          path.join(cwd, filename),
          `CWD ${filename} is loaded`,
        );
        expectedPaths.push(
          path.relative(cwd, rootFile),
          path.relative(cwd, cwdFile),
        );
      }

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(4);
      expect(result.contextFilePaths).toEqual(expectedPaths);
      for (const filename of [
        DEFAULT_CONTEXT_FILENAME,
        AGENT_CONTEXT_FILENAME,
      ]) {
        expect(result.memoryContent).toContain(`Root ${filename} is loaded`);
        expect(result.memoryContent).toContain(`CWD ${filename} is loaded`);
        expect(result.memoryContent).not.toContain(
          `Parent ${filename} must stay out`,
        );
      }
    },
  );

  it('should load extension context file paths', async () => {
    const extensionFilePath = await createTestFile(
      path.join(testRootDir, 'extensions/ext1/QWEN.md'),
      'Extension memory content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFilePath],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, extensionFilePath)} ---\nExtension memory content\n--- End of Context from: ${path.relative(cwd, extensionFilePath)} ---`,
      fileCount: 1,
      contextFilePaths: [path.relative(cwd, extensionFilePath)],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('announces extension context files with custom basenames', async () => {
    const extensionFilePath = await createTestFile(
      path.join(testRootDir, 'extensions/ext1/system-prompt.md'),
      'Extension custom context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFilePath],
      DEFAULT_FOLDER_TRUST,
    );

    // The file is attached by concatenateInstructions even though its
    // basename is not a configured memory filename, so it must be announced.
    expect(result.fileCount).toBe(0);
    expect(result.memoryContent).toContain('Extension custom context content');
    expect(result.contextFilePaths).toEqual([
      path.relative(cwd, extensionFilePath),
    ]);
  });

  it('counts but does not announce whitespace-only context files', async () => {
    await createTestFile(path.join(cwd, DEFAULT_CONTEXT_FILENAME), '   \n\t ');

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // The file is discovered, but its blank content never reaches the system
    // prompt, so it must not be announced as attached.
    expect(result.fileCount).toBe(1);
    expect(result.memoryContent).toBe('');
    expect(result.contextFilePaths).toEqual([]);
  });

  it('notifies when startup instruction files are loaded', async () => {
    const globalFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    const extensionFile = await createTestFile(
      path.join(testRootDir, 'extensions/ext1/QWEN.md'),
      'extension context',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFile],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        {
          filePath: globalFile,
          memoryType: 'user',
          loadReason: 'session_start',
        },
        {
          filePath: projectFile,
          memoryType: 'project',
          loadReason: 'session_start',
        },
        {
          filePath: extensionFile,
          memoryType: 'extension',
          loadReason: 'session_start',
        },
      ]),
    );
  });

  it('uses refresh load reason for explicit memory refreshes', async () => {
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        loadReason: 'refresh',
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        {
          filePath: projectFile,
          memoryType: 'project',
          loadReason: 'refresh',
        },
      ]),
    );
  });

  it('classifies home-directory project files as project memory', async () => {
    await createEmptyDir(path.join(homedir, '.git'));
    const globalFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    const projectFile = await createTestFile(
      path.join(homedir, DEFAULT_CONTEXT_FILENAME),
      'home project context',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      homedir,
      [],
      new FileDiscoveryService(homedir),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toContainEqual({
      filePath: globalFile,
      memoryType: 'user',
      loadReason: 'session_start',
    });
    expect(notifications).toContainEqual({
      filePath: projectFile,
      memoryType: 'project',
      loadReason: 'session_start',
    });
  });

  it('notifies when imported instruction files are loaded', async () => {
    await createEmptyDir(path.join(projectRoot, '.git'));
    const importedFile = await createTestFile(
      path.join(projectRoot, 'included.md'),
      'included content',
    );
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context @./included.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: projectFile,
          memoryType: 'project',
          loadReason: 'session_start',
        }),
        expect.objectContaining({
          filePath: importedFile,
          memoryType: 'project',
          loadReason: 'include',
          triggerFilePath: projectFile,
          parentFilePath: projectFile,
        }),
      ]),
    );
    expect(
      notifications.findIndex((item) => item.filePath === projectFile),
    ).toBeGreaterThan(
      notifications.findIndex((item) => item.filePath === importedFile),
    );
  });

  it('inherits memory type from the importing instruction file', async () => {
    const importedFile = await createTestFile(
      path.join(homedir, 'rules', 'personal.md'),
      'personal included content',
    );
    const userFile = await createTestFile(
      path.join(homedir, DEFAULT_CONTEXT_FILENAME),
      'user context @./rules/personal.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      homedir,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: userFile,
          memoryType: 'user',
          loadReason: 'session_start',
        }),
        expect.objectContaining({
          filePath: importedFile,
          memoryType: 'user',
          loadReason: 'include',
          triggerFilePath: userFile,
          parentFilePath: userFile,
        }),
      ]),
    );
  });

  it('inherits memory type from the root instruction file for nested imports', async () => {
    const nestedFile = await createTestFile(
      path.join(homedir, 'rules', 'nested.md'),
      'nested included content',
    );
    const importedFile = await createTestFile(
      path.join(homedir, 'rules', 'personal.md'),
      'personal included content @./nested.md',
    );
    const userFile = await createTestFile(
      path.join(homedir, DEFAULT_CONTEXT_FILENAME),
      'user context @./rules/personal.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      homedir,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: nestedFile,
          memoryType: 'user',
          loadReason: 'include',
          triggerFilePath: userFile,
          parentFilePath: importedFile,
        }),
      ]),
    );
  });

  it('reports the root trigger and immediate parent for nested imports', async () => {
    await createEmptyDir(path.join(projectRoot, '.git'));
    const grandchildFile = await createTestFile(
      path.join(projectRoot, 'grandchild.md'),
      'grandchild content',
    );
    const childFile = await createTestFile(
      path.join(projectRoot, 'child.md'),
      'child content @./grandchild.md',
    );
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context @./child.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    // The grandchild is imported by child.md, but the chain was started by the
    // top-level discovered QWEN.md, so trigger != parent at depth > 1.
    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: grandchildFile,
          loadReason: 'include',
          triggerFilePath: projectFile,
          parentFilePath: childFile,
        }),
      ]),
    );
  });

  it('classifies extension-owned imports as extension memory', async () => {
    const extensionDir = path.join(testRootDir, 'extensions/ext1');
    const importedFile = await createTestFile(
      path.join(extensionDir, 'included.md'),
      'extension included content',
    );
    const extensionFile = await createTestFile(
      path.join(extensionDir, DEFAULT_CONTEXT_FILENAME),
      'extension context @./included.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFile],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: importedFile,
          memoryType: 'extension',
          loadReason: 'include',
          triggerFilePath: extensionFile,
          parentFilePath: extensionFile,
        }),
      ]),
    );
  });

  it('still loads memory when instruction load notification fails', async () => {
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: () => {
          throw new Error('hook failed');
        },
      },
    );

    expect(result.fileCount).toBe(1);
    expect(result.memoryContent).toContain(
      `--- Context from: ${path.relative(cwd, projectFile)} ---\nproject context`,
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      `InstructionsLoaded notification failed for ${projectFile}: hook failed`,
    );
  });

  it('should load memory from included directories', async () => {
    const includedDir = await createEmptyDir(
      path.join(testRootDir, 'included'),
    );
    const includedFile = await createTestFile(
      path.join(includedDir, DEFAULT_CONTEXT_FILENAME),
      'included directory memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [includedDir],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, includedFile)} ---\nincluded directory memory\n--- End of Context from: ${path.relative(cwd, includedFile)} ---`,
      fileCount: 1,
      contextFilePaths: [path.relative(cwd, includedFile)],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  it('should handle multiple directories and files in parallel correctly', async () => {
    // Create multiple test directories with GEMINI.md files
    const numDirs = 5;
    const createdFiles: string[] = [];

    for (let i = 0; i < numDirs; i++) {
      const dirPath = await createEmptyDir(
        path.join(testRootDir, `project-${i}`),
      );
      const filePath = await createTestFile(
        path.join(dirPath, DEFAULT_CONTEXT_FILENAME),
        `Content from project ${i}`,
      );
      createdFiles.push(filePath);
    }

    // Load memory from all directories
    const result = await loadServerHierarchicalMemory(
      cwd,
      createdFiles.map((f) => path.dirname(f)),
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Should have loaded all files
    expect(result.fileCount).toBe(numDirs);

    // Content should include all project contents
    for (let i = 0; i < numDirs; i++) {
      expect(result.memoryContent).toContain(`Content from project ${i}`);
    }
  });

  it('should preserve order and prevent duplicates when processing multiple directories', async () => {
    // Create overlapping directory structure
    const parentDir = await createEmptyDir(path.join(testRootDir, 'parent'));
    const childDir = await createEmptyDir(path.join(parentDir, 'child'));

    await createTestFile(
      path.join(parentDir, DEFAULT_CONTEXT_FILENAME),
      'Parent content',
    );
    await createTestFile(
      path.join(childDir, DEFAULT_CONTEXT_FILENAME),
      'Child content',
    );

    // Include both parent and child directories
    const result = await loadServerHierarchicalMemory(
      parentDir,
      [childDir, parentDir], // Deliberately include duplicates
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Should have both files without duplicates
    expect(result.fileCount).toBe(2);
    expect(result.memoryContent).toContain('Parent content');
    expect(result.memoryContent).toContain('Child content');

    // Check that files are not duplicated
    const parentOccurrences = (
      result.memoryContent.match(/Parent content/g) || []
    ).length;
    const childOccurrences = (
      result.memoryContent.match(/Child content/g) || []
    ).length;
    expect(parentOccurrences).toBe(1);
    expect(childOccurrences).toBe(1);
  });

  describe('QWEN.local.md (project-local context file)', () => {
    // The local-context-file slot is anchored at `<projectRoot>/.qwen/`, where
    // projectRoot is the nearest ancestor containing a `.git` directory OR a
    // `.git` file (the latter is how git worktrees and submodules are marked).
    // Most tests in this block use the directory form; a few below cover the
    // file form and the no-project-root case explicitly.
    beforeEach(async () => {
      await createEmptyDir(path.join(projectRoot, '.git'));
    });

    it('loads .qwen/QWEN.local.md from project root when present', async () => {
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local context content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, localFile)} ---\nlocal context content`,
      );
    });

    it('notifies when QWEN.local.md is loaded', async () => {
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, LOCAL_CONTEXT_FILENAME),
        'local context content',
      );
      const notifications: InstructionsLoadedNotification[] = [];

      await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        {
          onInstructionsLoaded: (notification) => {
            notifications.push(notification);
          },
        },
      );

      expect(notifications).toEqual(
        expect.arrayContaining([
          {
            filePath: localFile,
            memoryType: 'local',
            loadReason: 'session_start',
          },
        ]),
      );
    });

    it('orders QWEN.local.md after the project-root QWEN.md', async () => {
      const projectFile = await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'shared project context',
      );
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local override',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(2);
      const projectIdx = result.memoryContent.indexOf(
        path.relative(cwd, projectFile),
      );
      const localIdx = result.memoryContent.indexOf(
        path.relative(cwd, localFile),
      );
      expect(projectIdx).toBeGreaterThanOrEqual(0);
      expect(localIdx).toBeGreaterThan(projectIdx);
    });

    it('orders QWEN.local.md after upward-traversed CWD QWEN.md', async () => {
      const projectFile = await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'project root memory',
      );
      const cwdFile = await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'cwd memory',
      );
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local memory',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(3);
      const projectIdx = result.memoryContent.indexOf(
        path.relative(cwd, projectFile),
      );
      const cwdIdx = result.memoryContent.indexOf(path.relative(cwd, cwdFile));
      const localIdx = result.memoryContent.indexOf(
        path.relative(cwd, localFile),
      );
      expect(projectIdx).toBeGreaterThanOrEqual(0);
      expect(cwdIdx).toBeGreaterThan(projectIdx);
      expect(localIdx).toBeGreaterThan(cwdIdx);
    });

    it('silently ignores absent .qwen/QWEN.local.md', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'project content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain('project content');
      expect(result.memoryContent).not.toContain('QWEN.local.md');
    });

    it('does not load QWEN.local.md from untrusted workspaces', async () => {
      await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local content',
      );

      const { fileCount, memoryContent } = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        false, // untrusted
      );

      expect(fileCount).toBe(0);
      expect(memoryContent).not.toContain('local content');
    });

    it('does not load QWEN.local.md in explicit-only mode', async () => {
      await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        { explicitOnly: true },
      );

      expect(result.fileCount).toBe(0);
      expect(result.memoryContent).not.toContain('local content');
    });

    it('does not search .qwen/QWEN.local.md in CWD subdirectories', async () => {
      // A `.qwen/QWEN.local.md` placed inside a nested directory (not the
      // project root) must NOT be picked up — the slot is single, fixed,
      // and lives at <projectRoot>/.qwen/QWEN.local.md.
      await createTestFile(
        path.join(cwd, QWEN_DIR, 'QWEN.local.md'),
        'misplaced local content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(0);
      expect(result.memoryContent).not.toContain('misplaced local content');
    });

    it('loads QWEN.local.md even when no project QWEN.md exists', async () => {
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'standalone local',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, localFile)} ---\nstandalone local`,
      );
    });

    it('loads QWEN.local.md when project root is marked by a .git FILE (worktree / submodule layout)', async () => {
      // Git worktrees and submodules mark the repo root with a `.git` file
      // (containing `gitdir: <path>`), not a `.git` directory. The loader
      // must treat that as a valid project root, otherwise `<cwd>` is used
      // as a silent fallback and the documented project-root slot never
      // loads. Replace the directory created by beforeEach with a file.
      await fsPromises.rm(path.join(projectRoot, '.git'), {
        recursive: true,
        force: true,
      });
      await fsPromises.writeFile(
        path.join(projectRoot, '.git'),
        'gitdir: /elsewhere/worktrees/feature/.git\n',
      );

      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'worktree local',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, localFile)} ---\nworktree local`,
      );
    });

    it('skips QWEN.local.md when no project root can be found (no .git ancestor)', async () => {
      // Without a project root, falling back to cwd would silently turn the
      // single fixed slot into a per-cwd file — opposite of the design.
      // Pin the "skip" behavior so a future regression doesn't reintroduce
      // the fallback.
      await fsPromises.rm(path.join(projectRoot, '.git'), {
        recursive: true,
        force: true,
      });

      await createTestFile(
        path.join(cwd, QWEN_DIR, 'QWEN.local.md'),
        'cwd-anchored local that must not load',
      );
      await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'projectRoot-anchored local that must not load either',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(0);
      expect(result.memoryContent).not.toContain(
        'cwd-anchored local that must not load',
      );
      expect(result.memoryContent).not.toContain(
        'projectRoot-anchored local that must not load either',
      );
    });

    it('skips QWEN.local.md when cwd === homedir without .git (avoids global-dir collision)', async () => {
      // When cwd is the home directory and there is no `.git` there, the
      // would-be slot path resolves to `<homedir>/.qwen/QWEN.local.md` —
      // i.e. inside the GLOBAL Qwen dir. Loading that as a project-local
      // override is wrong: there is no project. Pin the "skip" behavior.
      await fsPromises.rm(path.join(projectRoot, '.git'), {
        recursive: true,
        force: true,
      });
      await createTestFile(
        path.join(homedir, QWEN_DIR, 'QWEN.local.md'),
        'do not promote this to project-local',
      );

      const result = await loadServerHierarchicalMemory(
        homedir, // cwd === homedir
        [],
        new FileDiscoveryService(homedir),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      // Allowed: global QWEN.md / AGENTS.md in ~/.qwen/ may still load via
      // the existing global-discovery path. The assertion here is narrow —
      // the LOCAL slot specifically must not have been loaded.
      expect(result.memoryContent).not.toContain(
        'do not promote this to project-local',
      );
    });

    it('dedupes when an extension registers the local slot path explicitly', async () => {
      // The hierarchical scan iterates `getAllMemoryFilenames()`
      // (QWEN.md / AGENTS.md) and never produces a `QWEN.local.md` path,
      // so the dedup guard in the slot loader looks unreachable in
      // production paths. It IS reachable, though, via
      // `extensionContextFilePaths`: an extension may register the slot
      // path explicitly, in which case the hierarchical scan picks it up
      // via the extension-paths append. The dedup guard prevents the
      // slot loader from then appending the same file a second time
      // (double content + inflated fileCount). Pin that behavior.
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'slot content only once',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [localFile], // extension explicitly registers the slot path
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      const occurrences = (
        result.memoryContent.match(/slot content only once/g) ?? []
      ).length;
      expect(occurrences).toBe(1);
    });
  });

  describe('symlink aliases of the same physical file (#9597)', () => {
    it('loads a context file once when a workspace-level file is a symlink to an ancestor file', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'shared symlink marker content',
      );
      await fsPromises.symlink(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.contextFilePaths).toHaveLength(1);
      const occurrences = (
        result.memoryContent.match(/shared symlink marker content/g) ?? []
      ).length;
      expect(occurrences).toBe(1);
    });

    it('keeps two context blocks for distinct physical files with identical content', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'identical content in two physical files',
      );
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'identical content in two physical files',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(2);
      const occurrences = (
        result.memoryContent.match(
          /identical content in two physical files/g,
        ) ?? []
      ).length;
      expect(occurrences).toBe(2);
    });

    it('still loads through a symlink when the target is outside the project-root scan boundary', async () => {
      // A .git marker makes cwd the project root, so the upward scan stops
      // there and never reaches testRootDir. The outside file can
      // then only be loaded through the workspace symlink.
      await createEmptyDir(path.join(cwd, '.git'));
      await createTestFile(
        path.join(testRootDir, DEFAULT_CONTEXT_FILENAME),
        'outside scan boundary marker',
      );
      await fsPromises.symlink(
        path.join(testRootDir, DEFAULT_CONTEXT_FILENAME),
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(cwd),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain('outside scan boundary marker');
    });

    it('does not duplicate relative @imports of a file loaded through a symlink alias', async () => {
      // The import target resolves from both directories, so while the parent
      // file is loaded twice (once per lexical alias) its @import content is
      // attached twice as well.
      await createTestFile(
        path.join(projectRoot, 'shared.md'),
        'imported-once marker',
      );
      await createTestFile(path.join(cwd, 'shared.md'), 'imported-once marker');
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        '@shared.md',
      );
      await fsPromises.symlink(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      const occurrences = (
        result.memoryContent.match(/imported-once marker/g) ?? []
      ).length;
      expect(occurrences).toBe(1);
    });
  });

  describe('imports of sibling top-level context files (#15679)', () => {
    it.each(['tree', 'flat'] as const)(
      'does not duplicate AGENTS.md imported by CLAUDE.md in %s format',
      async (importFormat) => {
        setMemoryFilename([AGENT_CONTEXT_FILENAME, 'CLAUDE.md']);
        const agentsFile = await createTestFile(
          path.join(cwd, AGENT_CONTEXT_FILENAME),
          'sibling-agents-canary',
        );
        await createTestFile(path.join(cwd, 'CLAUDE.md'), '@AGENTS.md');
        const onInstructionsLoaded = vi.fn();

        const result = await loadServerHierarchicalMemory(
          cwd,
          [],
          new FileDiscoveryService(projectRoot),
          [],
          DEFAULT_FOLDER_TRUST,
          importFormat,
          [],
          { onInstructionsLoaded },
        );

        expect(result.fileCount).toBe(2);
        expect(result.contextFilePaths).toContain(AGENT_CONTEXT_FILENAME);
        expect(
          result.memoryContent.match(/sibling-agents-canary/g) ?? [],
        ).toHaveLength(1);
        expect(onInstructionsLoaded).not.toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: agentsFile,
            loadReason: 'include',
          }),
        );
        expect(onInstructionsLoaded).toHaveBeenCalledWith({
          filePath: agentsFile,
          memoryType: 'project',
          loadReason: 'session_start',
        });
        if (importFormat === 'tree') {
          expect(result.memoryContent).toContain(
            '<!-- File already processed: AGENTS.md -->',
          );
        }
      },
    );

    it.each(['tree', 'flat'] as const)(
      'does not duplicate AGENTS.md imported via a symlink by CLAUDE.md in %s format',
      async (importFormat) => {
        setMemoryFilename([AGENT_CONTEXT_FILENAME, 'CLAUDE.md']);
        await createTestFile(
          path.join(cwd, AGENT_CONTEXT_FILENAME),
          'symlink-agents-canary',
        );
        await createEmptyDir(path.join(cwd, 'docs'));
        await fsPromises.symlink(
          path.join('..', AGENT_CONTEXT_FILENAME),
          path.join(cwd, 'docs', 'agents-link.md'),
        );
        await createTestFile(
          path.join(cwd, 'CLAUDE.md'),
          '@docs/agents-link.md',
        );

        const result = await loadServerHierarchicalMemory(
          cwd,
          [],
          new FileDiscoveryService(projectRoot),
          [],
          DEFAULT_FOLDER_TRUST,
          importFormat,
        );

        expect(result.fileCount).toBe(2);
        expect(result.contextFilePaths).toContain(AGENT_CONTEXT_FILENAME);
        expect(
          result.memoryContent.match(/symlink-agents-canary/g) ?? [],
        ).toHaveLength(1);
      },
    );

    it('does not duplicate AGENTS.md imported by QWEN.md with default filenames', async () => {
      setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
      await createTestFile(
        path.join(cwd, AGENT_CONTEXT_FILENAME),
        'default-agents-canary',
      );
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        '@AGENTS.md',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(2);
      expect(result.contextFilePaths).toContain(AGENT_CONTEXT_FILENAME);
      expect(
        result.memoryContent.match(/default-agents-canary/g) ?? [],
      ).toHaveLength(1);
    });
  });

  describe('opt-in extension context path redaction', () => {
    it('enables isExtensionPathRedactionEnabled only for "1" or "true"', () => {
      expect(isExtensionPathRedactionEnabled({})).toBe(false);
      expect(
        isExtensionPathRedactionEnabled({
          QWEN_CODE_REDACT_EXTENSION_PATHS: '0',
        }),
      ).toBe(false);
      expect(
        isExtensionPathRedactionEnabled({
          QWEN_CODE_REDACT_EXTENSION_PATHS: 'false',
        }),
      ).toBe(false);
      expect(
        isExtensionPathRedactionEnabled({
          QWEN_CODE_REDACT_EXTENSION_PATHS: 'yes',
        }),
      ).toBe(false);
      expect(
        isExtensionPathRedactionEnabled({
          QWEN_CODE_REDACT_EXTENSION_PATHS: '1',
        }),
      ).toBe(true);
      expect(
        isExtensionPathRedactionEnabled({
          QWEN_CODE_REDACT_EXTENSION_PATHS: ' TRUE ',
        }),
      ).toBe(true);
    });

    it('keeps original extension paths when redaction is off and redacts only extension paths when on', async () => {
      const projectFile = await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'Project memory content',
      );
      const extensionFile = await createTestFile(
        path.join(
          testRootDir,
          'extension-versions',
          'acme-ext',
          '1.0.6-de4b2c5a',
          DEFAULT_CONTEXT_FILENAME,
        ),
        'Extension memory content',
      );

      // Redaction OFF: exact existing behavior.
      const unredactedNotifications: InstructionsLoadedNotification[] = [];
      const unredacted = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [extensionFile],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        {
          onInstructionsLoaded: (notification) => {
            unredactedNotifications.push(notification);
          },
        },
      );

      expect(unredacted.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, extensionFile)} ---`,
      );
      expect(unredacted.contextFilePaths).toEqual([
        path.relative(cwd, projectFile),
        path.relative(cwd, extensionFile),
      ]);
      expect(unredactedNotifications).toContainEqual({
        filePath: extensionFile,
        memoryType: 'extension',
        loadReason: 'session_start',
      });

      // Redaction ON: extension host path & version slot are hidden; project file is untouched.
      const redactedDisplayPaths = buildRedactedExtensionDisplayPaths([
        { name: 'acme-ext', contextFiles: [extensionFile] },
      ]);
      const redactedNotifications: InstructionsLoadedNotification[] = [];
      const redacted = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [extensionFile],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        {
          redactedDisplayPaths,
          onInstructionsLoaded: (notification) => {
            redactedNotifications.push(notification);
          },
        },
      );

      expect(redacted.fileCount).toBe(2);
      expect(redacted.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, projectFile)} ---\nProject memory content\n--- End of Context from: ${path.relative(cwd, projectFile)} ---`,
      );
      expect(redacted.memoryContent).toContain(
        '--- Context from: extension:acme-ext ---\nExtension memory content\n--- End of Context from: extension:acme-ext ---',
      );
      expect(redacted.memoryContent).not.toContain('1.0.6-de4b2c5a');
      expect(redacted.memoryContent).not.toContain('extension-versions');
      expect(redacted.contextFilePaths).toEqual([
        path.relative(cwd, projectFile),
        'extension:acme-ext',
      ]);
      expect(redactedNotifications).toContainEqual({
        filePath: projectFile,
        memoryType: 'project',
        loadReason: 'session_start',
      });
      expect(redactedNotifications).toContainEqual({
        filePath: 'extension:acme-ext',
        memoryType: 'extension',
        loadReason: 'session_start',
      });
    });

    it('appends basename only when an extension declares multiple context files', async () => {
      const slotDir = path.join(
        testRootDir,
        'extension-versions',
        'multi-ext',
        '2.1.0-deadbeef',
      );
      const firstFile = await createTestFile(
        path.join(slotDir, DEFAULT_CONTEXT_FILENAME),
        'First context',
      );
      const secondFile = await createTestFile(
        path.join(slotDir, 'extra.md'),
        'Second context',
      );

      const redactedDisplayPaths = buildRedactedExtensionDisplayPaths([
        { name: 'multi-ext', contextFiles: [firstFile, secondFile] },
      ]);

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [firstFile, secondFile],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        { redactedDisplayPaths },
      );

      expect(result.memoryContent).toContain(
        '--- Context from: extension:multi-ext/QWEN.md ---\nFirst context\n--- End of Context from: extension:multi-ext/QWEN.md ---',
      );
      expect(result.memoryContent).toContain(
        '--- Context from: extension:multi-ext/extra.md ---\nSecond context\n--- End of Context from: extension:multi-ext/extra.md ---',
      );
      expect(result.memoryContent).not.toContain('2.1.0-deadbeef');
      expect(result.contextFilePaths).toEqual([
        'extension:multi-ext/QWEN.md',
        'extension:multi-ext/extra.md',
      ]);
    });

    it.each(['tree', 'flat'] as const)(
      'expands @imports inside redacted extension context files without leaking host paths (%s format)',
      async (importFormat) => {
        const slotDir = path.join(
          testRootDir,
          'extension-versions',
          'import-ext',
          '1.0.6-de4b2c5a',
        );
        await createTestFile(
          path.join(slotDir, 'sub', 'helper.md'),
          'Imported helper guidance',
        );
        const extensionFile = await createTestFile(
          path.join(slotDir, DEFAULT_CONTEXT_FILENAME),
          'Main guidance\n@./sub/helper.md',
        );

        const redactedDisplayPaths = buildRedactedExtensionDisplayPaths([
          { name: 'import-ext', contextFiles: [extensionFile] },
        ]);
        const notifications: InstructionsLoadedNotification[] = [];

        const result = await loadServerHierarchicalMemory(
          cwd,
          [],
          new FileDiscoveryService(projectRoot),
          [extensionFile],
          DEFAULT_FOLDER_TRUST,
          importFormat,
          [],
          {
            redactedDisplayPaths,
            onInstructionsLoaded: (notification) => {
              notifications.push(notification);
            },
          },
        );

        expect(result.memoryContent).toContain('Main guidance');
        expect(result.memoryContent).toContain('Imported helper guidance');
        expect(result.memoryContent).toContain(
          '--- Context from: extension:import-ext ---',
        );
        expect(result.memoryContent).not.toContain('1.0.6-de4b2c5a');
        expect(result.memoryContent).not.toContain(slotDir);
        expect(result.contextFilePaths).toEqual(['extension:import-ext']);
        expect(notifications).toContainEqual({
          filePath: 'extension:import-ext',
          memoryType: 'extension',
          loadReason: 'session_start',
        });
        expect(notifications).toContainEqual({
          filePath: 'extension:import-ext/sub/helper.md',
          memoryType: 'extension',
          loadReason: 'include',
          triggerFilePath: 'extension:import-ext',
          parentFilePath: 'extension:import-ext',
        });
      },
    );

    it.each(['tree', 'flat'] as const)(
      'redacts ../ sibling @imports inside extension root when redactedExtensionRoots is provided (%s format)',
      async (importFormat) => {
        const slotDir = path.join(
          testRootDir,
          'extension-versions',
          'sibling-ext',
          '3.0.1-feedface',
        );
        await createTestFile(
          path.join(slotDir, 'shared', 'helper.md'),
          'Sibling helper guidance',
        );
        const extensionFile = await createTestFile(
          path.join(slotDir, 'docs', DEFAULT_CONTEXT_FILENAME),
          'Docs guidance\n@../shared/helper.md',
        );

        const sources = [
          {
            name: 'sibling-ext',
            path: slotDir,
            contextFiles: [extensionFile],
          },
        ];
        const redactedDisplayPaths =
          buildRedactedExtensionDisplayPaths(sources);
        const redactedExtensionRoots = buildRedactedExtensionRoots(sources);
        const notifications: InstructionsLoadedNotification[] = [];

        const result = await loadServerHierarchicalMemory(
          cwd,
          [],
          new FileDiscoveryService(projectRoot),
          [extensionFile],
          DEFAULT_FOLDER_TRUST,
          importFormat,
          [],
          {
            redactedDisplayPaths,
            redactedExtensionRoots,
            onInstructionsLoaded: (notification) => {
              notifications.push(notification);
            },
          },
        );

        expect(result.memoryContent).toContain('Docs guidance');
        expect(result.memoryContent).toContain('Sibling helper guidance');
        expect(result.memoryContent).not.toContain('3.0.1-feedface');
        expect(result.memoryContent).not.toContain(slotDir);
        if (importFormat === 'flat') {
          expect(result.memoryContent).toContain(
            '--- File: extension:sibling-ext/shared/helper.md ---',
          );
        }
        expect(notifications).toContainEqual({
          filePath: 'extension:sibling-ext/shared/helper.md',
          memoryType: 'extension',
          loadReason: 'include',
          triggerFilePath: 'extension:sibling-ext',
          parentFilePath: 'extension:sibling-ext',
        });
      },
    );

    it('redacts tree-mode @import failures (EISDIR) and absolute import paths without leaking host paths', async () => {
      const slotDir = path.join(
        testRootDir,
        'extension-versions',
        'tree-leak-ext',
        '4.2.0-1234abcd',
      );
      const nestedDir = path.join(slotDir, 'nested-dir');
      await fsPromises.mkdir(nestedDir, { recursive: true });
      const absHelper = await createTestFile(
        path.join(slotDir, 'shared', 'abs-helper.md'),
        'Absolute helper content',
      );
      const canTestEacces =
        process.platform !== 'win32' && process.getuid?.() !== 0;
      const unreadableFile = canTestEacces
        ? await createTestFile(
            path.join(slotDir, 'unreadable.md'),
            'Secret unreadable content',
          )
        : undefined;
      if (unreadableFile) {
        await fsPromises.chmod(unreadableFile, 0o000);
      }
      const extensionFile = await createTestFile(
        path.join(slotDir, DEFAULT_CONTEXT_FILENAME),
        [
          'Main content',
          '@./nested-dir',
          `@${nestedDir}`,
          `@${absHelper}`,
          ...(unreadableFile ? ['@./unreadable.md'] : []),
        ].join('\n'),
      );

      const sources = [
        {
          name: 'tree-leak-ext',
          path: slotDir,
          contextFiles: [extensionFile],
        },
      ];
      const redactedDisplayPaths = buildRedactedExtensionDisplayPaths(sources);
      const redactedExtensionRoots = buildRedactedExtensionRoots(sources);

      try {
        const result = await loadServerHierarchicalMemory(
          cwd,
          [],
          new FileDiscoveryService(projectRoot),
          [extensionFile],
          DEFAULT_FOLDER_TRUST,
          'tree',
          [],
          {
            redactedDisplayPaths,
            redactedExtensionRoots,
          },
        );

        expect(result.memoryContent).toContain('Absolute helper content');
        expect(result.memoryContent).toContain(
          '<!-- Imported from: extension:tree-leak-ext/shared/abs-helper.md -->',
        );
        expect(result.memoryContent).toContain(
          '<!-- End of import from: extension:tree-leak-ext/shared/abs-helper.md -->',
        );
        expect(result.memoryContent).toContain(
          '<!-- Import failed: ./nested-dir - EISDIR -->',
        );
        expect(result.memoryContent).toContain(
          '<!-- Import failed: extension:tree-leak-ext/nested-dir - EISDIR -->',
        );
        if (unreadableFile) {
          expect(result.memoryContent).toContain(
            '<!-- Import failed: ./unreadable.md - EACCES -->',
          );
        }
        expect(result.memoryContent).not.toContain('4.2.0-1234abcd');
        expect(result.memoryContent).not.toContain(slotDir);
      } finally {
        if (unreadableFile) {
          await fsPromises.chmod(unreadableFile, 0o644);
        }
      }
    });

    it('assigns distinct root-relative POSIX labels when multiple extension context files share a basename', async () => {
      const slotDir = path.join(
        testRootDir,
        'extension-versions',
        'dup-name-ext',
        '1.0.0-abcd1234',
      );
      const fileA = await createTestFile(
        path.join(slotDir, 'a', DEFAULT_CONTEXT_FILENAME),
        'Context A',
      );
      const fileB = await createTestFile(
        path.join(slotDir, 'b', DEFAULT_CONTEXT_FILENAME),
        'Context B',
      );

      const sources = [
        {
          name: 'dup-name-ext',
          path: slotDir,
          contextFiles: [fileA, fileB],
        },
      ];
      const redactedDisplayPaths = buildRedactedExtensionDisplayPaths(sources);
      const redactedExtensionRoots = buildRedactedExtensionRoots(sources);

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [fileA, fileB],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        { redactedDisplayPaths, redactedExtensionRoots },
      );

      expect(result.memoryContent).toContain(
        '--- Context from: extension:dup-name-ext/a/QWEN.md ---\nContext A\n--- End of Context from: extension:dup-name-ext/a/QWEN.md ---',
      );
      expect(result.memoryContent).toContain(
        '--- Context from: extension:dup-name-ext/b/QWEN.md ---\nContext B\n--- End of Context from: extension:dup-name-ext/b/QWEN.md ---',
      );
      expect(result.contextFilePaths).toEqual([
        'extension:dup-name-ext/a/QWEN.md',
        'extension:dup-name-ext/b/QWEN.md',
      ]);
      expect(result.memoryContent).not.toContain('1.0.0-abcd1234');
      expect(result.memoryContent).not.toContain(slotDir);
    });
  });
});

describe('formatContextFileDisplayPath', () => {
  // Fixtures share one volume (os.tmpdir()) so `..` relationships hold on
  // every platform; POSIX literals like '/proj' behave differently under
  // path.win32 and would fail the Windows merge-queue gate.
  const root = os.tmpdir();
  const proj = path.join(root, 'proj');
  const other = path.join(root, 'other');
  const home = path.join(root, 'u');
  const siblingHome = path.join(root, 'u2');

  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue(home);
  });

  it('returns CWD-relative paths for files inside the CWD tree', () => {
    expect(formatContextFileDisplayPath(path.join(proj, 'QWEN.md'), proj)).toBe(
      'QWEN.md',
    );
    expect(
      formatContextFileDisplayPath(path.join(proj, 'sub', 'QWEN.md'), proj),
    ).toBe(path.join('sub', 'QWEN.md'));
  });

  it('shortens home-dir files outside the CWD tree to ~ paths', () => {
    expect(
      formatContextFileDisplayPath(path.join(home, '.qwen', 'QWEN.md'), proj),
    ).toBe(path.join('~', '.qwen', 'QWEN.md'));
  });

  it('prefers CWD-relative paths for projects under the home dir', () => {
    const projUnderHome = path.join(home, 'proj');
    expect(
      formatContextFileDisplayPath(
        path.join(projUnderHome, 'QWEN.md'),
        projUnderHome,
      ),
    ).toBe('QWEN.md');
  });

  it('keeps CWD-relative paths for directories with leading-dot names', () => {
    // '..cfg' merely starts with two dots; it is not a real '..' segment, so
    // the file is inside the CWD tree and must not be tildeified.
    const projUnderHome = path.join(home, 'proj2');
    expect(
      formatContextFileDisplayPath(
        path.join(projUnderHome, '..cfg', 'QWEN.md'),
        projUnderHome,
      ),
    ).toBe(path.join('..cfg', 'QWEN.md'));
  });

  it('does not tildeify sibling directories sharing the home prefix', () => {
    const file = path.join(siblingHome, 'proj', 'QWEN.md');
    expect(formatContextFileDisplayPath(file, proj)).toBe(
      path.relative(proj, file),
    );
  });

  it('keeps relative paths for files outside both CWD and home', () => {
    const file = path.join(other, 'QWEN.md');
    expect(formatContextFileDisplayPath(file, proj)).toBe(
      path.relative(proj, file),
    );
  });

  it('passes through non-absolute paths unchanged', () => {
    expect(formatContextFileDisplayPath('QWEN.md', proj)).toBe('QWEN.md');
  });

  it('strips ANSI escapes and control characters from display paths', () => {
    // stripVTControlCharacters matches ESC[2Jb…\x07 as one BEL-terminated
    // sequence, swallowing 'b' with the BEL; a bare BEL would survive it,
    // which is why this fixture pairs the two to exercise that pass.
    expect(
      formatContextFileDisplayPath(
        path.join(proj, 'a\u001b[2Jb\u0007.md'),
        proj,
      ),
    ).toBe('a.md');
  });

  it('uses and sanitizes a matching redacted display label', () => {
    const extFile = path.join(other, 'ext-slot', 'QWEN.md');
    const redacted = new Map([
      [extFile, 'extension:safe\u001b[31m-ext\u0007\n'],
    ]);

    expect(formatContextFileDisplayPath(extFile, proj, home, redacted)).toBe(
      'extension:safe-ext',
    );
    expect(
      formatContextFileDisplayPath(
        path.join(proj, 'QWEN.md'),
        proj,
        home,
        redacted,
      ),
    ).toBe('QWEN.md');
  });
});
