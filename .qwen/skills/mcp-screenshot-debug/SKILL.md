---
name: mcp-screenshot-debug
description: Debug and fix MCP tool screenshot/image not visible to LLM
source: auto-skill
extracted_at: '2026-06-04T03:37:57.791Z'
---

# MCP Screenshot Debug

When LLM cannot see screenshots from MCP tools (e.g., `browser_take_screenshot`), follow this diagnostic procedure.

## Symptom

- MCP tool returns `[Tool 'browser_take_screenshot' provided the following image data with mime-type: image/png]`
- LLM describes page content but only from accessibility tree (snapshot), not from visual screenshot
- LLM says "I cannot reliably interpret image content" or similar
- User manually attaches same image with `@` and LLM can describe it correctly

## Root Cause

When MCP tool returns `functionResponse.response.content` format, `getResponseTextFromParts()` only extracts `part.text` and **discards** `inlineData`/`fileData` completely.

**File**: `packages/core/src/core/coreToolScheduler.ts` line ~626-632

```typescript
// BUG: Only extracts text, discards images
if (contentToProcess.functionResponse.response?.['content']) {
  const stringifiedOutput = getResponseTextFromParts(
    contentToProcess.functionResponse.response['content'] as Part[],
  ) || '';
  return [createFunctionResponsePart(callId, toolName, stringifiedOutput)];
}
```

## Fix

### 1. Modify `coreToolScheduler.ts` to preserve media

Extract both text AND media from `functionResponse.response.content`:

```typescript
if (contentToProcess.functionResponse) {
  if (contentToProcess.functionResponse.response?.['content']) {
    const contentParts = contentToProcess.functionResponse.response[
      'content'
    ] as Part[];
    const textParts: string[] = [];
    const mediaParts: FunctionResponsePart[] = [];
    for (const part of contentParts) {
      if (part.text !== undefined) {
        textParts.push(part.text);
      } else if (part.inlineData) {
        mediaParts.push({ inlineData: part.inlineData });
      } else if (part.fileData) {
        mediaParts.push({ fileData: part.fileData });
      }
    }
    const stringifiedOutput =
      textParts.length > 0 ? textParts.join('\n') : '';
    return [
      createFunctionResponsePart(
        callId,
        toolName,
        stringifiedOutput,
        mediaParts,
      ),
    ];
  }
  return [contentToProcess];
}
```

Also remove unused import:
```typescript
// Remove this line:
import { getResponseTextFromParts } from '../utils/generateContentResponseUtilities.js';
```

### 2. Set `splitToolMedia: true` in `~/.qwen/settings.json`

```json
{
  "splitToolMedia": true
}
```

**Why**: 
- `false` (default): Images embedded in `role: "tool"` message — many local servers reject/ignore them
- `true`: Images stripped from tool message and emitted as follow-up `role: "user"` message — better compatibility with local/OpenAI-compatible servers

## Verification

After fix, LLM should:
1. Describe visual details from screenshot (colors, layout, logos, icons)
2. Not just repeat accessibility tree content
3. Say "From the screenshot I see..." instead of "Based on the snapshot I see..."

## Flow Reference

```
MCP tool (take_screenshot)
  ↓ Returns { type: 'image', data: 'base64...', mimeType: 'image/png' }
  ↓
MCP tool wrapper → Part[] with inlineData (mcp-tool.ts:transformImageAudioBlock)
  ↓
Tool scheduler → FunctionResponse with parts (coreToolScheduler.ts:convertToFunctionResponse)
  ↓
Content generator → API format (converter.ts:createMediaContentPart)
  ↓
LLM receives inline image
```

## Key Files

| File | Role |
|------|------|
| `packages/core/src/tools/mcp-tool.ts` | `transformImageAudioBlock()` — converts MCP image blocks to `inlineData` Parts |
| `packages/core/src/core/coreToolScheduler.ts` | `convertToFunctionResponse()` — wraps tool results into FunctionResponse with media parts |
| `packages/core/src/core/openaiContentGenerator/converter.ts` | `createMediaContentPart()` — converts to OpenAI `image_url` format |
| `packages/core/src/utils/generateContentResponseUtilities.ts` | `getResponseTextFromParts()` — **BUG**: only extracts text, ignores media |
