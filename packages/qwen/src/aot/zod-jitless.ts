/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// An AOT executable has no JIT, so the parsers zod generates with
// `new Function` are only interpreted; its jitless parsers are compiled ahead of
// time. zod reads this when a schema is created, so this must be the first
// import. Every copy of zod 4 in the executable shares this one object, which
// is why it is not set through one copy's `z.config()`.
const shared = globalThis as { __zod_globalConfig?: { jitless?: boolean } };
shared.__zod_globalConfig = { ...shared.__zod_globalConfig, jitless: true };
