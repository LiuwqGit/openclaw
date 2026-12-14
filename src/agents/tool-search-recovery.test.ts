import { describe, expect, it } from "vitest";
import { formatUnknownToolIdError } from "./tool-search-recovery.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";
import {
  bindAutomationsInRunCapability,
  readRequestedJobSelector,
  type AutomationsInRunCapability,
} from "./tools/automations-in-run-capability.js";

/**
 * The same selector/self-scope rule the bound `automations` tool applies via
 * `assertCronSelfRemoveScope`: reads `jobId` then `id`, and treats an omitted
 * selector as targeting the current job.
 */
function currentJobMatcher(jobId: string) {
  return (input: unknown) => {
    const selector = readRequestedJobSelector(input);
    return selector === undefined || selector === jobId;
  };
}

/**
 * Builds a catalog entry shaped like the bound `automations` cron tool, with
 * its in-run action availability declared by the tool itself (not inferred
 * from the schema's action enum). The capability mirrors what the real
 * `createCronTool` binds: a job id and a live reader returning the actions
 * the executor accepts right now.
 */
function boundAutomationEntry(
  capability: AutomationsInRunCapability,
  overrides: Partial<ToolSearchCatalogEntry> = {},
): ToolSearchCatalogEntry {
  const tool = {} as never;
  bindAutomationsInRunCapability(tool, capability);
  return {
    id: "openclaw:core:automations",
    source: "openclaw",
    sourceName: "core",
    name: "automations",
    description: "Inspect and manage scheduled automations.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "list", "get", "plan", "record_result", "scratch_get", "next_check"],
        },
      },
    },
    tool,
    ...overrides,
  };
}

/** A capability whose executor accepts the core in-run actions right now. */
const activeRunCapability: AutomationsInRunCapability = {
  jobId: "job-current",
  readAvailableActions: () => new Set(["scratch_get", "scratch_set", "record_result"]),
  isCurrentJobCall: currentJobMatcher("job-current"),
};

/** A capability whose executor also accepts `next_check` (pacing enabled). */
const pacedRunCapability: AutomationsInRunCapability = {
  jobId: "job-current",
  readAvailableActions: () =>
    new Set(["scratch_get", "scratch_set", "record_result", "next_check"]),
  isCurrentJobCall: currentJobMatcher("job-current"),
};

/** A capability whose run has closed: the executor would refuse everything. */
const closedRunCapability: AutomationsInRunCapability = {
  jobId: "job-current",
  readAvailableActions: () => new Set(),
  isCurrentJobCall: currentJobMatcher("job-current"),
};

describe("formatUnknownToolIdError — in-run action recovery", () => {
  it("names the owning tool and the corrected call for an available in-run action", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).toContain("automations");
    expect(message).toContain('"action": "record_result"');
    expect(message).toContain("dispatch_action");
  });

  it("tells the model to name no job selector so the call targets the running job", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("without jobId or id");
  });

  it("offers next_check only when pacing is enabled on the bound run", () => {
    const paced = boundAutomationEntry(pacedRunCapability);
    const pacedMessage = formatUnknownToolIdError("next_check", [paced]);
    expect(pacedMessage).toContain('"action": "next_check"');

    const unpaced = boundAutomationEntry(activeRunCapability);
    const unpacedMessage = formatUnknownToolIdError("next_check", [unpaced]);
    expect(unpacedMessage).toContain("Unknown tool id: next_check");
    expect(unpacedMessage).not.toContain('"action": "next_check"');
    expect(unpacedMessage).toContain("Use tool_search to find a tool");
  });

  it("does not recommend status or list as in-run retries", () => {
    // status/list are management actions: the executor can refuse them under a
    // management-only grant even though the schema lists them and the
    // self-scope guard exempts them. They must never appear in in-run recovery.
    const entry = boundAutomationEntry(activeRunCapability);
    for (const action of ["status", "list"] as const) {
      const message = formatUnknownToolIdError(action, [entry]);
      expect(message).toContain(`Unknown tool id: ${action}`);
      expect(message).not.toContain(`"action": "${action}"`);
      expect(message).toContain("Use tool_search to find a tool");
    }
  });

  it("withholds in-run recovery when the run has closed (no available actions)", () => {
    const entry = boundAutomationEntry(closedRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain('"action": "record_result"');
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("withholds in-run recovery when the failed call explicitly named a different job via jobId", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      failedCallInput: { jobId: "job-other" },
    });
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain('"action": "record_result"');
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("withholds in-run recovery when the failed call explicitly named a different job via args.id", () => {
    // The Automations scope check reads `args.id` as a job selector alias.
    // Recovery must treat an explicit `id` pointing elsewhere the same as a
    // cross-job `jobId`: no in-run hint, only generic discovery.
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      failedCallInput: { id: "job-other" },
    });
    expect(message).not.toContain('"action": "record_result"');
    expect(message).not.toContain("without jobId");
  });

  it("still gives in-run recovery when the selector matches the bound job", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      failedCallInput: { jobId: "job-current" },
    });
    expect(message).toContain('"action": "record_result"');
  });

  it("does not treat external (MCP/client) entries as action owners", () => {
    // MCP and client tools do not declare AutomationsInRunCapability, so they
    // can never be named as an in-run action owner even if their schema
    // happens to list the same action names.
    const tool = {} as never;
    const entry = boundAutomationEntry(activeRunCapability, {
      id: "mcp:my-server:automations",
      source: "mcp",
      sourceName: "my-server",
      tool,
    });
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain('"action": "record_result"');
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("falls back to generic discovery when more than one tool owns the action", () => {
    const a = boundAutomationEntry(activeRunCapability, {
      id: "openclaw:core:automations",
      name: "automations",
    });
    const b = boundAutomationEntry(activeRunCapability, {
      id: "openclaw:core:nodes",
      name: "nodes",
    });
    const message = formatUnknownToolIdError("record_result", [a, b]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain('"action": "record_result"');
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("does not claim an action when the needle only matches a tool name", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("automations", [entry]);
    expect(message).not.toContain('"action": "automations"');
  });

  it("uses tool_describe guidance for schema inspection without execution advice", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      lookupPurpose: "inspection",
    });
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).toContain("tool_describe");
    expect(message).not.toContain("dispatch_action");
    expect(message).not.toContain("without jobId");
  });

  it("offers catalog.search guidance when the recovery surface is catalog", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      recoverySurface: "catalog",
    });
    expect(message).toContain("catalog.search");
    expect(message).toContain('"action": "record_result"');
  });

  it("falls back to generic discovery when entries is empty", () => {
    const message = formatUnknownToolIdError("record_result", []);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("falls back to generic discovery when no entry declares the action", () => {
    // An entry with a schema enum but no bound capability is not an owner.
    const entry: ToolSearchCatalogEntry = {
      id: "openclaw:core:automations",
      source: "openclaw",
      sourceName: "core",
      name: "automations",
      description: "Inspect and manage scheduled automations.",
      parameters: {
        type: "object",
        properties: { action: { type: "string", enum: ["record_result"] } },
      },
      tool: {} as never,
    };
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain('"action": "record_result"');
    expect(message).toContain("Use tool_search to find a tool");
  });
});

describe("readRequestedJobSelector", () => {
  it("reads jobId when present", () => {
    expect(readRequestedJobSelector({ jobId: "job-a", action: "record_result" })).toBe("job-a");
  });

  it("reads the id alias when jobId is absent (same key the Automations scope check reads)", () => {
    expect(readRequestedJobSelector({ id: "job-b", action: "record_result" })).toBe("job-b");
  });

  it("prefers jobId over the id alias when both are present", () => {
    expect(readRequestedJobSelector({ jobId: "job-a", id: "job-b" })).toBe("job-a");
  });

  it("returns undefined when neither selector is present", () => {
    expect(readRequestedJobSelector({ action: "record_result", outcome: "done" })).toBeUndefined();
  });

  it("returns undefined for non-object input", () => {
    expect(readRequestedJobSelector(null)).toBeUndefined();
    expect(readRequestedJobSelector("record_result")).toBeUndefined();
    expect(readRequestedJobSelector(undefined)).toBeUndefined();
    expect(readRequestedJobSelector([])).toBeUndefined();
  });

  it("returns undefined when the selector value is not a string", () => {
    expect(readRequestedJobSelector({ jobId: 42 })).toBeUndefined();
    expect(readRequestedJobSelector({ id: { nested: true } })).toBeUndefined();
  });
});
