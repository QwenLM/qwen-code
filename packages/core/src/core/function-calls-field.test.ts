/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GenerateContentResponse,
  type FunctionCall,
  type Part,
} from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { syncFunctionCallsField } from './function-calls-field.js';

const call: FunctionCall = { id: 'call-1', name: 'read_file', args: {} };
const callPart: Part = { functionCall: call };

function ownField(target: object): PropertyDescriptor | undefined {
  return Object.getOwnPropertyDescriptor(target, 'functionCalls');
}

describe('syncFunctionCallsField', () => {
  it('shadows the SDK getter with an own enumerable data property', () => {
    const response = new GenerateContentResponse();
    response.candidates = [{ content: { role: 'model', parts: [callPart] } }];

    syncFunctionCallsField(response, [{ text: 'hi' }, callPart]);

    expect(ownField(response)).toStrictEqual({
      value: [call],
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(Object.getPrototypeOf(response)).toBe(
      GenerateContentResponse.prototype,
    );
    expect(Object.keys(response)).toEqual(['candidates', 'functionCalls']);
  });

  it('stores undefined when the parts carry no function call', () => {
    const response = new GenerateContentResponse();

    syncFunctionCallsField(response, [{ text: 'hi' }]);

    expect(ownField(response)).toStrictEqual({
      value: undefined,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  it('redefines an own hidden value or getter as an enumerable value', () => {
    const hidden = {} as GenerateContentResponse;
    Object.defineProperty(hidden, 'functionCalls', {
      value: [],
      writable: true,
      configurable: true,
    });
    const getter = {} as GenerateContentResponse;
    Object.defineProperty(getter, 'functionCalls', {
      get: () => [],
      configurable: true,
    });

    for (const response of [hidden, getter]) {
      syncFunctionCallsField(response, [callPart]);
      expect(ownField(response)).toStrictEqual({
        value: [call],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  });

  it('assigns through an inherited setter', () => {
    const set = vi.fn();
    const response = Object.create({
      set functionCalls(value: unknown) {
        set(value);
      },
    }) as GenerateContentResponse;

    syncFunctionCallsField(response, [callPart]);

    expect(set).toHaveBeenCalledWith([call]);
    expect(ownField(response)).toBeUndefined();
  });

  it('leaves a read-only value alone', () => {
    const response = {} as GenerateContentResponse;
    Object.defineProperty(response, 'functionCalls', {
      value: 'kept',
      enumerable: true,
    });

    syncFunctionCallsField(response, [callPart]);

    expect(ownField(response)?.value).toBe('kept');
  });

  it('throws a TypeError on an object that cannot take the field', () => {
    const response = Object.preventExtensions({}) as GenerateContentResponse;

    expect(() => syncFunctionCallsField(response, [])).toThrow(TypeError);
  });
});
