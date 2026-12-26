/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const AUTOFIX_CI_PROMPT_TRIGGER =
  /(?:^|[\s"'`([])\/autofix-ci(?=$|[\s"'`)\],.:;!?])/;

export function shouldAutoEnableAutofixCiTool(prompt: string): boolean {
  return AUTOFIX_CI_PROMPT_TRIGGER.test(prompt);
}
