import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const digest = createHash('sha256')
  .update(readFileSync(`${process.argv[2]}/example-mcp-server.mjs`))
  .digest('hex');
writeFileSync(
  `${process.argv[2]}/mcp-definitions.json`,
  JSON.stringify(
    {
      version: 1,
      servers: [
        {
          tenantId: 'example',
          workspaceId: 'example-workspace',
          serverId: 'example-mcp',
          serverRevision: 1,
          definitionDigest: digest,
          transport: 'stdio',
          command: '/usr/local/bin/node',
          args: [
            '/app/source-archives/example-mcp-server.mjs',
            '/var/lib/qwen-managed-agent/mcp-evidence.jsonl',
          ],
        },
      ],
    },
    null,
    2,
  ) + '\n',
);
