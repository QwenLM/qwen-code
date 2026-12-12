# SDK release integration gate

## Setup

Build the TypeScript SDK and CLI using the locked workspace dependencies. Use an isolated test environment with the release model settings unset so the SDK can reach only the local fake model used by the selected suites. Set `CI=true` to keep host Qwen configuration out of the test home.

## Cases

| Case               | Command or setup                                                                                                                                                                                                                | Expected behavior                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Host integration   | `CI=true QWEN_SANDBOX=false npm run test:integration:sdk:release`                                                                                                                                                               | The SDK suites run through the bundled CLI without real model credentials.                                                                      |
| Docker integration | Build a job-specific image with `QWEN_SANDBOX=docker npm run build:sandbox -- --no-prune -i qwen-sdk-release:local`. Run the same selector with `QWEN_SANDBOX=docker` and set `QWEN_SANDBOX_IMAGE` to the image's `sha256:` ID. | The container can reach the fake host endpoint and the same SDK assertions pass.                                                                |
| Gate fails closed  | `npm run test:scripts:unit -- scripts/tests/release-handoff.test.js`                                                                                                                                                            | A failure in either integration invocation stops the tested release step. The older ref fixture still invokes its live suites before packaging. |
