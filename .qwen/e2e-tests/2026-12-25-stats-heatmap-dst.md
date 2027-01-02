# /stats Activity heatmap across a midnight DST jump (#22401)

Use a built checkout and Node.js 22+ in `packages/cli`. Confirm the entry point with `node dist/index.js --version`. Run `npx vitest run src/ui/utils/asciiCharts.test.ts` on the patched tree. The regression covers today's cell and the last day of the previous month.

## Offline Activity tab check

Run this on the original and updated builds. It renders the actual Ink component with synthetic activity and a fixed local clock. No login, live terminal session or model is needed.

```bash
TZ=America/Santiago FORCE_COLOR=3 node --input-type=module <<'JS'
import { mock } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import React from 'react';
import { renderToString } from 'ink';
import { ActivityTab } from './dist/src/ui/components/StatsActivityTab.js';

mock.timers.enable({ apis: ['Date'], now: new Date(2024, 8, 10, 12) });
const date = '2024-09-10';
const data = {
  heatmap: { [date]: 5 },
  tokensPerDay: [{ date, model: 'test', tokens: 5 }],
  report: { sessionCount: 1, totalDurationMs: 60000, projects: [],
    models: { test: { totalTokens: 5 } } },
  currentStreak: 1, longestStreak: 1,
};
const frame = renderToString(React.createElement(ActivityTab, {
  data, bodyWidth: 94, chartMonthOffset: 0, range: 'all',
}), { columns: 100 });
const rows = frame.split('\n');
const monday = rows.findIndex(row => stripVTControlCharacters(row).trimStart().startsWith('Mon'));
if (monday < 0) throw new Error('Missing Monday row');
console.log(JSON.stringify(rows[monday + 1]));
mock.timers.reset();
JS
```

On September 8, 2024, Santiago skipped local midnight. Before the fix, the last Tuesday cell on September 10 has no activity background or underline. After the fix the printed row ends with an underlined, colored cell (look for `\u001b[4m` and a background color sequence). Repeat with `TZ=UTC` and `TZ=Asia/Shanghai`. Both controls should already show the cell and remain unchanged.
