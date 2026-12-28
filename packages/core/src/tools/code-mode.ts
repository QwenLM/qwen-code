/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import {
  CODE_MODE_MAX_MEDIA_BYTES,
  CODE_MODE_MAX_MEDIA_ITEMS,
} from '../code-mode/protocol.js';
import type { AnyDeclarativeTool } from './tools.js';
import { ToolNames } from './tool-names.js';

export type ToolExposure =
  | 'exec'
  | 'direct-only'
  | 'code-mode-callable'
  | 'hidden';

export type ToolExecutionMode = 'direct' | 'code_mode' | 'repl';

// Both JavaScript modes expose ordinary tools through exec.
export const ToolMode = {
  Direct: 'direct',
  CodeModeOnly: 'code_mode_only',
} as const;

export type ToolMode = (typeof ToolMode)[keyof typeof ToolMode];

const HIDDEN_TOOLS = new Set<string>([
  ToolNames.TOOL_CALL,
  ToolNames.TOOL_SEARCH,
]);

const DIRECT_ONLY_TOOLS = new Set<string>([
  ToolNames.AGENT,
  ToolNames.ASK_USER_QUESTION,
  ToolNames.ASK_USER_QUESTION_ASYNC,
  ToolNames.WAIT_FOR_USER_INPUT,
  ToolNames.STRUCTURED_OUTPUT,
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.EXIT_PLAN_MODE,
  ToolNames.SEND_MESSAGE,
  ToolNames.ENTER_WORKTREE,
  ToolNames.EXIT_WORKTREE,
  ToolNames.CREATE_SUB_SESSION,
  ToolNames.LIST_SUB_SESSIONS,
  ToolNames.WAIT_SUB_SESSIONS,
  // Its confirmations are the user's consent to push and to run unattended.
  ToolNames.AUTOFIX_PR,
  'speak_to_user',
  'wait_threads',
]);

export function getToolExposure(name: string): ToolExposure {
  if (name === ToolNames.EXEC) return 'exec';
  if (HIDDEN_TOOLS.has(name)) return 'hidden';
  if (DIRECT_ONLY_TOOLS.has(name)) return 'direct-only';
  return 'code-mode-callable';
}

export function isCodeModeToolCallAllowed(
  name: string,
  source: 'model' | 'code_mode',
  allowedNames?: ReadonlySet<string>,
): boolean {
  const exposure = getToolExposure(name);
  return source === 'code_mode'
    ? exposure === 'code-mode-callable' &&
        (!allowedNames || allowedNames.has(name))
    : exposure === 'exec' || exposure === 'direct-only';
}

export interface CodeModeToolBinding {
  name: string;
  jsName: string;
  description: string;
  parametersJsonSchema: unknown;
  codeModeResultSignature?: string;
  codeModeResultKind?: AnyDeclarativeTool['codeModeResultKind'];
  mcpOutput?: { schema: unknown };
  deferred: boolean;
}

export interface CodeModeBindingPlan {
  bindings: CodeModeToolBinding[];
  collisions: Array<{
    jsName: string;
    kept: string;
    omitted: string;
  }>;
}

export function normalizeCodeModeToolName(name: string): string {
  const normalized = name.replace(/[^A-Za-z0-9_$]/g, '_');
  if (normalized.length === 0) return '_';
  return /^[A-Za-z_$]/.test(normalized) ? normalized : `_${normalized}`;
}

export function planCodeModeBindings(
  tools: AnyDeclarativeTool[],
  isDeferred: (name: string) => boolean,
  allowedNames?: ReadonlySet<string>,
): CodeModeBindingPlan {
  const bindings: CodeModeToolBinding[] = [];
  const collisions: CodeModeBindingPlan['collisions'] = [];
  const claimed = new Map<string, string>();
  const sorted = [...tools].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  for (const tool of sorted) {
    if (getToolExposure(tool.name) !== 'code-mode-callable') continue;
    if (allowedNames && !allowedNames.has(tool.name)) continue;
    const jsName = normalizeCodeModeToolName(tool.name);
    const kept = claimed.get(jsName);
    if (kept) {
      collisions.push({ jsName, kept, omitted: tool.name });
      continue;
    }
    claimed.set(jsName, tool.name);
    const schema = tool.schema;
    bindings.push({
      name: tool.name,
      jsName,
      description: schema.description ?? tool.description,
      parametersJsonSchema: schema.parametersJsonSchema,
      ...(tool.codeModeResultSignature && {
        codeModeResultSignature: tool.codeModeResultSignature,
      }),
      ...(tool.codeModeResultKind && {
        codeModeResultKind: tool.codeModeResultKind,
      }),
      ...('codeModeOutputSchema' in tool && {
        mcpOutput: { schema: tool.codeModeOutputSchema },
      }),
      deferred: isDeferred(tool.name),
    });
  }

  return { bindings, collisions };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function literal(value: unknown): string {
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

function schemaToType(
  schema: unknown,
  refs = { root: schema, remaining: 32, active: new Set<string>() },
): string {
  const node = asRecord(schema);
  if (!node) return 'unknown';

  const nested = (value: unknown) => schemaToType(value, refs);
  const { $ref, allOf, anyOf, oneOf, ...siblings } = node;
  if (typeof $ref === 'string' || [allOf, anyOf, oneOf].some(Array.isArray)) {
    const constraints = [nested(siblings)];
    if (
      typeof $ref === 'string' &&
      $ref.startsWith('#/') &&
      !refs.active.has($ref) &&
      refs.remaining-- > 0
    ) {
      let target = refs.root;
      for (const token of $ref.slice(2).split('/')) {
        const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
        const record = asRecord(target);
        target = record && Object.hasOwn(record, key) ? record[key] : undefined;
      }
      refs.active.add($ref);
      constraints.push(nested(target));
      refs.active.delete($ref);
    }
    if (Array.isArray(allOf)) constraints.push(...allOf.map(nested));
    for (const variants of [anyOf, oneOf]) {
      if (Array.isArray(variants))
        constraints.push(variants.map(nested).join(' | '));
    }
    const known = constraints.filter((value) => value && value !== 'unknown');
    return known.length > 1
      ? known.map((value) => `(${value})`).join(' & ')
      : (known[0] ?? 'unknown');
  }
  if (Array.isArray(node['enum'])) {
    return node['enum'].map(literal).join(' | ') || 'unknown';
  }
  if ('const' in node) return literal(node['const']);

  const type = node['type'];
  if (Array.isArray(type)) {
    return type.map((item) => nested({ ...node, type: item })).join(' | ');
  }
  if (type === 'string') return 'string';
  if (type === 'number' || type === 'integer') {
    const bounds: string[] = [];
    if (typeof node['minimum'] === 'number') {
      bounds.push(`min ${node['minimum']}`);
    }
    if (typeof node['maximum'] === 'number') {
      bounds.push(`max ${node['maximum']}`);
    }
    return bounds.length > 0 ? `number /* ${bounds.join(', ')} */` : 'number';
  }
  if (type === 'boolean') return 'boolean';
  if (type === 'null') return 'null';
  if (type === 'array') return `Array<${nested(node['items'])}>`;
  if (type === 'object' || node['properties']) {
    const properties = asRecord(node['properties']) ?? {};
    const required = new Set(
      Array.isArray(node['required'])
        ? node['required'].filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
    );
    const fields = Object.keys(properties)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        (name) =>
          `${JSON.stringify(name)}${required.has(name) ? '' : '?'}: ${nested(properties[name])}`,
      );
    if (
      node['additionalProperties'] &&
      node['additionalProperties'] !== false
    ) {
      fields.push(`[key: string]: ${nested(node['additionalProperties'])}`);
    }
    return `{ ${fields.join('; ')} }`;
  }
  return 'unknown';
}

export function describeCodeModeBinding(binding: CodeModeToolBinding): string {
  const params = schemaToType(binding.parametersJsonSchema);
  let fields = binding.codeModeResultSignature ?? '';
  if (binding.mcpOutput) {
    fields = `structuredContent?: ${schemaToType(binding.mcpOutput.schema)}; truncated?: boolean`;
  } else if (binding.codeModeResultKind === 'paths') {
    fields = 'paths: string[]; truncated: boolean';
  } else if (binding.codeModeResultKind === 'entries') {
    fields =
      'entries: Array<{ name: string; isDirectory: boolean }>; truncated: boolean';
  } else if (binding.codeModeResultKind === 'matches') {
    fields =
      'matches: Array<{ path: string; line: number; text: string }>; truncated: boolean';
  } else if (binding.codeModeResultKind === 'shell') {
    fields =
      'exit_code?: number; signal?: number; task_id?: string; output_file?: string; status_file?: string; truncated?: boolean; notices?: string[]';
  }
  const result = fields
    ? `CodeModeToolResult & { ${fields} }`
    : 'CodeModeToolResult';
  return `tools.${binding.jsName}(args: ${params}): Promise<${result}>;`;
}

export function buildExecDescription(
  plan: CodeModeBindingPlan,
  persistent = false,
): string {
  const visibleBindings = plan.bindings.filter((binding) => !binding.deferred);
  const allTools = visibleBindings.map(
    ({ name, jsName, description, deferred }) => ({
      name,
      jsName,
      description,
      deferred,
    }),
  );
  const declarations = visibleBindings.map(describeCodeModeBinding).join('\n');
  const globExample =
    visibleBindings.some((binding) => binding.codeModeResultKind === 'paths') &&
    visibleBindings.some((binding) => binding.name === ToolNames.READ_FILE)
      ? "Pass a glob path directly to read_file, for example: { const files = await tools.glob({ pattern: '*.json' }); if (files.paths.length) text((await tools.read_file({ file_path: files.paths[0] })).output); } Check truncated before assuming a search is complete.\n\n"
      : '';
  const shellGuidance = visibleBindings.some(
    (binding) => binding.codeModeResultKind === 'shell',
  )
    ? 'For run_shell_command, output is the combined command output. Read exit_code for a completed process, including nonzero exits. Check notices for shell guidance, truncated and output_file for shortened output, and task_id and status_file for a background launch. Permissions, cancellation, timeouts and launch errors can reject the promise. For complete JSON output, use JSON.parse(result.output).\n\n'
    : '';

  const reuseExample =
    persistent &&
    visibleBindings.some(
      (binding) =>
        binding.name === ToolNames.READ_FILE &&
        binding.jsName === ToolNames.READ_FILE &&
        !binding.mcpOutput &&
        !binding.codeModeResultKind &&
        /(?:^|;)\s*rawText\??:\s*string\s*(?:;|$)/.test(
          binding.codeModeResultSignature ?? '',
        ),
    )
      ? `For files that fit in a few pages, you can reassemble complete lines. Each offset scans from the start of the file. For example, in one cell use {
  const pages = [];
  for (let offset = 0; offset !== undefined; ) {
    const file = await tools.read_file({ file_path: '/path/to/events.json', offset });
    if (file.rawText === undefined || (file.lastLineIncomplete && file.nextOffset === undefined)) {
      throw new Error('Cannot read the complete JSON file');
    }
    pages.push(file.rawText);
    offset = file.nextOffset;
  }
  var rows = JSON.parse(pages.join('\\n'));
  text(rows.length);
} In a later cell use text(rows.filter(row => row.level === 'error').length);\n\n`
      : '';

  return `Execute JavaScript in a ${persistent ? 'session-persistent' : 'fresh'} isolated runtime and wait for it to finish.

Use async/await and call registered tools through tools.<jsName>(args), using the exact JavaScript name documented for the tool. Calls use the same validation, permissions, approvals, hooks, telemetry, cancellation, concurrency, and output limits as direct tool calls. Batch independent searches and reads with await Promise.allSettled([...]) and inspect every result: emit fulfilled output with text(result.value.output) and rejected reasons with text(String(result.reason)). Safe calls run concurrently within the runtime limit; a rejected promise does not discard sibling results. Keep dependent actions, mutations, and approvals sequential. User cancellation still stops unfinished calls. Await every tool promise; unawaited calls are cancelled when the script finishes. The exec tool, direct control tools, tool_search, and tool_call are not callable through tools.

To discover a tool whose signature is missing, run a separate exec cell such as text(ALL_TOOLS.filter(t => /search/i.test(t.name + ' ' + t.description)).map(t => t.signature)). Inspect the matching entry's parametersJsonSchema for parameter descriptions and constraints. Use its jsName with tools[jsName](args) in the next cell. Repeat the lookup if the schema is missing after context compression.

Read the fields declared for each tool. Optional fields can be absent for a different result mode or when a hook or output limit shortens the receipt. Nested tool results stay in JavaScript values and are not automatically added to the exec response. Use text(value) to return text, image(value) or audio(value) to return media, and generatedImage(value) for the result of tools.image_gen(...). Only explicit helper calls are returned; ${persistent ? 'expression values' : 'bare return values'} and successful script completion produce no output. Read loaded skill instructions before taking dependent actions in a later exec call. A terminal update_goal result ends the script and prevents further tool calls. When Omni is enabled, uploaded media and its resource metadata use the native media transport.

Available globals:
- tools: all registered code-mode-callable tool functions permitted in this context, including deferred tools.
- ALL_TOOLS: metadata for every allowed function: { name, jsName, description, deferred, signature, parametersJsonSchema }.
- text(value): append bounded text output. Non-string values are JSON-stringified when possible.
- image(imageUrlOrItem: string | ImageContent): append an image from a base64 data URL or Qwen MCP ImageContent. To return a nested MCP image, emit available items with result.content?.forEach(image).
- audio(dataUrl: string): append audio from a base64 data URL with an audio MIME type.
- generatedImage(result: CodeModeToolResult): append the image and saved-path hint returned by Qwen's built-in image_gen tool, for example generatedImage(await tools.image_gen({ prompt: '...' })).
- setTimeout(callback: () => void, delayMs?: number): schedule a callback to run later and return a timeout id. Pending timeouts do not keep exec alive by themselves; await an explicit promise if you need to wait for one.
- clearTimeout(timeoutId?: number): cancel a timeout created by setTimeout.
- exit(): finish immediately.

Media helpers share a limit of ${CODE_MODE_MAX_MEDIA_ITEMS} items and ${CODE_MODE_MAX_MEDIA_BYTES / (1024 * 1024)} MiB of decoded base64 data per exec call.

There is no Node.js, process, require, filesystem, network, import, console, WebAssembly, or Atomics. Static and dynamic imports are unsupported. ${persistent ? 'Cells run sequentially in one global scope with top-level await. Variables, objects and functions persist across calls. Keep intermediate data in top-level bindings and print only what the next decision needs. Use a block for temporary const or let declarations in examples you may repeat. Update existing let bindings by assignment. For a retryable async function such as load(), use var result = await load(); if it fails, rerun that declaration with the same name. A failed top-level let or const initializer can leave its name unavailable for redeclaration. Use exit() for early completion; top-level return is a syntax error. Submit .reset as the entire cell to discard bindings. Cancellation, host loss or a session switch also clears the runtime.' : 'Every exec call gets a new runtime.'}

${reuseExample}${globExample}${shellGuidance}type ImageContent = { type: 'image'; data: string; mimeType: string };
type CodeModeToolResult = { callId: string; name: string; status: 'success'; output: string; content?: ImageContent[]; truncated?: boolean };
${declarations || '// Inspect ALL_TOOLS for callable tools.'}

Metadata for tools documented above:
${JSON.stringify(allTools)}`;
}

export function buildExecDeclaration(
  execTool: AnyDeclarativeTool,
  plan: CodeModeBindingPlan,
  persistent = false,
): FunctionDeclaration {
  return {
    ...execTool.schema,
    description: buildExecDescription(plan, persistent),
  };
}
