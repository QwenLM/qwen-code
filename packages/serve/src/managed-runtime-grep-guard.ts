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
  if (typeof params['glob'] === 'string' && params['glob'].length > 0) {
    const raw = params['glob'];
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

  const guard: RipGrepExecutionGuard = {
    ...(excludeGlobs.length > 0 && { excludeGlobs }),
    ...(ctx.ownsAnotherSessionDir && {
      isExcludedPath: (p) =>
        ctx.ownsAnotherSessionDir!(ctx.sessionId, p, realRoot),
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
      const liveRoot = await ctx.realpathDeepestExisting(ctx.root);
      const paths = result.collectedFilePaths ?? result.resultFilePaths;
      if (Array.isArray(paths) && paths.length > 0) {
        const unique = [
          ...new Set(paths.filter((p): p is string => typeof p === 'string')),
        ];
        const checked = (
          await Promise.all(
            unique.map(async (hit) => {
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
              return effective === realFile
                ? [realFile]
                : [realFile, effective];
            }),
          )
        ).flat();
        if (
          checked.length > 0 &&
          (await ctx.ownsAnotherSessionDir?.(ctx.sessionId, checked, liveRoot))
        )
          throw new Error(
            'Grep results must stay within the Session working directory.',
          );
      }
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
