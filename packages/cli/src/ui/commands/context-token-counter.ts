/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { hash } from 'node:crypto';
import { isQwenFamilyWireModel } from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import { estimateContextTextTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';

export type CountText = (text: string) => number;
let qwenCounter: Promise<CountText> | undefined;

// 限制分词中间数组的峰值；重复查询只缓存摘要和数量，不把整段对话放进缓存。
const CHUNK_SIZE = 16_384;
const MAX_ENTRIES = 1024;

function cachedCounter(encode: CountText): CountText {
  const counts = new Map<string, number>();
  return (text) => {
    let total = 0;
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + CHUNK_SIZE, text.length);
      if (end < text.length && text.codePointAt(end - 1)! > 0xffff) end--;
      const chunk = text.slice(start, end);
      const key = hash('sha256', chunk);
      let count = counts.get(key);
      if (count === undefined) {
        count = encode(chunk);
        if (counts.size >= MAX_ENTRIES)
          counts.delete(counts.keys().next().value!);
        counts.set(key, count);
      }
      total += count;
      start = end;
    }
    return total;
  };
}

// 仅在查询上下文时加载本地词表。其他 Qwen 版本的分词和服务端模板可能不同，
// 因此该计数只用于分类估算，不参与压缩、限额或模型返回的总量计算。
export function contextTokenCounter(model: string): Promise<CountText> {
  if (!isQwenFamilyWireModel(model))
    return Promise.resolve(estimateContextTextTokens);
  return (qwenCounter ??= import('@lenml/tokenizer-qwen3').then(
    ({ fromPreTrained }) => {
      const tokenizer = fromPreTrained();
      return cachedCounter(
        (text) => tokenizer.encode(text, { add_special_tokens: false }).length,
      );
    },
  ));
}
