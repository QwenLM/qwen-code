# Daemon, ACP, and CLI verification rigs

Read this before scoping a PR whose evidence depends on `qwen serve`, ACP, the
CLI, or a scripted fake model. Re-measure paths and behavior against the base
revision and record the rig command and environment in the report.

## Observing daemon and ACP traffic

- To see what `qwen serve` sends its ACP child, set `QWEN_CLI_ENTRY` to a
  wrapper that tees stdin and then imports the real `dist/cli.js` (#12861). A
  `NODE_OPTIONS` loader does not reach the ACP child.
- To call an internal daemon service no route reaches, start the unbundled
  `packages/cli/dist/index.js` under `node --import <loader>`. Skip the
  injection in `--acp` children, which would otherwise fight over the same
  port.
- For hosts on a built-in allowlist, keep the gate in the path:
  - run the CLI with `--proxy` and intercept CONNECT to a local HTTPS fake;
  - trust the fake with `NODE_EXTRA_CA_CERTS`;
  - note that an `HTTPS_PROXY` environment variable takes a different code
    branch (#11692).
- Spawn headless `qwen -p` with stdin piped and kept open. With stdin at EOF it
  exits 130 with zero model requests (#13332).

## Scripted fake models

- Dispatch by request content, not by turn count, because recall and classifier
  side calls shift turn numbers.
- Give every tool call distinct arguments, since five or more identical calls
  in one response trip loop detection (#13166).
- Remember that deferred tools need a `tool_search` call before use (#13128,
  #12339).
- Pass rig tokens as hex or `--flag=value`. A base64url token starts with `-`
  about once in 64 runs, and the CLI then prints usage and exits 0 (#13083).
- New code may live in `dist/chunks/*`, not `dist/cli.js`. Grep chunks for
  markers (#13174 round 9, #13544).

## Real-model rounds

- Use one designated model for consistency checks.
- Capture the provider requests to prove the two arms differ.
- Repeat model-visible comparisons four or more times (#12848, #12950, #13263).
