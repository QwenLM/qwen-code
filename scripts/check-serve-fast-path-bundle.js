#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_METAFILE_PATH = resolve('dist/esbuild.json');
const METAFILE_BUILD_COMMAND =
  'node scripts/clean-package-build-artifacts.js && npm run build -- --cli-only && cross-env DEV=true npm run bundle';
const ENTRY_OUTPUT = 'dist/cli.js';
const ENTRY_INPUT = 'packages/cli/src/cli.ts';
const SERVE_PRE_LISTEN_ROOTS = [
  {
    label: 'serve fast path entry',
    suffixes: [
      'packages/serve/src/fast-path.ts',
      'packages/serve/dist/fast-path.js',
    ],
  },
  {
    label: 'serve fast path settings',
    suffixes: [
      'packages/serve/src/fast-path-settings.ts',
      'packages/serve/dist/fast-path-settings.js',
    ],
  },
  {
    label: 'run qwen serve entry',
    suffixes: [
      'packages/serve/src/run-qwen-serve.ts',
      'packages/serve/dist/run-qwen-serve.js',
    ],
  },
];

const ACP_RUNTIME_ROOT = {
  label: 'ACP agent runtime',
  suffixes: [
    'packages/cli/src/acp-integration/acpAgent.ts',
    'packages/cli/dist/src/acp-integration/acpAgent.js',
  ],
};

// Shared by every list below that forbids these modules: a stale suffix would
// match nothing and let the guard pass a closure it no longer checks.
const GEMINI_RUNTIME_INPUT = {
  label: 'Gemini runtime',
  suffixes: ['packages/cli/src/llm.tsx', 'packages/cli/dist/src/llm.js'],
};

const ACP_STARTUP_PROFILER_INPUT = {
  label: 'ACP startup profiler',
  suffixes: [
    'packages/cli/src/utils/acp-startup-profiler.ts',
    'packages/cli/dist/src/utils/acp-startup-profiler.js',
  ],
};

// The telemetry protocol split (issue #7264) keeps the OTLP exporter chains
// behind dynamic import()s inside sdk-impl.ts itself. Its static closure may
// keep NodeSDK and the instrumentations, but must not reach the gRPC cluster
// or the shared OTLP serialization layer, which only the protocol modules
// (sdk-exporters-grpc.ts / sdk-exporters-http.ts) are allowed to load.
const SDK_IMPL_ROOT = {
  label: 'telemetry sdk-impl',
  suffixes: [
    'packages/core/src/telemetry/sdk-impl.ts',
    'packages/core/dist/src/telemetry/sdk-impl.js',
  ],
};

const FORBIDDEN_SOURCE_INPUTS = [
  {
    label: 'SDK daemon root barrel',
    suffixes: [
      'packages/sdk-typescript/src/daemon/index.ts',
      'packages/sdk-typescript/dist/daemon/index.js',
    ],
  },
  GEMINI_RUNTIME_INPUT,
  ACP_RUNTIME_ROOT,
  ACP_STARTUP_PROFILER_INPUT,
  {
    label: 'Serve ACP compatibility shim',
    suffixes: [
      'packages/serve/src/acp-session-bridge.ts',
      'packages/serve/dist/acp-session-bridge.js',
    ],
  },
  {
    label: 'ACP bridge runtime',
    suffixes: [
      'packages/acp-bridge/src/bridge.ts',
      'packages/acp-bridge/dist/bridge.js',
      'packages/acp-bridge/src/session/session-control-plane.ts',
      'packages/acp-bridge/dist/session/session-control-plane.js',
      'packages/acp-bridge/src/channel/channel-harness.ts',
      'packages/acp-bridge/dist/channel/channel-harness.js',
    ],
  },
  {
    label: 'ACP bridge client runtime',
    suffixes: [
      'packages/acp-bridge/src/bridgeClient.ts',
      'packages/acp-bridge/dist/bridgeClient.js',
    ],
  },
  {
    label: 'ACP spawnChannel runtime',
    suffixes: [
      'packages/acp-bridge/src/channel/spawnChannel.ts',
      'packages/acp-bridge/dist/channel/spawnChannel.js',
    ],
  },
  {
    label: 'ACP permission mediator runtime',
    suffixes: [
      'packages/acp-bridge/src/permission/permissionMediator.ts',
      'packages/acp-bridge/dist/permission/permissionMediator.js',
    ],
  },
  {
    label: 'ACP compaction engine runtime',
    suffixes: [
      'packages/acp-bridge/src/replay/compactionEngine.ts',
      'packages/acp-bridge/dist/replay/compactionEngine.js',
    ],
  },
  {
    label: 'Core shell tool runtime',
    suffixes: [
      'packages/core/src/tools/shell.ts',
      'packages/core/dist/src/tools/shell.js',
    ],
  },
];

const FORBIDDEN_VENDOR_PACKAGES = [
  { label: 'glob vendor package', packageName: 'glob' },
  { label: 'chokidar vendor package', packageName: 'chokidar' },
  { label: '@iarna/toml vendor package', packageName: '@iarna/toml' },
  { label: 'fzf vendor package', packageName: 'fzf' },
];

const INK_UI_PACKAGE = { label: 'Ink TUI runtime', packageName: 'ink' };
const REACT_UI_PACKAGE = { label: 'React runtime', packageName: 'react' };

const FORBIDDEN_ACP_UI_PACKAGES = [
  INK_UI_PACKAGE,
  REACT_UI_PACKAGE,
  { label: 'React reconciler runtime', packageName: 'react-reconciler' },
  { label: 'Yoga layout runtime', packageName: 'yoga-layout' },
];

// Heavy telemetry SDK packages must stay behind the dynamic import() in
// packages/core/src/telemetry/sdk.ts (issue #4748). Cheap packages that are
// legitimately eager (@opentelemetry/api, semantic-conventions, core,
// resources, api-logs) are intentionally NOT listed.
//
// The protocol-chain subset is additionally forbidden from the sdk-impl
// static closure (issue #7264). Both the gRPC and HTTP exporter packages are
// listed explicitly so the guard is self-describing and survives upstream
// dependency restructuring; @opentelemetry/otlp-transformer (the serialization
// layer both chains share) and @opentelemetry/otlp-exporter-base stay listed as
// belt-and-suspenders for a static re-import of either protocol module.
const FORBIDDEN_OTLP_PROTOCOL_PACKAGES = [
  { label: 'gRPC runtime', packageName: '@grpc/grpc-js' },
  { label: 'gRPC proto loader', packageName: '@grpc/proto-loader' },
  { label: 'protobufjs runtime', packageName: 'protobufjs' },
  {
    label: 'OTLP transformer',
    packageName: '@opentelemetry/otlp-transformer',
  },
  {
    label: 'OTLP exporter base',
    packageName: '@opentelemetry/otlp-exporter-base',
  },
  {
    label: 'OTLP gRPC trace exporter',
    packageName: '@opentelemetry/exporter-trace-otlp-grpc',
  },
  {
    label: 'OTLP gRPC log exporter',
    packageName: '@opentelemetry/exporter-logs-otlp-grpc',
  },
  {
    label: 'OTLP gRPC metric exporter',
    packageName: '@opentelemetry/exporter-metrics-otlp-grpc',
  },
  {
    label: 'OTLP HTTP trace exporter',
    packageName: '@opentelemetry/exporter-trace-otlp-http',
  },
  {
    label: 'OTLP HTTP log exporter',
    packageName: '@opentelemetry/exporter-logs-otlp-http',
  },
  {
    label: 'OTLP HTTP metric exporter',
    packageName: '@opentelemetry/exporter-metrics-otlp-http',
  },
];

const FORBIDDEN_ACP_TELEMETRY_PACKAGES = [
  ...FORBIDDEN_OTLP_PROTOCOL_PACKAGES,
  { label: 'OTel NodeSDK', packageName: '@opentelemetry/sdk-node' },
  {
    label: 'OTel HTTP instrumentation',
    packageName: '@opentelemetry/instrumentation-http',
  },
  {
    label: 'OTel undici instrumentation',
    packageName: '@opentelemetry/instrumentation-undici',
  },
];

const FORBIDDEN_ACP_PACKAGES = [
  ...FORBIDDEN_ACP_UI_PACKAGES,
  ...FORBIDDEN_ACP_TELEMETRY_PACKAGES,
  // undici loads behind dynamic import()s at its use sites (issue #7264
  // candidate 4); a static re-import anywhere in the ACP closure would pull
  // ~1 MiB per bundled copy back into every cold start.
  { label: 'undici vendor package', packageName: 'undici' },
  // Provider implementations and MCP discovery load the Google GenAI SDK on
  // first use (issue #7264 candidate 3). Keep the SDK out of the ACP bootstrap
  // closure.
  { label: 'Google GenAI SDK', packageName: '@google/genai' },
  // The MCP client loads its Google credential providers only for servers
  // configured with them (issue #16234).
  { label: 'Google auth library', packageName: 'google-auth-library' },
  // Encoding tables, terminal emulation, and git orchestration load at their
  // first real use (issue #7264 candidate 5).
  { label: 'iconv-lite encoding tables', packageName: 'iconv-lite' },
  { label: 'xterm headless runtime', packageName: '@xterm/headless' },
  { label: 'simple-git runtime', packageName: 'simple-git' },
  { label: 'comment-json parser', packageName: 'comment-json' },
  { label: 'esprima parser', packageName: 'esprima' },
  {
    label: 'jsonc-parser UMD build',
    packageName: 'jsonc-parser/lib/umd',
  },
];

const FORBIDDEN_ENTRY_BOOTSTRAP_SOURCE_INPUTS = [
  {
    label: 'Core package barrel',
    suffixes: [
      'packages/core/index.ts',
      'packages/core/dist/index.js',
      'packages/core/src/index.ts',
      'packages/core/dist/src/index.js',
    ],
  },
  {
    label: 'Core config runtime',
    suffixes: [
      'packages/core/src/config/config.ts',
      'packages/core/dist/src/config/config.js',
    ],
  },
  GEMINI_RUNTIME_INPUT,
  ACP_RUNTIME_ROOT,
  ACP_STARTUP_PROFILER_INPUT,
];

const FORBIDDEN_ENTRY_BOOTSTRAP_PACKAGES = [
  { label: 'yargs CLI parser', packageName: 'yargs' },
  INK_UI_PACKAGE,
  REACT_UI_PACKAGE,
];

const MANAGED_RUNTIME_WORKER_ROOT = {
  label: 'Managed Runtime attestation worker',
  suffixes: [
    'packages/serve/src/managed-runtime-attestation-worker.ts',
    'packages/serve/dist/managed-runtime-attestation-worker.js',
  ],
};

const MANAGED_WORKER_TOOLSET_ROOT = {
  label: 'Managed Runtime lazy toolset',
  suffixes: [
    'packages/serve/src/managed-tool-set-cache.ts',
    'packages/serve/dist/managed-tool-set-cache.js',
    'packages/serve/src/managed-worker-tool-config.ts',
    'packages/serve/dist/managed-worker-tool-config.js',
    'packages/serve/src/managed-runtime-toolset.ts',
    'packages/serve/dist/managed-runtime-toolset.js',
  ],
};

const MANAGED_CSI_FILE_COMPOSER_ROOT = {
  label: 'Managed CSI file composer',
  suffixes: [
    'packages/serve/src/managed-csi-file-composer.ts',
    'packages/serve/dist/managed-csi-file-composer.js',
  ],
};

const MANAGED_CSI_WORKER_ROOT = {
  label: 'Managed CSI worker routes',
  suffixes: [
    'packages/serve/src/managed-csi-worker.ts',
    'packages/serve/dist/managed-csi-worker.js',
  ],
};

const FORBIDDEN_MANAGED_CSI_WORKER_PACKAGES = [
  ...FORBIDDEN_ACP_UI_PACKAGES,
  { label: 'Express HTTP framework', packageName: 'express' },
  { label: 'iconv-lite encoding tables', packageName: 'iconv-lite' },
  { label: 'mime-db media-type tables', packageName: 'mime-db' },
  { label: 'qs query-string parser', packageName: 'qs' },
  { label: 'body-parser body middleware', packageName: 'body-parser' },
];

const CORE_BARREL_INPUT = FORBIDDEN_ENTRY_BOOTSTRAP_SOURCE_INPUTS[0];
const CORE_CONFIG_INPUT = FORBIDDEN_ENTRY_BOOTSTRAP_SOURCE_INPUTS[1];

const FORBIDDEN_EAGER_CORE_TOOL_INPUTS = [
  {
    label: 'Core shell tool runtime',
    suffixes: [
      'packages/core/src/tools/shell.ts',
      'packages/core/dist/src/tools/shell.js',
    ],
  },
  {
    label: 'Core read-file tool runtime',
    suffixes: [
      'packages/core/src/tools/read-file.ts',
      'packages/core/dist/src/tools/read-file.js',
    ],
  },
  {
    label: 'Core write-file tool runtime',
    suffixes: [
      'packages/core/src/tools/write-file.ts',
      'packages/core/dist/src/tools/write-file.js',
    ],
  },
  {
    label: 'Core edit tool runtime',
    suffixes: [
      'packages/core/src/tools/edit.ts',
      'packages/core/dist/src/tools/edit.js',
    ],
  },
  {
    label: 'Core glob tool runtime',
    suffixes: [
      'packages/core/src/tools/glob.ts',
      'packages/core/dist/src/tools/glob.js',
    ],
  },
  {
    label: 'Core web-fetch tool runtime',
    suffixes: [
      'packages/core/src/tools/web-fetch.ts',
      'packages/core/dist/src/tools/web-fetch.js',
    ],
  },
  {
    label: 'Core todoWrite tool runtime',
    suffixes: [
      'packages/core/src/tools/todoWrite.ts',
      'packages/core/dist/src/tools/todoWrite.js',
    ],
  },
  {
    label: 'Core record-artifact tool runtime',
    suffixes: [
      'packages/core/src/tools/record-artifact.ts',
      'packages/core/dist/src/tools/record-artifact.js',
    ],
  },
  {
    label: 'Managed automation-gate tool runtime',
    suffixes: [
      'packages/serve/src/managed-automation-gate-tool.ts',
      'packages/serve/dist/managed-automation-gate-tool.js',
    ],
  },
];

const FORBIDDEN_MANAGED_WORKER_SOURCE_INPUTS = [
  CORE_BARREL_INPUT,
  CORE_CONFIG_INPUT,
  GEMINI_RUNTIME_INPUT,
  ACP_RUNTIME_ROOT,
  MANAGED_WORKER_TOOLSET_ROOT,
  ...FORBIDDEN_EAGER_CORE_TOOL_INPUTS,
  {
    label: 'Managed CSI worker runtime',
    suffixes: [
      'packages/serve/src/managed-csi-file-worker.ts',
      'packages/serve/dist/managed-csi-file-worker.js',
      'packages/serve/src/managed-csi-mount.ts',
      'packages/serve/dist/managed-csi-mount.js',
      'packages/serve/src/managed-csi-worker.ts',
      'packages/serve/dist/managed-csi-worker.js',
    ],
  },
  {
    label: 'Managed external storage/publication runtime',
    suffixes: [
      'packages/serve/src/managed-external-storage.ts',
      'packages/serve/dist/managed-external-storage.js',
      'packages/serve/src/managed-external-publication.ts',
      'packages/serve/dist/managed-external-publication.js',
    ],
  },
  {
    label: 'Managed interactive terminal runtime',
    suffixes: [
      'packages/serve/src/managed-runtime-terminal.ts',
      'packages/serve/dist/managed-runtime-terminal.js',
      'packages/serve/src/managed-terminal-routes.ts',
      'packages/serve/dist/managed-terminal-routes.js',
      'packages/serve/src/managed-user-shell-routes.ts',
      'packages/serve/dist/managed-user-shell-routes.js',
    ],
  },
  {
    label: 'Managed extension runtime',
    suffixes: [
      'packages/serve/src/managed-extension-runtime.ts',
      'packages/serve/dist/managed-extension-runtime.js',
      'packages/serve/src/managed-extension-command-runtime.ts',
      'packages/serve/dist/managed-extension-command-runtime.js',
      'packages/serve/src/managed-extension-context-setup.ts',
      'packages/serve/dist/managed-extension-context-setup.js',
      'packages/core/src/extension/managed-package.ts',
      'packages/core/dist/src/extension/managed-package.js',
    ],
  },
  {
    label: 'Managed MCP runtime',
    suffixes: [
      'packages/serve/src/managed-mcp-runtime.ts',
      'packages/serve/dist/managed-mcp-runtime.js',
    ],
  },
  {
    label: 'Managed Hook runtime',
    suffixes: [
      'packages/serve/src/managed-hook-runtime.ts',
      'packages/serve/dist/managed-hook-runtime.js',
    ],
  },
  {
    label: 'Managed provider worker runtime',
    suffixes: [
      'packages/serve/src/managed-runtime-provider-worker.ts',
      'packages/serve/dist/managed-runtime-provider-worker.js',
    ],
  },
];

const FORBIDDEN_MANAGED_WORKER_PACKAGES = [
  ...FORBIDDEN_ACP_UI_PACKAGES,
  { label: 'Express HTTP framework', packageName: 'express' },
  { label: 'iconv-lite encoding tables', packageName: 'iconv-lite' },
  { label: 'mime-db media-type tables', packageName: 'mime-db' },
  { label: 'qs query-string parser', packageName: 'qs' },
  { label: 'OpenAI SDK', packageName: 'openai' },
  { label: 'Google GenAI SDK', packageName: '@google/genai' },
  { label: 'Google auth library', packageName: 'google-auth-library' },
  { label: 'MCP SDK', packageName: '@modelcontextprotocol/sdk' },
  { label: 'zod schema runtime', packageName: 'zod' },
  { label: 'ajv schema validator', packageName: 'ajv' },
  { label: 'glob vendor package', packageName: 'glob' },
  { label: 'chokidar vendor package', packageName: 'chokidar' },
  { label: 'OTel NodeSDK', packageName: '@opentelemetry/sdk-node' },
];

const FORBIDDEN_MANAGED_TOOLSET_SOURCE_INPUTS = [
  CORE_BARREL_INPUT,
  CORE_CONFIG_INPUT,
  GEMINI_RUNTIME_INPUT,
  ACP_RUNTIME_ROOT,
  ...FORBIDDEN_EAGER_CORE_TOOL_INPUTS,
];

const FORBIDDEN_MANAGED_TOOLSET_PACKAGES = [
  ...FORBIDDEN_ACP_UI_PACKAGES,
  { label: 'OpenAI SDK', packageName: 'openai' },
  { label: 'Google GenAI SDK', packageName: '@google/genai' },
  { label: 'Google auth library', packageName: 'google-auth-library' },
  { label: 'MCP SDK', packageName: '@modelcontextprotocol/sdk' },
  { label: 'zod schema runtime', packageName: 'zod' },
  { label: 'ajv schema validator', packageName: 'ajv' },
  { label: 'yaml parser', packageName: 'yaml' },
  { label: 'marked markdown parser', packageName: 'marked' },
  { label: 'entities HTML codec', packageName: 'entities' },
];

const FORBIDDEN_MANAGED_CSI_COMPOSER_SOURCE_INPUTS = [
  CORE_BARREL_INPUT,
  CORE_CONFIG_INPUT,
  GEMINI_RUNTIME_INPUT,
  ACP_RUNTIME_ROOT,
];

const FORBIDDEN_MANAGED_CSI_COMPOSER_PACKAGES = [
  ...FORBIDDEN_ACP_UI_PACKAGES,
  { label: 'OpenAI SDK', packageName: 'openai' },
  { label: 'Google GenAI SDK', packageName: '@google/genai' },
  { label: 'Google auth library', packageName: 'google-auth-library' },
  { label: 'MCP SDK', packageName: '@modelcontextprotocol/sdk' },
  { label: 'zod schema runtime', packageName: 'zod' },
];

export function normalizeMetafilePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function inputMatchesSuffix(input, suffix) {
  const normalizedInput = normalizeMetafilePath(input);
  return normalizedInput === suffix || normalizedInput.endsWith(`/${suffix}`);
}

function inputMatchesAnySuffix(input, suffixes) {
  return suffixes.some((suffix) => inputMatchesSuffix(input, suffix));
}

function inputMatchesPackage(input, packageName) {
  const normalizedInput = normalizeMetafilePath(input);
  const marker = `node_modules/${packageName}/`;
  return (
    normalizedInput === `node_modules/${packageName}` ||
    normalizedInput.includes(marker)
  );
}

function normalizeOutputs(metafile) {
  return new Map(
    Object.entries(metafile.outputs ?? {}).map(([outputPath, output]) => [
      normalizeMetafilePath(outputPath),
      output,
    ]),
  );
}

function findServePreListenRootOutputs(outputs) {
  const rootOutputs = [];
  const missingRoots = [];

  for (const root of SERVE_PRE_LISTEN_ROOTS) {
    let matchedOutput;
    for (const [outputPath, output] of outputs) {
      for (const input of Object.keys(output.inputs ?? {})) {
        if (inputMatchesAnySuffix(input, root.suffixes)) {
          matchedOutput = outputPath;
          break;
        }
      }
      if (matchedOutput) break;
    }

    if (matchedOutput) {
      rootOutputs.push(matchedOutput);
    } else {
      missingRoots.push(`${root.label} (${root.suffixes.join(' or ')})`);
    }
  }

  if (missingRoots.length > 0) {
    throw new Error(
      'Could not find bundled outputs for serve pre-listen roots:\n' +
        missingRoots.map((root) => `- ${root}`).join('\n') +
        `\nRun \`${METAFILE_BUILD_COMMAND}\` to produce the metafile.`,
    );
  }

  return [...new Set(rootOutputs)];
}

function collectStaticClosure(outputs, entryOutputs) {
  const queue = [...entryOutputs];
  const closure = new Set(queue);
  const parent = new Map();

  for (let i = 0; i < queue.length; i++) {
    const outputPath = queue[i];
    const output = outputs.get(outputPath);
    for (const bundledImport of output?.imports ?? []) {
      if (bundledImport.external) continue;
      if (bundledImport.kind === 'dynamic-import') continue;

      const importedOutput = normalizeMetafilePath(bundledImport.path);
      if (!outputs.has(importedOutput) || closure.has(importedOutput)) {
        continue;
      }

      closure.add(importedOutput);
      parent.set(importedOutput, outputPath);
      queue.push(importedOutput);
    }
  }

  return { closure, parent };
}

function buildImportPath(entryOutputs, outputPath, parent) {
  const roots = new Set(entryOutputs);
  const reversed = [outputPath];
  let current = outputPath;
  while (!roots.has(current)) {
    current = parent.get(current);
    if (!current) break;
    reversed.push(current);
  }
  return reversed.reverse();
}

export function findAcpImportBoundaryOffenders(metafile) {
  return findRootClosureOffenders(
    metafile,
    ACP_RUNTIME_ROOT,
    FORBIDDEN_ACP_PACKAGES,
  );
}

export function findSdkImplProtocolOffenders(metafile) {
  return findRootClosureOffenders(
    metafile,
    SDK_IMPL_ROOT,
    FORBIDDEN_OTLP_PROTOCOL_PACKAGES,
  );
}

function findRootClosureOffenders(metafile, root, forbiddenPackages) {
  const outputs = normalizeOutputs(metafile);
  let entryOutput;

  for (const [outputPath, output] of outputs) {
    const inputs = Object.keys(output.inputs ?? {});
    if (inputs.some((input) => inputMatchesAnySuffix(input, root.suffixes))) {
      entryOutput = outputPath;
      break;
    }
  }

  if (!entryOutput) {
    throw new Error(
      `Could not find bundled output for ${root.label} ` +
        `(${root.suffixes.join(' or ')}).\n` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to produce the metafile.`,
    );
  }

  const entryOutputs = [entryOutput];
  const { closure, parent } = collectStaticClosure(outputs, entryOutputs);
  const offenders = [];
  const seen = new Set();

  for (const outputPath of closure) {
    const output = outputs.get(outputPath);
    for (const input of Object.keys(output?.inputs ?? {})) {
      const match = forbiddenPackages.find(({ packageName }) =>
        inputMatchesPackage(input, packageName),
      );
      if (!match) continue;
      const key = `${match.label}\0${outputPath}`;
      if (seen.has(key)) continue;
      seen.add(key);

      offenders.push({
        label: match.label,
        matchedInput: normalizeMetafilePath(input),
        outputPath,
        bytes: output?.bytes ?? 0,
        importPath: buildImportPath(entryOutputs, outputPath, parent),
      });
    }
  }

  return offenders;
}

export function findEntryBootstrapOffenders(metafile) {
  const outputs = normalizeOutputs(metafile);
  if (!outputs.has(ENTRY_OUTPUT)) {
    throw new Error(
      `Missing ${ENTRY_OUTPUT} in the esbuild metafile. ` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to regenerate it.`,
    );
  }

  return collectClosureOffenders(
    outputs,
    [ENTRY_OUTPUT],
    FORBIDDEN_ENTRY_BOOTSTRAP_SOURCE_INPUTS,
    FORBIDDEN_ENTRY_BOOTSTRAP_PACKAGES,
  );
}

function findRootOutputs(outputs, root) {
  const matches = [];
  for (const [outputPath, output] of outputs) {
    const inputs = Object.keys(output.inputs ?? {});
    if (inputs.some((input) => inputMatchesAnySuffix(input, root.suffixes))) {
      matches.push(outputPath);
    }
  }
  if (matches.length) return matches;
  throw new Error(
    `Could not find bundled output for ${root.label} ` +
      `(${root.suffixes.join(' or ')}).\n` +
      `Run \`${METAFILE_BUILD_COMMAND}\` to produce the metafile.`,
  );
}

export function findManagedRuntimeWorkerOffenders(metafile) {
  const outputs = normalizeOutputs(metafile);
  return collectClosureOffenders(
    outputs,
    findRootOutputs(outputs, MANAGED_RUNTIME_WORKER_ROOT),
    FORBIDDEN_MANAGED_WORKER_SOURCE_INPUTS,
    FORBIDDEN_MANAGED_WORKER_PACKAGES,
  );
}

export function findManagedWorkerToolsetOffenders(metafile) {
  const outputs = normalizeOutputs(metafile);
  return collectClosureOffenders(
    outputs,
    findRootOutputs(outputs, MANAGED_WORKER_TOOLSET_ROOT),
    FORBIDDEN_MANAGED_TOOLSET_SOURCE_INPUTS,
    FORBIDDEN_MANAGED_TOOLSET_PACKAGES,
  );
}

export function findManagedCsiFileComposerOffenders(metafile) {
  const outputs = normalizeOutputs(metafile);
  return collectClosureOffenders(
    outputs,
    findRootOutputs(outputs, MANAGED_CSI_FILE_COMPOSER_ROOT),
    FORBIDDEN_MANAGED_CSI_COMPOSER_SOURCE_INPUTS,
    FORBIDDEN_MANAGED_CSI_COMPOSER_PACKAGES,
  );
}

export function findManagedCsiWorkerOffenders(metafile) {
  const outputs = normalizeOutputs(metafile);
  return collectClosureOffenders(
    outputs,
    findRootOutputs(outputs, MANAGED_CSI_WORKER_ROOT),
    [],
    FORBIDDEN_MANAGED_CSI_WORKER_PACKAGES,
  );
}

export function findServeFastPathBundleOffenders(metafile) {
  const outputs = normalizeOutputs(metafile);
  const entryOutputs = findServePreListenRootOutputs(outputs);
  return collectClosureOffenders(
    outputs,
    entryOutputs,
    FORBIDDEN_SOURCE_INPUTS,
    FORBIDDEN_VENDOR_PACKAGES,
  );
}

function collectClosureOffenders(
  outputs,
  entryOutputs,
  forbiddenSources,
  forbiddenPackages,
) {
  const { closure, parent } = collectStaticClosure(outputs, entryOutputs);
  const offenders = [];
  const seen = new Set();

  for (const outputPath of closure) {
    const output = outputs.get(outputPath);
    const inputs = Object.keys(output?.inputs ?? {});

    for (const input of inputs) {
      const sourceMatch = forbiddenSources.find(({ suffixes }) =>
        inputMatchesAnySuffix(input, suffixes),
      );
      if (sourceMatch) {
        addOffender(
          sourceMatch.label,
          normalizeMetafilePath(input),
          outputPath,
        );
      }

      const vendorMatch = forbiddenPackages.find(({ packageName }) =>
        inputMatchesPackage(input, packageName),
      );
      if (vendorMatch) {
        addOffender(
          vendorMatch.label,
          normalizeMetafilePath(input),
          outputPath,
        );
      }
    }
  }

  return offenders;

  function addOffender(label, matchedInput, outputPath) {
    const key = `${label}\0${matchedInput}\0${outputPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    offenders.push({
      label,
      matchedInput,
      outputPath,
      bytes: outputs.get(outputPath)?.bytes ?? 0,
      importPath: buildImportPath(entryOutputs, outputPath, parent),
    });
  }
}

export function formatServeFastPathBundleOffenders(offenders) {
  return offenders
    .map((offender) => {
      const importPath = offender.importPath.join(' -> ');
      return [
        `- ${offender.label}`,
        `  input: ${offender.matchedInput}`,
        `  output: ${offender.outputPath} (${offender.bytes} bytes)`,
        `  static path: ${importPath}`,
      ].join('\n');
    })
    .join('\n');
}

function readMetafile(metafilePath) {
  if (!existsSync(metafilePath)) {
    throw new Error(
      `Missing esbuild metafile at ${metafilePath}. ` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to produce it.`,
    );
  }

  try {
    return JSON.parse(readFileSync(metafilePath, 'utf8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid esbuild metafile at ${metafilePath}: ${reason}. ` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to regenerate it.`,
    );
  }
}

export function checkServeFastPathBundle({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findServeFastPathBundleOffenders(
    readMetafile(metafilePath),
  );
  return { ok: offenders.length === 0, offenders };
}

export function checkAcpImportBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findAcpImportBoundaryOffenders(readMetafile(metafilePath));
  return { ok: offenders.length === 0, offenders };
}

export function checkSdkImplProtocolBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findSdkImplProtocolOffenders(readMetafile(metafilePath));
  return { ok: offenders.length === 0, offenders };
}

export function checkEntryBootstrapBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findEntryBootstrapOffenders(readMetafile(metafilePath));
  return { ok: offenders.length === 0, offenders };
}

export function checkManagedRuntimeWorkerBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findManagedRuntimeWorkerOffenders(
    readMetafile(metafilePath),
  );
  return { ok: offenders.length === 0, offenders };
}

export function checkManagedWorkerToolsetBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findManagedWorkerToolsetOffenders(
    readMetafile(metafilePath),
  );
  return { ok: offenders.length === 0, offenders };
}

export function checkManagedCsiFileComposerBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findManagedCsiFileComposerOffenders(
    readMetafile(metafilePath),
  );
  return { ok: offenders.length === 0, offenders };
}

export function checkManagedCsiWorkerBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findManagedCsiWorkerOffenders(readMetafile(metafilePath));
  return { ok: offenders.length === 0, offenders };
}

/**
 * `cli.ts` bootstraps only when it is the main module, comparing
 * `import.meta.url` against `process.argv[1]`. The bundle is built with
 * `splitting: true`, so a *static* `import ... from './cli.js'` in any module
 * the entry loads lazily (e.g. `llm.tsx`) makes esbuild move the entry's
 * body into a shared chunk and leave `dist/cli.js` as a re-export stub. Inside
 * a chunk that comparison can never hold, so the bundled CLI exits 0 without
 * running anything — with `tsc`, eslint and every src-based unit test still
 * green. Assert the entry module still compiles into the entry output.
 */
export function checkEntryBootstrapIntact({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const metafile = readMetafile(metafilePath);
  const output = metafile?.outputs?.[ENTRY_OUTPUT];
  if (!output) {
    throw new Error(
      `Missing ${ENTRY_OUTPUT} in the esbuild metafile at ${metafilePath}. ` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to regenerate it.`,
    );
  }

  const inputs = Object.keys(output.inputs ?? {});
  return { ok: inputs.includes(ENTRY_INPUT), inputs };
}

function main() {
  try {
    const serveResult = checkServeFastPathBundle();
    if (!serveResult.ok) {
      console.error(
        'Serve fast-path bundle closure includes pre-listen runtime modules:\n' +
          formatServeFastPathBundleOffenders(serveResult.offenders),
      );
      process.exitCode = 1;
    }

    const acpResult = checkAcpImportBoundary();
    if (!acpResult.ok) {
      console.error(
        'ACP static import closure includes forbidden runtime modules:\n' +
          formatServeFastPathBundleOffenders(acpResult.offenders),
      );
      process.exitCode = 1;
    }

    const sdkImplResult = checkSdkImplProtocolBoundary();
    if (!sdkImplResult.ok) {
      console.error(
        'Telemetry sdk-impl static closure includes OTLP protocol chain modules:\n' +
          formatServeFastPathBundleOffenders(sdkImplResult.offenders),
      );
      process.exitCode = 1;
    }

    const entryResult = checkEntryBootstrapIntact();
    if (!entryResult.ok) {
      console.error(
        `${ENTRY_OUTPUT} no longer contains ${ENTRY_INPUT} — esbuild code ` +
          'splitting hoisted the entry into a shared chunk, so its\n' +
          '`import.meta.url === pathToFileURL(process.argv[1]).href` guard ' +
          'can never match and the bundled CLI\nwould exit 0 without running. ' +
          'Cause: a module the entry loads lazily now statically imports ' +
          "'./cli.js'.\nMove the shared helper into a leaf module and import " +
          `that from both sides instead.\nCurrent ${ENTRY_OUTPUT} inputs: ` +
          `${entryResult.inputs.length === 0 ? '(none)' : entryResult.inputs.join(', ')}`,
      );
      process.exitCode = 1;
    }

    const entryBoundaryResult = checkEntryBootstrapBoundary();
    if (!entryBoundaryResult.ok) {
      console.error(
        'CLI bootstrap entry static closure includes forbidden runtime modules:\n' +
          formatServeFastPathBundleOffenders(entryBoundaryResult.offenders),
      );
      process.exitCode = 1;
    }

    const managedWorkerResult = checkManagedRuntimeWorkerBoundary();
    if (!managedWorkerResult.ok) {
      console.error(
        'Managed Runtime worker static closure includes forbidden or lazy-only modules:\n' +
          formatServeFastPathBundleOffenders(managedWorkerResult.offenders),
      );
      process.exitCode = 1;
    }

    const managedToolsetResult = checkManagedWorkerToolsetBoundary();
    if (!managedToolsetResult.ok) {
      console.error(
        'Managed Runtime lazy toolset static closure includes forbidden heavy modules:\n' +
          formatServeFastPathBundleOffenders(managedToolsetResult.offenders),
      );
      process.exitCode = 1;
    }

    const managedCsiComposerResult = checkManagedCsiFileComposerBoundary();
    if (!managedCsiComposerResult.ok) {
      console.error(
        'Managed CSI file composer static closure includes forbidden heavy modules:\n' +
          formatServeFastPathBundleOffenders(
            managedCsiComposerResult.offenders,
          ),
      );
      process.exitCode = 1;
    }

    const managedCsiWorkerResult = checkManagedCsiWorkerBoundary();
    if (!managedCsiWorkerResult.ok) {
      console.error(
        'Managed CSI worker routes static closure includes forbidden heavy modules:\n' +
          formatServeFastPathBundleOffenders(managedCsiWorkerResult.offenders),
      );
      process.exitCode = 1;
    }

    if (
      serveResult.ok &&
      acpResult.ok &&
      sdkImplResult.ok &&
      entryResult.ok &&
      entryBoundaryResult.ok &&
      managedWorkerResult.ok &&
      managedToolsetResult.ok &&
      managedCsiComposerResult.ok &&
      managedCsiWorkerResult.ok
    ) {
      console.log('Startup bundle closure checks passed.');
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main();
}
