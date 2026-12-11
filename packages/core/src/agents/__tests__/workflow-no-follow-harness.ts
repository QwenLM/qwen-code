/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import type { Config } from '../../config/config.js';
import type { WorkflowTask } from '../workflow-run-registry.js';

const { registerHooks } = nodeModule as unknown as {
  registerHooks(options: {
    resolve: (
      specifier: string,
      context: unknown,
      nextResolve: (specifier: string, context: unknown) => unknown,
    ) => unknown | Promise<unknown>;
    load: (
      url: string,
      context: { importAttributes: Record<string, string> },
      nextLoad: (url: string, context: unknown) => unknown,
    ) => unknown | Promise<unknown>;
  }): void;
};

export type FallbackInput = {
  kind: 'checkpoint' | 'snapshot' | 'prune' | 'list' | 'journal';
  file: string;
  runId: string;
  storageDir: string;
  newTask?: Omit<WorkflowTask, 'abortController' | 'perPhaseTokens'> & {
    perPhaseTokens: Array<[string | null, number]>;
  };
  inodeZero?: boolean;
  swapAfterLstat?: boolean;
};

export type FallbackResult = {
  value: unknown;
  isUndefined: boolean;
  lstatCount: number;
  readCount: number;
  closeCount: number;
  flags: Array<number | string>;
};

export async function runFallbackReader(
  input: Omit<FallbackInput, 'newTask'> & { newTask?: WorkflowTask },
): Promise<FallbackResult> {
  const { newTask, ...rest } = input;
  const serializedTask = newTask
    ? (() => {
        const { abortController, perPhaseTokens, ...serialized } = newTask;
        void abortController;
        return { ...serialized, perPhaseTokens: [...perPhaseTokens] };
      })()
    : undefined;

  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(import.meta.url),
      JSON.stringify({ ...rest, newTask: serializedTask }),
    ],
    {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: {
        PATH: process.env['PATH'],
        HOME: input.storageDir,
        QWEN_RUNTIME_DIR: path.join(input.storageDir, '.test-runtime'),
      },
    },
  );

  const line = stdout.trim().split('\n').at(-1);
  if (!line) throw new Error('fallback worker returned no result');
  return JSON.parse(line) as FallbackResult;
}

// The child cannot inherit another module graph or a previously compiled guard.
async function execute({
  kind,
  file,
  runId,
  storageDir,
  newTask,
  inodeZero,
  swapAfterLstat,
}: FallbackInput): Promise<void> {
  let flagOverrides = 0;
  const sourceFile = fileURLToPath(
    new URL('../../utils/no-follow-open.ts', import.meta.url),
  );
  const virtualUrl = pathToFileURL(
    `${sourceFile}.fallback-${process.pid}.mjs`,
  ).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!specifier.endsWith('/utils/no-follow-open.js')) {
        return nextResolve(specifier, context);
      }
      flagOverrides += 1;
      return { url: virtualUrl, shortCircuit: true };
    },
    load(url, context, nextLoad) {
      if (url !== virtualUrl) return nextLoad(url, context);
      const source = ts.transpileModule(fs.readFileSync(sourceFile, 'utf8'), {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
      }).outputText;
      const marker = 'return fs.constants?.O_NOFOLLOW;';
      const index = source.indexOf(marker);
      if (index < 0 || index !== source.lastIndexOf(marker)) {
        throw new Error('no-follow flag lookup has an unexpected shape');
      }
      return {
        format: 'module',
        shortCircuit: true,
        source: source.replace(marker, 'return undefined;'),
      };
    },
  });
  const fsPromises = fs.promises;
  const originalLstat = fsPromises.lstat.bind(fsPromises);
  const originalOpen = fsPromises.open.bind(fsPromises);
  let lstatCount = 0;
  let readCount = 0;
  let closeCount = 0;
  let swapped = false;
  let beforeInode: string | undefined;
  let openedInode: string | undefined;
  const flags: Array<number | string> = [];
  fsPromises.lstat = (async (...args: Parameters<typeof originalLstat>) => {
    const stats = await originalLstat(...args);
    if (
      String(args[0]) !== file &&
      !(kind === 'list' && path.dirname(String(args[0])) === storageDir)
    )
      return stats;
    lstatCount += 1;
    beforeInode ??= String(stats.ino);
    if (swapAfterLstat && args[1]?.bigint && !swapped) {
      const backup =
        kind === 'prune'
          ? path.join(storageDir, 'original.json')
          : file + '.original';
      await fsPromises.rename(file, backup);
      await fsPromises.copyFile(backup, file);
      if (kind === 'prune') {
        const future = new Date(Date.now() + 60_000);
        await fsPromises.utimes(file, future, future);
      }
      swapped = true;
    }
    if (inodeZero) {
      stats.ino = typeof stats.ino === 'bigint' ? 0n : 0;
      if (Number(stats.ino) !== 0) throw new Error('inode 0 not applied');
    }
    return stats;
  }) as typeof originalLstat;
  fsPromises.open = (async (...args: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...args);
    if (
      String(args[0]) !== file &&
      !(kind === 'list' && path.dirname(String(args[0])) === storageDir)
    )
      return handle;
    const openFlags = args[1];
    if (
      typeof openFlags !== 'string' ||
      openFlags === 'r' ||
      openFlags === 'rs'
    ) {
      flags.push(openFlags ?? 'r');
      const read = handle.readFile.bind(handle);
      handle.readFile = (async (...readArgs: Parameters<typeof read>) => {
        readCount += 1;
        return read(...readArgs);
      }) as typeof handle.readFile;
      const stat = handle.stat.bind(handle);
      handle.stat = (async (...statArgs: Parameters<typeof stat>) => {
        const stats = await stat(...statArgs);
        openedInode ??= String(stats.ino);
        if (inodeZero) stats.ino = typeof stats.ino === 'bigint' ? 0n : 0;
        return stats;
      }) as typeof handle.stat;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        closeCount += 1;
        return close();
      };
    }
    return handle;
  }) as typeof originalOpen;
  const config = {
    storage: {
      getWorkflowRunsDir: () => storageDir,
      getWorkflowRunSnapshotPath: (id: string) =>
        path.join(storageDir, id + '.json'),
      getWorkflowRunJournalPath: (id: string) =>
        path.join(storageDir, id, 'journal.jsonl'),
      getInlineWorkflowScriptPath: (id: string) =>
        path.join(storageDir, 'generated', 'inline', id + '.js'),
      getGeneratedWorkflowsDir: () => path.join(storageDir, 'generated'),
    },
  } as Config;
  let value: unknown;
  if (kind === 'journal') {
    const { WorkflowJournal } = await import('../runtime/workflow-journal.js');
    try {
      value = await new WorkflowJournal(
        file,
        path.dirname(file),
      ).retainReplayPrefix(new Set());
    } catch (error) {
      const failure = error as Error & {
        __wfRunFailure?: unknown;
        cause?: NodeJS.ErrnoException;
      };
      value = {
        name: failure.name,
        message: failure.message,
        causeCode: failure.cause?.code,
        wfRunFailure: failure.__wfRunFailure,
      };
    }
  } else if (kind === 'checkpoint') {
    const { readWorkflowCheckpoint } = await import(
      '../workflow-checkpoint.js'
    );
    value = await readWorkflowCheckpoint(config, runId);
  } else {
    const {
      listWorkflowSnapshotsInDirDetailed,
      readWorkflowSnapshot,
      writeWorkflowSnapshot,
    } = await import('../workflow-snapshot.js');
    value =
      kind === 'snapshot'
        ? await readWorkflowSnapshot(config, runId)
        : kind === 'list'
          ? await listWorkflowSnapshotsInDirDetailed(storageDir)
          : await writeWorkflowSnapshot(config, {
              ...newTask!,
              abortController: new AbortController(),
              perPhaseTokens: new Map(newTask!.perPhaseTokens),
            });
  }
  if (flagOverrides < 1) {
    throw new Error(`expected one helper override, got ${flagOverrides}`);
  }
  if (lstatCount < 1) throw new Error('fallback identity check not reached');
  if (swapAfterLstat && (!swapped || beforeInode === openedInode)) {
    throw new Error('fallback replacement did not change handle identity');
  }

  process.stdout.write(
    JSON.stringify({
      value: value ?? null,
      isUndefined: value === undefined,
      lstatCount,
      readCount,
      closeCount,
      flags,
    }) + '\n',
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await execute(JSON.parse(process.argv[2]!) as FallbackInput);
}
