/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  PROMPT_BEHAVIOR_CLASSIFIER_VERSION,
  classifyPromptBehavior,
} from './prompt-behavior-classifier.js';

describe('prompt behavior classifier', () => {
  it.each([
    'WTF is this',
    'this sucks',
    'what the hell',
    'This is HORRIBLE',
    '还是不对',
    '怎麼又錯了',
    '越改越糟',
    '根本没解决',
    '别再瞎改',
    '这是什么垃圾',
    '你到底会不会修',
    '真離譜了',
    '还没做好吗',
    '還沒修好嗎',
    '怎么还没完成？',
    '不对，你再检查一下',
    '你理解错了，我说的是总量',
    '你又改错了！',
    '你寫錯了。',
    '不是这个意思',
    '不是這樣的！',
    '这不是我要的，重新做',
    '这不符合我的要求',
    '还是没有生效',
    '仍然没有解决。',
    '修改太多了！',
    '你修改的文件太多了',
    '改動範圍太多了',
    'No, that is wrong.',
    "You're still incorrect",
    'You misunderstood my request.',
    'This is not what I asked for',
    "It still doesn't work",
    '首先你理解错了，我要的是另一种统计方式',
    '但是，你错了，是作为质检的角色',
    '等一下：你理解错了！',
    '不過，你寫錯了。',
    '你错了，这里应该统计通过的数量',
    '你没有按照我的要求，重新确认一下',
    '你沒按之前的需求！',
    '你确定都改好了吗，我看建表语句怎么还是一样的字段呢',
    '你确定修好了吗？页面怎么还没变',
    '太乱了，不要一次性回答我这么多',
    '还是没懂，说明白一点，具体做了什么，不要堆砌术语',
  ])('recognizes negative prompt: %s', (prompt) => {
    expect(classifyPromptBehavior(prompt).isNegative).toBe(true);
  });

  it.each([
    'fix the broken test',
    '修复垃圾回收问题',
    '补充错误处理',
    '测试失败时返回非零退出码',
    '不要吞掉这个错误',
    '检查还没做好的功能',
    '请修改这些文件，再补充一个测试',
    '这里有问题，请帮我排查',
    '如果你理解错了，请先问我',
    '不是这个意思的话应该怎么表达？',
    '你理解错了吗？先确认一下',
    '解释一下“你理解错了”的含义',
    '示例：不对，你再检查一下',
    '> 你理解错了',
    '```text\n你理解错了\n```',
    '"This is not what I asked for" means what?',
    'If this is wrong, return an error',
    'Explain why this is incorrect',
    'This is incorrectly formatted input; add validation',
    '首先，如果你理解错了，请先问我',
    '但是，我打错了，应该是1',
    '等一下，你错了吗？我们再确认一下',
    '首先解释一下“你错了”的意思',
    '首先，示例：你错了',
    '你没有按照我的要求吗？先确认一下',
    '你确定都改好了吗？请运行测试',
    '你确定完成了吗？如果怎么还是一样就报警',
    '还是没懂，能解释一下原理吗',
    '为什么要先执行两次 source',
    '只要有返工，就说明有质检问题',
    '请增加一个失败重试功能',
  ])('does not classify technical context as negative: %s', (prompt) => {
    expect(classifyPromptBehavior(prompt).isNegative).toBe(false);
  });

  it.each([
    'continue',
    'KEEP GOING',
    'go on',
    'please keep going',
    'keep going and fix the tests',
    'this sucks, keep going',
    '继续',
    '请继续处理',
    '請繼續處理！',
    '接着做',
    '往下执行',
  ])('recognizes keep-going prompt: %s', (prompt) => {
    expect(classifyPromptBehavior(prompt).isKeepGoing).toBe(true);
  });

  it.each([
    'continue processing the login failure',
    "don't go on about this, just fix the auth bug",
    'do not keep going with the old approach',
    'can you explain what keep going means',
    `keep going and ${'x'.repeat(40)}`,
    '继续处理登录失败的问题',
    '请继续处理登录失败的问题',
  ])('keeps long task instructions out of keep-going: %s', (prompt) => {
    expect(classifyPromptBehavior(prompt).isKeepGoing).toBe(false);
  });

  it.each([
    '?',
    '？？',
    '..',
    '...',
    '…',
    '……',
    'heyyy',
    'you still there?',
    '你还在吗？',
    '人呢',
    '是不是卡住了',
    '怎么没反应',
    'もしもし',
    '여보세요',
    'estás ahí',
    't’es là',
    'ты тут',
  ])('recognizes wakeup prompt: %s', (prompt) => {
    expect(classifyPromptBehavior(prompt).isWakeup).toBe(true);
  });

  it.each(['I see..', 'hmm...', 'not sure…']) (
    'does not treat punctuation inside normal text as wakeup: %s',
    (prompt) => {
      expect(classifyPromptBehavior(prompt).isWakeup).toBe(false);
    },
  );

  it('limits wakeup classification to short prompts', () => {
    expect(
      classifyPromptBehavior(`你还在吗${'。'.repeat(40)}`).isWakeup,
    ).toBe(false);
  });

  it('returns independent booleans and a version without prompt content', () => {
    const result = classifyPromptBehavior('this sucks, keep going');
    expect(result).toEqual({
      isNegative: true,
      isKeepGoing: true,
      isWakeup: false,
      classifierVersion: PROMPT_BEHAVIOR_CLASSIFIER_VERSION,
    });
    expect(result).not.toHaveProperty('prompt');
    expect(result).not.toHaveProperty('text');
  });

  it('versions the expanded rules and keeps the scan bounded', () => {
    expect(PROMPT_BEHAVIOR_CLASSIFIER_VERSION).toBe('prompt_behavior_v5');
    expect(classifyPromptBehavior(`${'x'.repeat(2000)} this sucks`).isNegative)
      .toBe(false);
  });
});
