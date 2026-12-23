/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Type, type Tool } from '@google/genai';

vi.mock('../../utils/schemaConverter.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/schemaConverter.js')>();
  return {
    ...actual,
    convertSchema: vi.fn(actual.convertSchema),
    relaxSchemaForFunctionCalling: vi.fn(actual.relaxSchemaForFunctionCalling),
  };
});

import {
  convertLlmToolsToOpenAI,
  resetToolSchemaCacheForTesting,
} from './converter.js';
import {
  convertSchema,
  relaxSchemaForFunctionCalling,
  type SchemaComplianceMode,
} from '../../utils/schemaConverter.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';

const toolsOf = (...functionDeclarations: unknown[]) =>
  [{ functionDeclarations }] as Tool[];

function buildDiverseTools(): Tool[] {
  return toolsOf(
    {
      name: 'complex_mcp',
      description: 'Complex nested MCP schema',
      parametersJsonSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          items: {
            type: 'array',
            maxItems: 2500,
            uniqueItems: true,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', maxLength: 500 },
                note: { type: ['string', 'null'], maxLength: 5000 },
                status: { type: 'string', enum: ['open', 'done'] },
                retries: { type: 'integer', exclusiveMinimum: 0, default: 1 },
              },
              required: ['id', 'status'],
              additionalProperties: false,
            },
          },
          mode: { type: 'string', const: 'strict' },
        },
        required: ['items'],
        additionalProperties: false,
      },
    },
    {
      name: 'parameterless_mcp',
      description: 'Empty closed argument list',
      parametersJsonSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'open_object_mcp',
      description: 'Omitted additionalProperties for DashScope toggle',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          nested: {
            type: 'object',
            properties: { key: { type: 'string' } },
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'strict_all_required',
      description: 'Every property required keeps additionalProperties:false',
      parametersJsonSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'with_top_level_id',
      description: 'Top-level $id skips local grammar relaxation',
      parametersJsonSchema: {
        $id: 'https://qwen-code.test/tool-schema-reuse',
        type: 'object',
        properties: { text: { type: 'string', maxLength: 2048 } },
      },
    },
    {
      name: 'ref_cycle_mcp',
      description: 'JSON Schema $ref cycle is valid JSON',
      parametersJsonSchema: {
        type: 'object',
        $defs: {
          node: {
            type: 'object',
            properties: { next: { $ref: '#/$defs/node' } },
          },
        },
        properties: { root: { $ref: '#/$defs/node' } },
      },
    },
    {
      name: 'gemini_native',
      description: 'Gemini-style parameters',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, minLength: '1', maxLength: '4096' },
          limit: { type: Type.INTEGER, minimum: '1', maximum: '100' },
          nested: {
            type: Type.OBJECT,
            properties: { flag: { type: Type.BOOLEAN } },
          },
        },
        required: ['path'],
      },
    },
    {
      name: 'no_params',
      description: 'Tool without parameters',
    },
  );
}

describe('convertLlmToolsToOpenAI tool schema reuse', () => {
  beforeEach(() => {
    resetToolSchemaCacheForTesting();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reuses converted schemas across turns for both same-ref and cloned tool lists', async () => {
    const tools = buildDiverseTools();
    const compileStrictSpy = vi.spyOn(SchemaValidator, 'compileStrict');

    const first = await convertLlmToolsToOpenAI(tools, 'auto', false);
    const firstJson = JSON.stringify(first);

    // 7 tools carry schemas: 6 parametersJsonSchema (1 has $id -> skips compileStrict) + 1 Gemini parameters
    expect(compileStrictSpy).toHaveBeenCalledTimes(5);
    expect(convertSchema).toHaveBeenCalledTimes(7);
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(7);

    // 25 subsequent turns with same references
    for (let turn = 0; turn < 25; turn++) {
      const next = await convertLlmToolsToOpenAI(tools, 'auto', false);
      expect(JSON.stringify(next)).toBe(firstJson);
    }

    // 10 subsequent turns with freshly cloned tool declarations
    for (let turn = 0; turn < 10; turn++) {
      const next = await convertLlmToolsToOpenAI(
        structuredClone(tools),
        'auto',
        false,
      );
      expect(JSON.stringify(next)).toBe(firstJson);
    }

    expect(compileStrictSpy).toHaveBeenCalledTimes(5);
    expect(convertSchema).toHaveBeenCalledTimes(7);
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(7);
  });

  it('invalidates immediately when an MCP tool under the same name updates its schema', async () => {
    const compileStrictSpy = vi.spyOn(SchemaValidator, 'compileStrict');
    const v1Schema = {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    };

    const first = await convertLlmToolsToOpenAI(
      toolsOf({
        name: 'mcp_search',
        description: 'Search v1',
        parametersJsonSchema: v1Schema,
      }),
    );
    expect(first[0]?.function.parameters).toEqual({
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    });
    expect(compileStrictSpy).toHaveBeenCalledTimes(1);
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(1);

    // MCP tools/list reload replaces the schema under the same tool name
    const v2Schema = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['query'],
      additionalProperties: false,
    };
    const second = await convertLlmToolsToOpenAI(
      toolsOf({
        name: 'mcp_search',
        description: 'Search v2',
        parametersJsonSchema: v2Schema,
      }),
    );
    expect(second[0]?.function.description).toBe('Search v2');
    expect(second[0]?.function.parameters).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['query'],
    });
    expect(compileStrictSpy).toHaveBeenCalledTimes(2);
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(2);

    // In-place mutation of the active schema object also takes effect immediately
    (v2Schema.properties as Record<string, unknown>)['offset'] = {
      type: 'integer',
    };
    const third = await convertLlmToolsToOpenAI(
      toolsOf({
        name: 'mcp_search',
        description: 'Search v2 mutated',
        parametersJsonSchema: v2Schema,
      }),
    );
    expect(
      (
        third[0]?.function.parameters as {
          properties: Record<string, unknown>;
        }
      ).properties['offset'],
    ).toEqual({ type: 'integer' });
    expect(compileStrictSpy).toHaveBeenCalledTimes(3);
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(3);
  });

  it('isolates schemaCompliance, openUndeclaredObjects (isDashScope), and jsonSchema vs gemini parameters', async () => {
    const compileStrictSpy = vi.spyOn(SchemaValidator, 'compileStrict');
    const sharedSchema = {
      type: 'object',
      properties: {
        name: { type: ['string', 'null'] },
        count: { type: 'integer', exclusiveMinimum: 0 },
      },
      required: ['name'],
    };
    const mcpTools = toolsOf({
      name: 'shared_tool',
      parametersJsonSchema: sharedSchema,
    });

    const autoDefault = await convertLlmToolsToOpenAI(mcpTools, 'auto', false);
    const autoDashScope = await convertLlmToolsToOpenAI(mcpTools, 'auto', true);
    const openApiDefault = await convertLlmToolsToOpenAI(
      mcpTools,
      'openapi_30',
      false,
    );
    const openApiDashScope = await convertLlmToolsToOpenAI(
      mcpTools,
      'openapi_30',
      true,
    );

    // Strict validation verdict is shared across modes for the same schema
    expect(compileStrictSpy).toHaveBeenCalledTimes(1);
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(4);

    // Mode outputs are distinct and accurate
    expect(autoDefault[0]?.function.parameters).toEqual({
      type: 'object',
      properties: {
        name: { type: ['string', 'null'] },
        count: { type: 'integer', exclusiveMinimum: 0 },
      },
      required: ['name'],
    });
    expect(autoDashScope[0]?.function.parameters).toEqual({
      type: 'object',
      properties: {
        name: { type: ['string', 'null'] },
        count: { type: 'integer', exclusiveMinimum: 0 },
      },
      required: ['name'],
      additionalProperties: true,
    });
    expect(openApiDefault[0]?.function.parameters).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', nullable: true },
        count: { type: 'integer', minimum: 0, exclusiveMinimum: true },
      },
      required: ['name'],
    });
    expect(openApiDashScope[0]?.function.parameters).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', nullable: true },
        count: { type: 'integer', minimum: 0, exclusiveMinimum: true },
      },
      required: ['name'],
      additionalProperties: true,
    });

    // Switching back to any previously computed mode hits cache with 0 conversions
    expect(
      JSON.stringify(await convertLlmToolsToOpenAI(mcpTools, 'auto', false)),
    ).toBe(JSON.stringify(autoDefault));
    expect(
      JSON.stringify(
        await convertLlmToolsToOpenAI(mcpTools, 'openapi_30', true),
      ),
    ).toBe(JSON.stringify(openApiDashScope));
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(4);

    // Same object passed as `parametersJsonSchema` vs Gemini `parameters` stays isolated
    const emptyClosed = {
      type: 'object',
      properties: {},
      additionalProperties: false,
    };
    const [asJsonSchema, asGeminiParams] = await convertLlmToolsToOpenAI(
      toolsOf(
        { name: 'as_json', parametersJsonSchema: emptyClosed },
        { name: 'as_gemini', parameters: emptyClosed },
      ),
    );
    expect(asJsonSchema?.function.parameters).toBeUndefined();
    expect(asGeminiParams?.function.parameters).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });

    // Gemini `parameters` also stays isolated across schemaCompliance and openUndeclaredObjects
    const geminiTools = toolsOf({
      name: 'gemini_mode_test',
      parameters: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
        },
      },
    });
    const geminiDefault = await convertLlmToolsToOpenAI(
      geminiTools,
      'auto',
      false,
    );
    const geminiDashScope = await convertLlmToolsToOpenAI(
      geminiTools,
      'auto',
      true,
    );
    expect(geminiDefault[0]?.function.parameters).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
    });
    expect(geminiDashScope[0]?.function.parameters).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
      additionalProperties: true,
    });
  });

  it('prevents caller mutation of returned parameters while keeping tool wrappers live per turn', async () => {
    const schema = {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['fast', 'accurate'] },
      },
      required: ['mode'],
    };

    const first = await convertLlmToolsToOpenAI(
      toolsOf({
        name: 'analyze',
        description: 'Turn 1 description',
        parametersJsonSchema: schema,
      }),
    );

    // Returned parameters are frozen so downstream mutation cannot pollute the cache
    const returnedParams = first[0]!.function.parameters as Record<
      string,
      unknown
    >;
    expect(() => {
      returnedParams['type'] = 'corrupted';
    }).toThrow(TypeError);
    expect(() => {
      (returnedParams['properties'] as Record<string, unknown>)['injected'] = {
        type: 'boolean',
      };
    }).toThrow(TypeError);
    expect(() => {
      (
        (
          returnedParams['properties'] as Record<
            string,
            Record<string, unknown>
          >
        )['mode']!['enum'] as string[]
      ).push('poisoned');
    }).toThrow(TypeError);

    // Outer array and tool wrapper remain freshly constructed and mutable per turn
    first[0]!.function.description = 'mutated wrapper';
    first.push({
      type: 'function',
      function: { name: 'extra', description: 'temp' },
    });

    // Next turn reuses the pristine schema while assembling dynamic description & visibility live
    const second = await convertLlmToolsToOpenAI(
      toolsOf(
        {
          name: 'analyze',
          description: 'Turn 2 updated description',
          parametersJsonSchema: schema,
        },
        {
          name: 'newly_visible',
          description: 'Visible only on turn 2',
          parametersJsonSchema: schema,
        },
      ),
    );

    expect(second).toHaveLength(2);
    expect(second[0]?.function.description).toBe('Turn 2 updated description');
    expect(second[0]?.function.parameters).toEqual({
      type: 'object',
      properties: { mode: { type: 'string', enum: ['fast', 'accurate'] } },
      required: ['mode'],
    });
    expect(second[1]?.function.name).toBe('newly_visible');
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(1);

    // Secondary-mode outputs computed for an already-cached schema are also deeply frozen
    const secondaryMode = await convertLlmToolsToOpenAI(
      toolsOf({
        name: 'analyze',
        description: 'DashScope mode',
        parametersJsonSchema: schema,
      }),
      'auto',
      true,
    );
    const secondaryParams = secondaryMode[0]!.function.parameters as Record<
      string,
      unknown
    >;
    expect(Object.isFrozen(secondaryParams)).toBe(true);
    expect(() => {
      secondaryParams['additionalProperties'] = false;
    }).toThrow(TypeError);
    expect(() => {
      (
        secondaryParams['properties'] as Record<string, Record<string, unknown>>
      )['mode']!['type'] = 'number';
    }).toThrow(TypeError);

    const secondaryRepeat = await convertLlmToolsToOpenAI(
      toolsOf({
        name: 'analyze',
        description: 'DashScope repeat',
        parametersJsonSchema: schema,
      }),
      'auto',
      true,
    );
    expect(secondaryRepeat[0]?.function.parameters).toEqual({
      type: 'object',
      properties: { mode: { type: 'string', enum: ['fast', 'accurate'] } },
      required: ['mode'],
      additionalProperties: true,
    });
  });

  it('gracefully falls back without caching for cyclic, oversized, and abnormal schemas', async () => {
    const healthy = toolsOf({
      name: 'healthy',
      parametersJsonSchema: {
        type: 'object',
        properties: { q: { type: 'string' } },
      },
    });
    const baselineHealthy = JSON.stringify(
      await convertLlmToolsToOpenAI(healthy),
    );

    // JS cyclic object throws during recursive relaxation, but must not poison the cache
    const cyclic: Record<string, unknown> = { type: 'object', properties: {} };
    (cyclic['properties'] as Record<string, unknown>)['self'] = cyclic;
    await expect(
      convertLlmToolsToOpenAI(
        toolsOf({ name: 'cyclic', parametersJsonSchema: cyclic }),
      ),
    ).rejects.toThrow(RangeError);

    // Oversized schema (> 16 KiB) skips caching and converts every time
    const oversized = toolsOf({
      name: 'huge',
      parametersJsonSchema: {
        type: 'object',
        description: 'd'.repeat(20 * 1024),
        properties: { x: { type: 'string' } },
      },
    });
    vi.mocked(relaxSchemaForFunctionCalling).mockClear();
    const huge1 = await convertLlmToolsToOpenAI(oversized);
    const huge2 = await convertLlmToolsToOpenAI(oversized);
    expect(JSON.stringify(huge1)).toBe(JSON.stringify(huge2));
    expect(relaxSchemaForFunctionCalling).toHaveBeenCalledTimes(2);

    // Non-exact JSON schema (`additionalProperties: undefined`) must not collide
    // with the exact `{ type: 'object', properties: { a: { type: 'string' } } }` entry
    const cleanOpen = toolsOf({
      name: 'clean_open',
      parametersJsonSchema: {
        type: 'object',
        properties: { a: { type: 'string' } },
      },
    });
    const explicitUndefinedAdditional = toolsOf({
      name: 'explicit_undefined',
      parametersJsonSchema: {
        type: 'object',
        properties: { a: { type: 'string' } },
        additionalProperties: undefined,
      },
    });
    const cleanDashScope = await convertLlmToolsToOpenAI(
      cleanOpen,
      'auto',
      true,
    );
    const undefinedDashScope = await convertLlmToolsToOpenAI(
      explicitUndefinedAdditional,
      'auto',
      true,
    );
    expect(
      (cleanDashScope[0]?.function.parameters as Record<string, unknown>)[
        'additionalProperties'
      ],
    ).toBe(true);
    expect(
      (undefinedDashScope[0]?.function.parameters as Record<string, unknown>)[
        'additionalProperties'
      ],
    ).toBeUndefined();

    // Non-enumerable `$id` must not collide with the schema lacking `$id`
    const withoutId = toolsOf({
      name: 'no_id',
      parametersJsonSchema: {
        type: 'object',
        properties: { value: { type: 'string', maxLength: 1999 } },
      },
    });
    const hiddenIdSchema: Record<string, unknown> = {
      type: 'object',
      properties: { value: { type: 'string', maxLength: 1999 } },
    };
    Object.defineProperty(hiddenIdSchema, '$id', {
      value: 'https://qwen-code.test/hidden-id',
      enumerable: false,
    });
    const withoutIdResult = await convertLlmToolsToOpenAI(withoutId);
    const hiddenIdResult = await convertLlmToolsToOpenAI(
      toolsOf({ name: 'hidden_id', parametersJsonSchema: hiddenIdSchema }),
    );
    expect(
      (
        withoutIdResult[0]?.function.parameters as {
          properties: { value: { maxLength?: number } };
        }
      ).properties.value.maxLength,
    ).toBeUndefined();
    expect(
      (
        hiddenIdResult[0]?.function.parameters as {
          properties: { value: { maxLength?: number } };
        }
      ).properties.value.maxLength,
    ).toBe(1999);

    // Non-object truthy parametersJsonSchema falls back cleanly
    const nonObject = await convertLlmToolsToOpenAI(
      toolsOf({
        name: 'weird_array',
        parametersJsonSchema: ['ignored'],
      }),
    );
    expect(nonObject[0]?.function.parameters).toEqual({ '0': 'ignored' });

    // Healthy cached entry still intact after all abnormal inputs
    expect(JSON.stringify(await convertLlmToolsToOpenAI(healthy))).toBe(
      baselineHealthy,
    );
  });

  it('does not let a non-exact JSON schema seen first poison a later exact sibling', async () => {
    const hiddenIdFirst: Record<string, unknown> = {
      type: 'object',
      properties: { value: { type: 'string', maxLength: 1999 } },
    };
    Object.defineProperty(hiddenIdFirst, '$id', {
      value: 'https://qwen-code.test/hidden-id-first',
      enumerable: false,
    });
    const exactSecond = {
      type: 'object',
      properties: { value: { type: 'string', maxLength: 1999 } },
    };

    const hiddenFirstResult = await convertLlmToolsToOpenAI(
      toolsOf({ name: 'hidden_first', parametersJsonSchema: hiddenIdFirst }),
    );
    const exactSecondResult = await convertLlmToolsToOpenAI(
      toolsOf({ name: 'exact_second', parametersJsonSchema: exactSecond }),
    );
    expect(
      (
        hiddenFirstResult[0]?.function.parameters as {
          properties: { value: { maxLength?: number } };
        }
      ).properties.value.maxLength,
    ).toBe(1999);
    expect(
      (
        exactSecondResult[0]?.function.parameters as {
          properties: { value: { maxLength?: number } };
        }
      ).properties.value.maxLength,
    ).toBeUndefined();

    const undefFirst = {
      type: 'object',
      properties: { a: { type: 'string' } },
      additionalProperties: undefined,
    };
    const cleanSecond = {
      type: 'object',
      properties: { a: { type: 'string' } },
    };
    const undefFirstRes = await convertLlmToolsToOpenAI(
      toolsOf({ name: 'undef_first', parametersJsonSchema: undefFirst }),
      'auto',
      true,
    );
    const cleanSecondRes = await convertLlmToolsToOpenAI(
      toolsOf({ name: 'clean_second', parametersJsonSchema: cleanSecond }),
      'auto',
      true,
    );
    expect(
      (undefFirstRes[0]?.function.parameters as Record<string, unknown>)[
        'additionalProperties'
      ],
    ).toBeUndefined();
    expect(
      (cleanSecondRes[0]?.function.parameters as Record<string, unknown>)[
        'additionalProperties'
      ],
    ).toBe(true);
  });

  it('does not reuse cached OpenAPI enum output when enum items carry Symbol.toPrimitive', async () => {
    const makeSchema = (label: string) => ({
      type: 'object',
      properties: {
        v: {
          enum: [{ id: 1, [Symbol.toPrimitive]: () => label }],
        },
      },
    });
    const schemaA = makeSchema('A');
    const schemaB = makeSchema('B');
    expect(JSON.stringify(schemaA)).toBe(JSON.stringify(schemaB));

    const first = await convertLlmToolsToOpenAI(
      toolsOf({ name: 'openapi_enum', parametersJsonSchema: schemaA }),
      'openapi_30',
      false,
    );
    const second = await convertLlmToolsToOpenAI(
      toolsOf({ name: 'openapi_enum', parametersJsonSchema: schemaB }),
      'openapi_30',
      false,
    );

    expect(
      (
        first[0]?.function.parameters as {
          properties: { v: { enum: unknown[] } };
        }
      ).properties.v.enum,
    ).toEqual(['A']);
    expect(
      (
        second[0]?.function.parameters as {
          properties: { v: { enum: unknown[] } };
        }
      ).properties.v.enum,
    ).toEqual(['B']);
  });

  it('produces byte-for-byte identical wire payloads to uncached conversion across all modes', async () => {
    const tools = buildDiverseTools();
    const reversedTools: Tool[] = [
      {
        functionDeclarations: [
          ...(tools[0]?.functionDeclarations ?? []),
        ].reverse(),
      },
    ];
    const modes: Array<[SchemaComplianceMode, boolean]> = [
      ['auto', false],
      ['auto', true],
      ['openapi_30', false],
      ['openapi_30', true],
    ];

    // Capture fresh uncached reference bytes for every mode (original and reversed declaration order)
    const expectedByMode = new Map<string, string>();
    const expectedReversedByMode = new Map<string, string>();
    for (const [compliance, openUndeclared] of modes) {
      resetToolSchemaCacheForTesting();
      const uncached = await convertLlmToolsToOpenAI(
        structuredClone(tools),
        compliance,
        openUndeclared,
      );
      expectedByMode.set(
        `${compliance}:${openUndeclared}`,
        JSON.stringify(uncached),
      );

      resetToolSchemaCacheForTesting();
      const uncachedReversed = await convertLlmToolsToOpenAI(
        structuredClone(reversedTools),
        compliance,
        openUndeclared,
      );
      expectedReversedByMode.set(
        `${compliance}:${openUndeclared}`,
        JSON.stringify(uncachedReversed),
      );
    }

    // Run interleaved cached turns (both same-ref and cloned) across all modes
    resetToolSchemaCacheForTesting();
    for (let round = 0; round < 5; round++) {
      for (const [compliance, openUndeclared] of modes) {
        const input = round % 2 === 0 ? tools : structuredClone(tools);
        const cached = await convertLlmToolsToOpenAI(
          input,
          compliance,
          openUndeclared,
        );
        expect(JSON.stringify(cached)).toBe(
          expectedByMode.get(`${compliance}:${openUndeclared}`),
        );
      }
    }

    // Permuting declaration order on a warm cache must follow input order with zero recomputation;
    // clone declarations so the round exercises the content-keyed byJson path, not the byObject fast path
    const relaxCallsBeforeReverse = vi.mocked(relaxSchemaForFunctionCalling)
      .mock.calls.length;
    for (const [compliance, openUndeclared] of modes) {
      const cachedReversed = await convertLlmToolsToOpenAI(
        structuredClone(reversedTools),
        compliance,
        openUndeclared,
      );
      expect(JSON.stringify(cachedReversed)).toBe(
        expectedReversedByMode.get(`${compliance}:${openUndeclared}`),
      );
    }
    expect(vi.mocked(relaxSchemaForFunctionCalling).mock.calls.length).toBe(
      relaxCallsBeforeReverse,
    );
  });
});
