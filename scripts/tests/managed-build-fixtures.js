/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  GENERATED_API_RELATIVE_PATH,
  OPENAPI_SPEC_RELATIVE_PATH,
} from '../managed-build.js';

export const FAKE_JAR_BYTES = Buffer.from('504b03040000fakejar', 'hex');

export function writeText(root, relPath, content = 'x') {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

export function writeBytes(root, relPath, content) {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

export function createFixtureRepo(root) {
  writeText(
    root,
    'package.json',
    JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.0' }),
  );
  writeText(
    root,
    'packages/core/package.json',
    JSON.stringify({
      name: '@qwen-code/qwen-code-core',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.js',
        },
        './shellResult': {
          types: './dist/src/utils/shell-result.d.ts',
          import: './dist/src/utils/shell-result.js',
        },
        './*': './dist/src/*',
        './dist/*': './dist/*',
        './src/*': './src/*',
      },
    }),
  );
  writeText(
    root,
    'packages/core/src/managed-runtime/session.ts',
    'export const session = 1;\n',
  );
  writeText(
    root,
    'packages/core/src/managed-runtime/contracts/v1.json',
    '{"version":1}\n',
  );
  writeText(
    root,
    'packages/core/src/managed-runtime/managed-permission-rules.ts',
    'export const parseManagedPermissionRules = () => [];\n',
  );
  writeText(
    root,
    'packages/core/src/utils/shell-result.ts',
    'export const isShellResultDisplay = () => false;\n',
  );
  writeText(root, 'packages/settings/src/index.ts', 'export const cfg = 1;\n');
  writeText(
    root,
    'packages/serve/src/managed-local-serve.ts',
    'export const serve = 1;\n',
  );
  writeText(root, 'packages/cli/src/cli.ts', 'export const cli = 1;\n');
  writeText(root, 'packages/browser-use/src/index.ts', 'export {};\n');
  writeText(root, 'integrations/generated-ui/src/index.ts', 'export {};\n');
  writeText(root, 'packages/acp-protocol/src/index.ts', 'export {};\n');
  writeText(root, 'packages/acp-bridge/src/index.ts', 'export {};\n');
  writeText(
    root,
    'packages/sdk-protocol/src/index.ts',
    "import { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';\nexport { isShellResultDisplay };\n",
  );
  writeText(
    root,
    'packages/sdk-typescript/src/daemon/shellResult.ts',
    "import { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';\nexport { isShellResultDisplay };\n",
  );
  writeText(
    root,
    'packages/sdk-typescript/src/daemon/types.ts',
    'export type DaemonType = string;\n',
  );
  writeText(
    root,
    'packages/web-shell/client/components/managed/rules.ts',
    "import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';\nexport { parseManagedPermissionRules };\n",
  );
  writeText(
    root,
    'packages/web-shell/scripts/generate-managed-agent-api.mjs',
    '// openapi generator script\n',
  );
  writeText(
    root,
    'docs/users/getting-started.md',
    '# Getting started\n\nUser docs.\n',
  );
  writeText(root, 'scripts/build.js', '// fixture build entry\n');
  writeText(root, 'scripts/managed-build.js', '// fixture managed build\n');
  writeText(root, 'scripts/managed-maven.js', '// fixture maven repository\n');
  writeText(root, 'patches/fixture.patch', '+fixture\n');
  writeText(
    root,
    'packages/web-templates/src/index.ts',
    'export const template = 1;\n',
  );
  writeText(
    root,
    'packages/worker-gateway/src/cli.ts',
    'export const gateway = 1;\n',
  );
  writeText(
    root,
    OPENAPI_SPEC_RELATIVE_PATH,
    '{"openapi":"3.1.0","info":{"title":"test","version":"1.0.0"}}\n',
  );
  writeText(
    root,
    'packages/sdk-java/qwencode/pom.xml',
    '<project><groupId>com.alibaba</groupId><artifactId>qwencode-sdk</artifactId><packaging>jar</packaging><version>0.1.0-alpha</version></project>',
  );
  writeText(
    root,
    'packages/sdk-java/qwencode/src/main/java/Sdk.java',
    'class Sdk {}\n',
  );
  writeText(
    root,
    'packages/managed-agent-server/pom.xml',
    '<project><groupId>com.alibaba</groupId><artifactId>qwen-managed-agent-parent</artifactId><version>0.1.0-alpha</version></project>',
  );
  writeText(
    root,
    'packages/managed-agent-server/server/src/main/java/App.java',
    'class App {}\n',
  );
  writeText(
    root,
    'packages/managed-agent-server/server-local/pom.xml',
    '<project><artifactId>qwen-managed-agent-server-local</artifactId></project>',
  );
  writeText(
    root,
    'packages/managed-agent-server/verification/src/test/java/It.java',
    'class It {}\n',
  );
}

export function createFakeCommandRunner(root, m2Repo) {
  const calls = [];
  const runCommand = (command, args, options = {}) => {
    calls.push({
      command,
      args,
      env: options.env,
      cwd: options.cwd,
      capture: options.capture,
    });
    if (command === '/fake/java') {
      return {
        status: 0,
        stdout: '',
        stderr: '    java.specification.version = 21\n',
      };
    }
    if (command === 'mvn' && args[0] === '-v') {
      return {
        status: 0,
        stdout:
          'Apache Maven 3.10.3\nJava version: 21.0.13, vendor: Homebrew\n',
        stderr: '',
      };
    }
    if (command === 'npm' && args.includes('generate:managed-agent-api')) {
      writeText(
        root,
        GENERATED_API_RELATIVE_PATH,
        'export interface paths {}\n',
      );
      return { status: 0 };
    }
    if (command === 'npm' && args.includes('bundle')) {
      writeText(root, 'dist/cli.js', '#!/usr/bin/env node\nconsole.log(1);\n');
      if (existsSync(path.join(root, 'packages/web-shell/dist/index.html'))) {
        writeText(root, 'dist/web-shell/index.html', '<html/>');
      }
      return { status: 0 };
    }
    if (command === 'npm' && args.includes('build:managed-host')) {
      writeText(root, 'packages/web-shell/dist-managed-host/index.js', 'host');
      return { status: 0 };
    }
    if (command === 'corepack') {
      const joined = args.join(' ');
      if (joined.includes('@qwen-code/browser-use')) {
        writeText(root, 'packages/browser-use/dist/index.js', 'export {};\n');
      }
      if (joined.includes('@qwen-code/generated-ui')) {
        writeText(root, 'integrations/generated-ui/dist/bundled-main.js', 'ui');
        writeText(root, 'integrations/generated-ui/dist/app.html', '<html/>');
        writeText(
          root,
          'integrations/generated-ui/dist/skills/generated-ui/SKILL.md',
          '# skill',
        );
        writeText(
          root,
          'integrations/generated-ui/dist/THIRD_PARTY_NOTICES.txt',
          'notices',
        );
      }
      if (joined.includes('@qwen-code/acp-protocol')) {
        const metaSource = path.join(
          root,
          'packages',
          'acp-protocol',
          'src',
          'child',
          'meta-keys.ts',
        );
        writeText(
          root,
          'packages/acp-protocol/dist/index.js',
          existsSync(metaSource)
            ? readFileSync(metaSource, 'utf8')
            : 'export {};\n',
        );
      }
      if (joined.includes('@qwen-code/qwen-code-core')) {
        writeText(root, 'packages/core/dist/index.js', 'export {};\n');
        writeText(root, 'packages/core/dist/index.d.ts', 'export {};\n');
        writeText(root, 'packages/core/dist/.last_build', '');
        writeText(
          root,
          'packages/core/dist/src/utils/shell-result.js',
          readFileSync(
            path.join(root, 'packages/core/src/utils/shell-result.ts'),
            'utf8',
          ),
        );
        writeText(
          root,
          'packages/core/dist/src/utils/shell-result.d.ts',
          'export declare const isShellResultDisplay: () => boolean;\n',
        );
        writeText(
          root,
          'packages/core/dist/src/managed-runtime/managed-permission-rules.js',
          readFileSync(
            path.join(
              root,
              'packages/core/src/managed-runtime/managed-permission-rules.ts',
            ),
            'utf8',
          ),
        );
        writeText(
          root,
          'packages/core/dist/src/managed-runtime/managed-permission-rules.d.ts',
          'export declare const parseManagedPermissionRules: () => unknown[];\n',
        );
      }
      if (joined.includes('@qwen-code/settings')) {
        writeText(root, 'packages/settings/dist/.last_build', '');
      }
      if (joined.includes('@qwen-code/acp-bridge')) {
        writeText(
          root,
          'packages/acp-bridge/dist/index.js',
          'export const bridge = 1;\n',
        );
        writeText(
          root,
          'packages/acp-bridge/dist/index.d.ts',
          'export declare const bridge: number;\n',
        );
        writeText(root, 'packages/acp-bridge/dist/.last_build', '');
        writeText(
          root,
          'packages/channels/base/dist/index.js',
          'export const channelBase = 1;\n',
        );
        writeText(
          root,
          'packages/channels/base/dist/metadata-only-tool-frame.js',
          'export const isMetadataOnlyToolFrame = () => false;\n',
        );
      }
      if (joined.includes('@qwen-code/sdk-protocol')) {
        writeText(
          root,
          'packages/sdk-protocol/dist/sdk-protocol/src/index.js',
          'export {};\n',
        );
        writeText(
          root,
          'packages/sdk-protocol/dist/sdk-protocol/src/index.d.ts',
          'export {};\n',
        );
      }
      if (
        joined.includes('@qwen-code/sdk') &&
        !joined.includes('sdk-protocol')
      ) {
        writeText(root, 'packages/sdk-typescript/dist/index.mjs', 'sdk');
        writeText(root, 'packages/sdk-typescript/dist/daemon/index.js', 'sdk');
        writeText(
          root,
          'packages/sdk-typescript/dist/daemon/transcript.js',
          'sdk',
        );
      }
      if (
        joined.includes('@qwen-code/web-shell') &&
        joined.includes('transcript')
      ) {
        writeText(root, 'packages/web-shell/dist/transcript.js', 'transcript');
      } else if (joined.includes('@qwen-code/web-shell')) {
        writeText(root, 'packages/web-shell/dist/index.html', '<html/>');
        writeText(root, 'packages/web-shell/dist/assets/app.js', 'app');
        writeText(root, 'packages/web-shell/dist/transcript.js', 'transcript');
        writeText(root, 'packages/web-shell/dist/index.js', 'lib');
      }
      if (joined.includes('@qwen-code/web-templates')) {
        writeText(root, 'packages/web-templates/dist/index.js', 'tpl');
        writeText(root, 'packages/web-templates/dist/index.d.ts', 'tpl');
        writeText(
          root,
          'packages/web-templates/tsconfig.tsbuildinfo',
          '{"version":"5.9"}',
        );
        writeText(
          root,
          'packages/web-templates/src/generated/insightTemplate.ts',
          'export const INSIGHT_JS = "";\n',
        );
        writeText(
          root,
          'packages/web-templates/src/generated/exportTranscriptDocumentTemplate.ts',
          'export const DOCUMENT_HTML_TEMPLATE = "";\n',
        );
        writeText(
          root,
          'packages/web-templates/src/insight/dist/main.js',
          'insight-bundle',
        );
        writeText(
          root,
          'packages/web-templates/src/export-html/dist/export-transcript-document.js',
          'export-bundle',
        );
      }
      if (joined.includes('@qwen-code/serve')) {
        writeText(root, 'packages/serve/dist/.last_build', '');
      }
      if (joined.includes('{./packages/cli}')) {
        writeText(root, 'packages/cli/dist/index.js', 'cli');
        writeText(root, 'packages/cli/dist/.last_build', '');
      }
      return { status: 0 };
    }
    if (command === 'mvn' && args.includes('install')) {
      writeBytes(
        m2Repo,
        'com/alibaba/qwencode-sdk/0.1.0-alpha/qwencode-sdk-0.1.0-alpha.jar',
        FAKE_JAR_BYTES,
      );
      return { status: 0 };
    }
    if (
      command === 'mvn' &&
      (args.includes('package') || args.includes('verify'))
    ) {
      const epoch1980 = new Date('1980-02-01T00:00:00Z');
      const serverJar = writeBytes(
        root,
        'packages/managed-agent-server/server/target/qwen-managed-agent-server-0.1.0-alpha-exec.jar',
        FAKE_JAR_BYTES,
      );
      const localJar = writeBytes(
        root,
        'packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
        FAKE_JAR_BYTES,
      );
      utimesSync(serverJar, epoch1980, epoch1980);
      utimesSync(localJar, epoch1980, epoch1980);
      return { status: 0 };
    }
    return { status: 0 };
  };
  return { calls, runCommand };
}
