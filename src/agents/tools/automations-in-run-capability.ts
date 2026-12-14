/**
 * In-run action availability declared by the bound Automations tool itself.
 *
 * A scheduled automation run binds one Automations tool to the running job.
 * That tool already derives, from its own run context, which in-run actions
 * (`scratch_get`, `scratch_set`, `record_result`, and `next_check` when pacing
 * is enabled) the executor will accept for the current job. This capability
 * carries that same authoritative fact — the bound job id and the executable
 * in-run actions — so the unknown-tool-id recovery can explain a mis-dispatched
 * action name without inferring availability from the schema's `action` enum
 * shape or scanning run entries independently.
 *
 * Availability is bound at tool construction and copied across before-tool-call
 * wrappers (see `copyAutomationsInRunCapability`); it is never read from schema
 * visibility, which stays stable across turns while execution is grant-dependent.
 */
import { readToolStringParam } from "./common.js";

/**
 * Reads the job selector a failed call explicitly supplied: `jobId`, or its
 * `id` alias — the same two keys the Automations scope check reads. Recovery
 * uses this to tell an explicit cross-job target (no in-run hint) from an
 * implicit current-job call (selector absent).
 */
export function readRequestedJobSelector(input: unknown): string | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const params = input as Record<string, unknown>;
  return readToolStringParam(params, "jobId") ?? readToolStringParam(params, "id");
}

export type AutomationsInRunCapability = Readonly<{
  /** The job id this Automations tool is bound to for the current run. */
  jobId: string;
  /**
   * Live read of the in-run actions the bound tool's executor accepts for
   * `jobId` right now. Availability is re-read on each call because the run can
   * close mid-turn; it is never inferred from schema visibility.
   */
  readAvailableActions: () => ReadonlySet<string>;
  /**
   * Whether a failed call's input targets the job this tool is bound to, using
   * the same selector and self-scope rule the executor's scope check
   * (`assertCronSelfRemoveScope`) applies: reads `jobId` then its `id` alias,
   * and treats an omitted selector as targeting the current job. Recovery calls
   * this instead of parsing the selectors itself, so Tool Search passes the
   * raw input without defining Automations targeting rules.
   */
  isCurrentJobCall: (input: unknown) => boolean;
}>;

const capabilities = new WeakMap<object, AutomationsInRunCapability>();

export function bindAutomationsInRunCapability<T extends object>(
  tool: T,
  capability: AutomationsInRunCapability,
): T {
  capabilities.set(tool, capability);
  return tool;
}

export function readAutomationsInRunCapability(
  tool: object,
): AutomationsInRunCapability | undefined {
  return capabilities.get(tool);
}

export function copyAutomationsInRunCapability(source: object, target: object): void {
  const capability = capabilities.get(source);
  if (capability) {
    capabilities.set(target, capability);
  }
}
