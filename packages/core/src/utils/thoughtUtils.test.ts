/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { GenerateContentResponse, Part } from '@google/genai';
import {
  createOpenAIReasoningThoughtPart,
  getExplicitThoughtSignatureOrigin,
  getThoughtSignatureOrigin,
  getThoughtSummary,
  isOpenAIReasoningThoughtPart,
  isResponsesReasoningSignature,
  isThoughtSignatureCompatibleWithWire,
  isThoughtSignatureOrigin,
  parseResponsesReasoningSignature,
  parseThought,
  THOUGHT_SIGNATURE_ORIGIN_METADATA,
  withThoughtSignatureOrigin,
  type ThoughtSignatureOrigin,
} from './thoughtUtils.js';

function responseWithParts(parts: Part[]): GenerateContentResponse {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
      },
    ],
  } as GenerateContentResponse;
}

describe('parseThought', () => {
  it.each([
    {
      name: 'a standard thought with subject and description',
      rawText: '**Subject:** This is the description.',
      expected: {
        subject: 'Subject:',
        description: 'This is the description.',
      },
    },
    {
      name: 'leading and trailing whitespace in the raw string',
      rawText: '  **Subject** description with spaces   ',
      expected: { subject: 'Subject', description: 'description with spaces' },
    },
    {
      name: 'whitespace surrounding the subject content',
      rawText: '** Subject  **',
      expected: { subject: 'Subject', description: '' },
    },
    {
      name: 'a thought with only a subject',
      rawText: '**Only Subject**',
      expected: { subject: 'Only Subject', description: '' },
    },
    {
      name: 'a thought with only a description (no subject)',
      rawText: 'This is just a description.',
      expected: { subject: '', description: 'This is just a description.' },
    },
    {
      name: 'an empty string input',
      rawText: '',
      expected: { subject: '', description: '' },
    },
    {
      name: 'newlines within the subject and description',
      rawText:
        '**Multi-line\nSubject**\nHere is a description\nspread across lines.',
      expected: {
        subject: 'Multi-line\nSubject',
        description: 'Here is a description\nspread across lines.',
      },
    },
    {
      name: 'only the first subject if multiple are present',
      rawText: '**First** some text **Second**',
      expected: { subject: 'First', description: 'some text **Second**' },
    },
    {
      name: 'text before and after the subject',
      rawText: 'Prefix text **Subject** Suffix text.',
      expected: {
        subject: 'Subject',
        description: 'Prefix text  Suffix text.',
      },
    },
    {
      name: 'an unclosed subject tag',
      rawText: 'Text with **an unclosed subject',
      expected: { subject: '', description: 'Text with **an unclosed subject' },
    },
    {
      name: 'an empty subject tag',
      rawText: 'A thought with **** in the middle.',
      expected: { subject: '', description: 'A thought with  in the middle.' },
    },
  ])('should correctly parse $name', ({ rawText, expected }) => {
    expect(parseThought(rawText)).toEqual(expected);
  });
});

describe('getThoughtSummary', () => {
  it('should preserve OpenAI reasoning thought parts as raw descriptions', () => {
    const response = responseWithParts([
      createOpenAIReasoningThoughtPart('**Analyzing the request**'),
    ]);

    expect(getThoughtSummary(response)).toEqual({
      subject: '',
      description: '**Analyzing the request**',
    });
  });

  it('should parse unmarked thought parts as structured thoughts', () => {
    const response = responseWithParts([
      { thought: true, text: '**Only Subject**' },
    ]);

    expect(getThoughtSummary(response)).toEqual({
      subject: 'Only Subject',
      description: '',
    });
  });

  it('should return null when there are no thought parts', () => {
    const response = responseWithParts([{ text: 'final answer' }]);

    expect(getThoughtSummary(response)).toBeNull();
  });

  it('should return null when thought parts contain no text', () => {
    const response = responseWithParts([{ thought: true, text: '' }]);

    expect(getThoughtSummary(response)).toBeNull();
  });
});

describe('isResponsesReasoningSignature', () => {
  const replayPayload = JSON.stringify({
    id: 'rs_68c6c0c9ff5c8191a29b2e78c1a40c83',
    encrypted_content: 'gAAAAABvcmVhc29uaW5nLXJlcGxheS1wYXlsb2Fk',
  });

  it('recognizes a Responses reasoning replay payload', () => {
    expect(isResponsesReasoningSignature(replayPayload)).toBe(true);
    expect(parseResponsesReasoningSignature(replayPayload)).toEqual({
      id: 'rs_68c6c0c9ff5c8191a29b2e78c1a40c83',
      encrypted_content: 'gAAAAABvcmVhc29uaW5nLXJlcGxheS1wYXlsb2Fk',
    });
    const plaintextPayload = JSON.stringify({
      id: 'rs_plain_1',
      plaintext: true,
    });
    expect(isResponsesReasoningSignature(plaintextPayload)).toBe(true);
    expect(parseResponsesReasoningSignature(plaintextPayload)).toEqual({
      id: 'rs_plain_1',
      plaintext: true,
    });
  });

  it('recognizes a payload with leading whitespace', () => {
    // The `startsWith('{')` pre-check must tolerate leading whitespace the
    // same way `JSON.parse` itself does, so a payload preceded by a newline
    // or spaces is still recognized (and dropped off a foreign wire) rather
    // than forwarded unchanged.
    expect(isResponsesReasoningSignature(`\n  ${replayPayload}`)).toBe(true);
  });

  it('rejects a non-string id', () => {
    const nonStringId = JSON.stringify({
      id: 123,
      encrypted_content: 'gAAAAABvcmVhc29uaW5nLXJlcGxheS1wYXlsb2Fk',
    });
    expect(isResponsesReasoningSignature(nonStringId)).toBe(false);
  });

  it('rejects non-string input without throwing', () => {
    // The SDK types thoughtSignature as string, but the value crosses untyped
    // boundaries — persisted-history restore performs no Part shape validation —
    // so treat a non-string as a native opaque token rather than throwing.
    expect(isResponsesReasoningSignature(undefined)).toBe(false);
    expect(isResponsesReasoningSignature(null)).toBe(false);
    expect(isResponsesReasoningSignature(1)).toBe(false);
    expect(isResponsesReasoningSignature(true)).toBe(false);
    expect(isResponsesReasoningSignature({})).toBe(false);
  });

  it('rejects a non-object parsed payload', () => {
    expect(isResponsesReasoningSignature('"just a string"')).toBe(false);
    expect(isResponsesReasoningSignature('123')).toBe(false);
  });

  it('rejects an object missing the replay shape', () => {
    expect(isResponsesReasoningSignature('{}')).toBe(false);
    expect(isResponsesReasoningSignature(JSON.stringify({ id: 'rs_1' }))).toBe(
      false,
    );
    expect(
      isResponsesReasoningSignature(JSON.stringify({ encrypted_content: 'x' })),
    ).toBe(false);
  });
});

describe('thoughtSignature origin tagging and wire compatibility', () => {
  const allWires: ThoughtSignatureOrigin[] = [
    'gemini',
    'anthropic',
    'openai',
    'openai-responses',
  ];
  const responsesPayload = JSON.stringify({
    id: 'rs_1',
    encrypted_content: 'gAAAAABenc',
  });

  it('validates recognized wire origins', () => {
    for (const wire of allWires) {
      expect(isThoughtSignatureOrigin(wire)).toBe(true);
    }
    expect(isThoughtSignatureOrigin('bedrock')).toBe(false);
    expect(isThoughtSignatureOrigin('')).toBe(false);
    expect(isThoughtSignatureOrigin(undefined)).toBe(false);
    expect(isThoughtSignatureOrigin(42)).toBe(false);
  });

  it('tags non-empty signatures without mutating the input and preserves other metadata', () => {
    const original: Part = {
      text: '',
      thought: true,
      thoughtSignature: 'anthropic-sig',
      partMetadata: { custom: true },
    };
    const tagged = withThoughtSignatureOrigin(original, 'anthropic');
    expect(tagged).not.toBe(original);
    expect(original.partMetadata).toEqual({ custom: true });
    expect(tagged.partMetadata).toEqual({
      custom: true,
      [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'anthropic',
    });
    expect(getExplicitThoughtSignatureOrigin(tagged)).toBe('anthropic');
    expect(getThoughtSignatureOrigin(tagged)).toBe('anthropic');
    expect(withThoughtSignatureOrigin(tagged, 'anthropic')).toBe(tagged);
  });

  it('is a no-op when thoughtSignature is missing or empty', () => {
    const unsigned: Part = { text: 'plan', thought: true };
    const emptySig: Part = {
      text: 'plan',
      thought: true,
      thoughtSignature: '',
    };
    expect(withThoughtSignatureOrigin(unsigned, 'anthropic')).toBe(unsigned);
    expect(withThoughtSignatureOrigin(emptySig, 'anthropic')).toBe(emptySig);
  });

  it('identifies untagged Responses JSON payloads via fallback while leaving legacy opaque signatures undefined', () => {
    expect(
      getThoughtSignatureOrigin({
        thoughtSignature: responsesPayload,
      }),
    ).toBe('openai-responses');
    expect(
      getExplicitThoughtSignatureOrigin({
        partMetadata: undefined,
      }),
    ).toBeUndefined();
    expect(
      getThoughtSignatureOrigin({
        thoughtSignature: 'legacy-opaque-token',
      }),
    ).toBeUndefined();
  });

  it('enforces strict same-wire compatibility for tagged signatures', () => {
    for (const origin of allWires) {
      const part: Part = withThoughtSignatureOrigin(
        {
          thought: true,
          thoughtSignature:
            origin === 'openai-responses' ? responsesPayload : `sig-${origin}`,
        },
        origin,
      );
      for (const target of allWires) {
        expect(isThoughtSignatureCompatibleWithWire(part, target)).toBe(
          origin === target,
        );
      }
    }
  });

  it('keeps legacy untagged opaque signatures backward-compatible on non-Responses wires', () => {
    const legacyPart: Part = {
      text: 'thinking',
      thought: true,
      thoughtSignature: 'EqQBC_legacy_opaque',
    };
    expect(isThoughtSignatureCompatibleWithWire(legacyPart, 'gemini')).toBe(
      true,
    );
    expect(isThoughtSignatureCompatibleWithWire(legacyPart, 'anthropic')).toBe(
      true,
    );
    expect(isThoughtSignatureCompatibleWithWire(legacyPart, 'openai')).toBe(
      true,
    );
    expect(
      isThoughtSignatureCompatibleWithWire(legacyPart, 'openai-responses'),
    ).toBe(false);
  });

  it('rejects Responses JSON payloads on foreign wires even if mistagged', () => {
    const mistagged: Part = {
      thought: true,
      thoughtSignature: responsesPayload,
      partMetadata: { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'gemini' },
    };
    expect(isThoughtSignatureCompatibleWithWire(mistagged, 'gemini')).toBe(
      false,
    );
    expect(isThoughtSignatureCompatibleWithWire(mistagged, 'anthropic')).toBe(
      false,
    );
    expect(isThoughtSignatureCompatibleWithWire(mistagged, 'openai')).toBe(
      false,
    );
    expect(
      isThoughtSignatureCompatibleWithWire(mistagged, 'openai-responses'),
    ).toBe(false);
  });

  it('returns false when thoughtSignature is absent', () => {
    const plainPart: Part = { text: 'plain', thought: true };
    expect(isThoughtSignatureCompatibleWithWire(plainPart, 'gemini')).toBe(
      false,
    );
  });

  it('preserves the OpenAI reasoning thought marker when tagging origin', () => {
    const reasoning = Object.assign(
      createOpenAIReasoningThoughtPart('step 1'),
      { thoughtSignature: responsesPayload },
    );
    const tagged = withThoughtSignatureOrigin(reasoning, 'openai-responses');
    expect(tagged).not.toBe(reasoning);
    expect(tagged.partMetadata).toEqual({
      [THOUGHT_SIGNATURE_ORIGIN_METADATA]: 'openai-responses',
    });
    expect(isOpenAIReasoningThoughtPart(tagged)).toBe(true);
  });
});
