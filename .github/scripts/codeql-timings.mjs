import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

function seconds(duration) {
  if (duration.endsWith('ms')) return parseFloat(duration) / 1000;
  const [minutes, seconds] = duration.split('m');
  return seconds === undefined
    ? parseFloat(duration)
    : Number(minutes) * 60 + parseFloat(seconds);
}

export function summarize(log) {
  const paths =
    log.match(
      /Done extracting \/home\/runner\/work\/qwen-code\/qwen-code\/.+/g,
    ) ?? [];
  const unfinished = new Set();
  const completed = [];
  for (const line of log.split('\n')) {
    const start = line.match(
      /Starting evaluation of codeql\/javascript-queries\/(.+)\.ql\./,
    );
    if (start) unfinished.add(start[1]);
    const end = line.match(
      / eval ([\d.ms]+)\] Evaluation done; writing results to codeql\/javascript-queries\/(.+)\.bqrs\./,
    );
    if (end) {
      unfinished.delete(end[2]);
      completed.push([end[2], end[1]]);
    }
  }
  completed.sort((a, b) => seconds(b[1]) - seconds(a[1]));
  return {
    files: paths.length,
    testFiles: paths.filter((path) => path.includes('.test.')).length,
    relations: log.match(/Finished writing database \(relations: ([^;]+)/)?.[1],
    cli: log.match(/\/CodeQL\/([\d.]+)\//)?.[1],
    pack: log.match(/\/javascript-queries\/([\d.]+)\//)?.[1],
    completed: completed.length,
    slowest: completed.slice(0, 3),
    unfinished: [...unfinished],
  };
}

function api(path) {
  return execFileSync('gh', ['api', 'repos/QwenLM/qwen-code/actions/' + path], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { workflow_runs } = JSON.parse(
    api(
      'workflows/codeql.yml/runs?branch=main&event=schedule&status=completed&per_page=7',
    ),
  );
  for (const run of workflow_runs) {
    const { jobs } = JSON.parse(api(`runs/${run.id}/jobs`));
    const job = jobs.find((j) => j.name === 'CodeQL (javascript)');
    if (!job)
      throw new Error(`Missing primary JavaScript job in ${run.html_url}`);
    const metrics = summarize(api(`jobs/${job.id}/logs`));
    if (
      !metrics.files ||
      !metrics.relations ||
      !metrics.cli ||
      !metrics.pack ||
      !metrics.completed
    ) {
      console.error(`Incomplete CodeQL metrics for ${job.html_url}`);
      process.exitCode = 1;
    }
    console.log(
      JSON.stringify({
        job: job.html_url,
        sha: run.head_sha,
        started: job.started_at,
        conclusion: job.conclusion,
        jobSeconds:
          (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000,
        ...metrics,
      }),
    );
  }
}
