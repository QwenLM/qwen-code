/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFakeConfig } from "../test-utils/config.js";
import { MockTool } from "../test-utils/mock-tool.js";
import { GLOB_GREP_FEATURE_ENV } from "../config-service/features/globGrep.js";
import * as configService from "../config-service/index.js";
import { SIMPLE_SYSTEM_PROMPT_ENV } from "../prompts/bundle-resolver.js";
import { MODEL_ONLY_HINTS } from "../codemode/types.js";
import { ToolRegistry } from "./tool-registry.js";
import { EnterPlanModeTool } from "./enter-plan-mode.js";
import { WebFetchTool } from "./web-fetch.js";
import { CODE_MODE_TOOL_NAME } from "./tool-names.js";
import { CodeModeTool } from "./code-mode.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function setup(
  options: { child?: boolean; fork?: boolean; hideBash?: boolean } = {},
) {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.stubEnv(GLOB_GREP_FEATURE_ENV, "false");
  const config = makeFakeConfig();
  const registry = new ToolRegistry(config, !options.child, {
    useBashForSearch: options.child && !options.fork,
  });
  const bash = Object.assign(new MockTool({ name: "Bash" }), {
    isHiddenToModel: vi.fn(async () => options.hideBash ?? false),
  });
  for (const tool of [
    bash,
    ...["Read", "Glob", "Grep"].map((name) => new MockTool({ name })),
  ]) {
    registry.registerTool(tool);
  }
  return { config, registry, bash };
}

describe("Bash search request surface", () => {
  it.each(["0", "1"])(
    "preserves one WebFetch CodeMode result contract in full/lean mode %s",
    async (bundle) => {
      const { config, registry } = setup();
      vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, bundle);
      vi.spyOn(config, "getCodeModeExposure").mockReturnValue("on");
      registry.registerTool(new CodeModeTool(config));
      registry.registerTool(new WebFetchTool(config));
      const contract =
        "CodeMode: tools.WebFetch(args) resolves to { text: string; }.";
      const cached = registry.getModelFunctionDeclarations("model");
      const cachedDescription = cached.find(
        ({ name }) => name === "WebFetch",
      )!.description!;
      expect(cachedDescription).toContain(contract);
      for (let round = 0; round < 2; round++) {
        const schemas = await registry.getSchema("model");
        const description = schemas.find(
          ({ name }) => name === "WebFetch",
        )!.description;
        expect(description?.split(contract)).toHaveLength(2);
        expect(
          schemas.find(({ name }) => name === CODE_MODE_TOOL_NAME)?.description,
        ).toContain('Direct tools marked "CodeMode:" are also callable');
      }
      expect(registry.getModelFunctionDeclarations("model")).toBe(cached);
      expect(cached.find(({ name }) => name === "WebFetch")!.description).toBe(
        cachedDescription,
      );
    },
  );

  it.each(["0", "1"])(
    "shows both search tools by default and follows QCS on the same registry in full/lean mode %s",
    async (bundle) => {
      const { registry } = setup();
      vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, bundle);
      vi.stubEnv(GLOB_GREP_FEATURE_ENV, undefined);
      let gate: unknown;
      vi.spyOn(configService, "getConfigValue").mockImplementation((key) =>
        key === "glob_grep" ? gate : undefined,
      );
      const names = async () =>
        (await registry.getSchema("model")).map(({ name }) => name);
      const all = ["Bash", "Glob", "Grep", "Read"];
      expect(await names()).toEqual(all);
      gate = { enabled: false };
      expect(await names()).toEqual(["Bash", "Read"]);
      vi.stubEnv(GLOB_GREP_FEATURE_ENV, "true");
      expect(await names()).toEqual(all);
      gate = { enabled: true };
      vi.stubEnv(GLOB_GREP_FEATURE_ENV, "0");
      expect(await names()).toEqual(["Bash", "Read"]);
      vi.stubEnv(GLOB_GREP_FEATURE_ENV, undefined);
      expect(await names()).toEqual(all);
    },
  );

  it.each(["0", "1"])(
    "hides searches for full/lean mode %s without removing dispatch",
    async (bundle) => {
      const { registry } = setup();
      vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, bundle);
      expect(
        (await registry.getSchema("model")).map(({ name }) => name),
      ).toEqual(["Bash", "Read"]);
      expect(registry.getTool("Grep")).toBeDefined();
      expect(
        registry.getFunctionDeclarations("model").map(({ name }) => name),
      ).toContain("Grep");
    },
  );

  it.each(["1", "true"])("honors explicit enable=%s live", async (value) => {
    const { registry } = setup();
    await registry.getSchema("model");
    vi.stubEnv(GLOB_GREP_FEATURE_ENV, value);
    expect(
      (await registry.getSchema("model")).map(({ name }) => name),
    ).toContain("Grep");
  });

  it("retains dedicated search on Windows or without a declared Bash", async () => {
    const { registry, bash } = setup();
    bash.isHiddenToModel.mockResolvedValue(true);
    expect((await registry.getSchema("model")).map(({ name }) => name)).toEqual(
      ["Glob", "Grep", "Read"],
    );
    bash.isHiddenToModel.mockResolvedValue(false);
    expect((await registry.getSchema("model")).map(({ name }) => name)).toEqual(
      ["Bash", "Read"],
    );
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(
      (await registry.getSchema("model")).map(({ name }) => name),
    ).toContain("Grep");
  });

  it("respects host schema filters before deciding whether Bash can replace search", async () => {
    const { config } = setup();
    const registry = new ToolRegistry(config, true, {
      schemaFilter: ({ name }) => name !== "Bash",
    });
    for (const name of ["Bash", "Glob", "Grep"])
      registry.registerTool(new MockTool({ name }));
    expect((await registry.getSchema("model")).map(({ name }) => name)).toEqual(
      ["Glob", "Grep"],
    );
  });

  it("uses Bash for fresh children but keeps fork schemas exact", async () => {
    const child = setup({ child: true }).registry;
    expect(
      (await child.getSchema("model")).map(({ name }) => name),
    ).not.toContain("Grep");
    const fork = setup({ child: true, fork: true }).registry;
    expect((await fork.getSchema("model")).map(({ name }) => name)).toContain(
      "Grep",
    );
    const fixed = [
      { name: "Grep", description: "fixed", parameters: { type: "object" } },
    ];
    const registry = new ToolRegistry(makeFakeConfig(), true, {
      schemaOverride: fixed,
    });
    expect(await registry.getSchema("model")).toEqual(fixed);
  });

  it("keeps CodeMode search tools available", async () => {
    const { config, registry } = setup();
    vi.spyOn(config, "getCodeModeExposure").mockReturnValue("on");
    class CodeMode extends MockTool {
      override get exposureHints() {
        return MODEL_ONLY_HINTS;
      }
    }
    registry.registerTool(new CodeMode({ name: CODE_MODE_TOOL_NAME }));
    expect(
      (await registry.getSchema("model")).map(({ name }) => name),
    ).toContain("Grep");
  });

  it("renders tool guidance against final names without mutating the cached callable declarations", async () => {
    const { config, registry } = setup();
    vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, "0");
    registry.registerTool(new EnterPlanModeTool(config));
    registry.registerTool(new WebFetchTool(config));
    const callable = registry.getFunctionDeclarations("model");
    const schemas = await registry.getSchema("model");
    expect(
      schemas.find(({ name }) => name === "EnterPlanMode")?.description,
    ).toContain("Bash with find or grep");
    expect(
      schemas.find(({ name }) => name === "WebFetch")?.description,
    ).not.toContain("or Grep");
    expect(
      callable.find(({ name }) => name === "EnterPlanMode")?.description,
    ).toContain("Glob, Grep");
    vi.stubEnv(GLOB_GREP_FEATURE_ENV, "true");
    expect(
      (await registry.getSchema("model")).find(
        ({ name }) => name === "EnterPlanMode",
      )?.description,
    ).toContain("Glob, Grep");
  });
});
