/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { RipGrepExecutionGuard } from '@qwen-code/qwen-code-core/tools/ripGrep.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { resolvePath } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  checkHostedGlobPattern,
  HOSTED_GLOB_TOO_COMPLEX,
} from './hosted-glob-pattern.js';

const escapes = (rel: string) =>
  rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

export interface ManagedGrepGuardContext {
  readonly signal: AbortSignal;
  readonly sessionId: string;
  readonly root: string;
  readonly ownsAnotherSessionDir?: (
    sessionId: string,
    realPath: string | readonly string[],
    ownDirectory: string,
  ) => Promise<boolean>;
  readonly siblingSessionDirsFor?: (
    sessionId: string,
    ownDirectory: string,
  ) => Promise<readonly string[] | undefined>;
  readonly realpathDeepestExisting: (candidate: string) => Promise<string>;
  readonly relativizeText: (text: string, directory: string) => string;
}

export async function prepareManagedGrep(
  tool: AnyDeclarativeTool,
  params: Record<string, unknown>,
  ctx: ManagedGrepGuardContext,
  runInContext: <T>(action: () => T) => T,
): Promise<
  | {
      readonly invocation: AnyToolInvocation;
      readonly verify: (result: ToolResult) => Promise<ToolResult>;
    }
  | undefined
> {
  const pattern = params['pattern'];
  if (
    typeof pattern !== 'string' ||
    !pattern.length ||
    pattern.length > 1000 ||
    pattern.includes('\0')
  ) {
    throw new Error(
      'Grep pattern must contain 1 to 1000 characters and no NUL.',
    );
  }
  if (typeof params['glob'] === 'string' && params['glob'].length > 0) {
    const raw = params['glob'];
    if (raw.length > 256)
      throw new Error('Grep glob must contain at most 256 characters.');
    if (
      [...raw].some((ch) => {
        const code = ch.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    )
      throw new Error(
        'Grep glob pattern must stay within the Session working directory.',
      );
    for (const c of raw.startsWith('!')
      ? [raw, raw.replace(/^!+/, '')]
      : [raw]) {
      if (!c) continue;
      const check = checkHostedGlobPattern(c);
      if (check === 'too-complex') throw new Error(HOSTED_GLOB_TOO_COMPLEX);
      if (check === 'escapes')
        throw new Error(
          'Grep glob pattern must stay within the Session working directory.',
        );
    }
  }

  const realRoot = await ctx.realpathDeepestExisting(ctx.root);
  const excludeGlobs: string[] = [];
  if (ctx.siblingSessionDirsFor) {
    const dirs = await ctx.siblingSessionDirsFor(ctx.sessionId, realRoot);
    if (dirs === undefined) return undefined;
    for (const dir of dirs) {
      const rel = path.relative(realRoot, dir);
      if (!rel || escapes(rel)) continue;
      const esc = rel
        .split(path.sep)
        .join('/')
        .replace(/[\\*?[\]{}]/g, '\\$&');
      excludeGlobs.push(`!/${esc}/**`, `!/${esc}`);
    }
  }

  const ownsSibling = ctx.ownsAnotherSessionDir;
  const guard: RipGrepExecutionGuard = {
    ...(excludeGlobs.length > 0 && { excludeGlobs }),
    ...(ownsSibling && {
      isExcludedPath: (p) => ownsSibling(ctx.sessionId, p, realRoot),
      hasExcludedPaths: (paths) => ownsSibling(ctx.sessionId, paths, realRoot),
    }),
  };

  let buildError: unknown;
  let invocation: AnyToolInvocation | undefined;
  try {
    const build = tool.build.bind(tool) as (
      input: Record<string, unknown>,
      g?: RipGrepExecutionGuard,
    ) => AnyToolInvocation;
    invocation = runInContext(() => build(params, guard));
  } catch (error) {
    buildError = error;
  }

  const requested =
    typeof params['path'] === 'string' ? params['path'].trim() : '';
  const resolved =
    requested === '' || requested === '.'
      ? ctx.root
      : resolvePath(ctx.root, requested);
  const realResolved = await ctx.realpathDeepestExisting(resolved);
  if (
    escapes(path.relative(realRoot, realResolved)) ||
    (await ctx.ownsAnotherSessionDir?.(ctx.sessionId, realResolved, realRoot))
  ) {
    throw new Error(
      `Path '${requested}' is not within the Session working directory.`,
    );
  }
  if (buildError !== undefined) throw buildError;

  return {
    invocation: invocation!,
    verify: async (result: ToolResult): Promise<ToolResult> => {
      ctx.signal.throwIfAborted();
      const liveRoot = await ctx.realpathDeepestExisting(ctx.root);
      const paths = result.collectedFilePaths ?? result.resultFilePaths;
      if (Array.isArray(paths) && paths.length > 0) {
        const unique = [
          ...new Set(paths.filter((p): p is string => typeof p === 'string')),
        ];
        const checked: string[] = [];
        for (let offset = 0; offset < unique.length; offset += 64) {
          ctx.signal.throwIfAborted();
          await Promise.all(
            unique.slice(offset, offset + 64).map(async (hit) => {
              const [realParent, realFile] = await Promise.all([
                ctx.realpathDeepestExisting(path.dirname(hit)),
                ctx.realpathDeepestExisting(hit),
              ]);
              const effective = path.join(realParent, path.basename(hit));
              if (
                escapes(path.relative(liveRoot, effective)) ||
                escapes(path.relative(liveRoot, realFile))
              )
                throw new Error(
                  'Grep results must stay within the Session working directory.',
                );
              checked.push(realFile);
              if (effective !== realFile) checked.push(effective);
            }),
          );
        }
        ctx.signal.throwIfAborted();
        if (
          checked.length > 0 &&
          (await ctx.ownsAnotherSessionDir?.(ctx.sessionId, checked, liveRoot))
        )
          throw new Error(
            'Grep results must stay within the Session working directory.',
          );
      }
      ctx.signal.throwIfAborted();
      const scrub = (text: string) =>
        ctx.relativizeText(ctx.relativizeText(text, liveRoot), ctx.root);
      return {
        ...result,
        ...(typeof result.llmContent === 'string' && {
          llmContent: scrub(result.llmContent),
        }),
        ...(typeof result.returnDisplay === 'string' && {
          returnDisplay: scrub(result.returnDisplay),
        }),
        ...(typeof result.error?.message === 'string' && {
          error: { ...result.error, message: scrub(result.error.message) },
        }),
      };
    },
  };
}
