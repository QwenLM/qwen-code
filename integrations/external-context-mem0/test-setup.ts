/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// A runner behind an egress proxy exports NODE_USE_ENV_PROXY, which makes
// every spawned node print `[UNDICI-EHPA] EnvHttpProxyAgent is experimental`
// before the code under test runs. Suites that assert a child's stderr is
// empty then measure the host's proxy switch instead of the code. Append the
// one warning code to whatever the run already carries (the CI memory
// ceiling lives here too); every other warning still reaches the children.
process.env['NODE_OPTIONS'] =
  `${process.env['NODE_OPTIONS'] ?? ''} --disable-warning=UNDICI-EHPA`.trim();
