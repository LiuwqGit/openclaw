// TEMPORARY proof harness for PR #215008 — never committed (listed in .git/info/exclude).
// Real Chromium browser, production Control UI, knowledge plugin page built from source,
// with a two-agent fleet (default main + research) and the sidebar agent switcher
// driven the way an operator does it. Captures screenshots + the exact gateway request
// payloads so the routing decision (sidebar selection vs default agent) is on record.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const proofDir = "/media/vdc/work/code/PR/aispace/evidence/issue-214978-evidence/browser-proof";
mkdirSync(proofDir, { recursive: true });

const suite = createControlUiE2eSuite({ name: "Knowledge sidebar agent selection proof" });

/** Everything the Knowledge page asks on mount, keyed by sessionAction actionId. */
const sessionActionAnswers: Record<string, unknown> = {
  stores_snapshot: {
    defaultAgent: "main",
    agents: [
      { id: "main", supported: true, binding: "main" },
      { id: "research", supported: true, binding: "research" },
    ],
    stores: [
      {
        binding: "main",
        kind: "named",
        key: "main-vault",
        label: "Main store",
        members: ["main"],
        retained: false,
        state: "ready",
        records: 0,
      },
      {
        binding: "research",
        kind: "named",
        key: "research-vault",
        label: "Research store",
        members: ["research"],
        retained: false,
        state: "ready",
        records: 0,
      },
    ],
  },
  status: {
    agent: "main",
    vault: "main-vault",
    scope: "private",
    store: "ready",
    snapshot: "s1",
  },
  recent: { items: [], upperSequence: 0, nextBefore: null },
  ontology: { view: "catalog", nextOffset: null, definitions: [] },
  connections_detail: { connections: [], nextOffset: null, snapshot: "s1" },
  timeline: { items: [], nextOffset: null, snapshot: "s1" },
  history: { mutations: [], entries: [], nextOffset: null },
};

suite.define(() => {
  it("opens the sidebar-selected agent's store when a default agent exists", async () => {
    await suite.withPage(
      {
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const sessionActions: Array<Record<string, unknown>> = [];
        await installNativePluginMockGateway(
          page,
          {
            nativePlugins: [
              {
                pluginId: "knowledge",
                rootDir: path.resolve("extensions/knowledge"),
                source: "./src/control-ui.ts",
              },
            ],
            methodResponses: {
              "cron.list": { jobs: [] },
              "agents.list": {
                defaultId: "main",
                mainKey: "main",
                scope: "per-sender",
                agents: [
                  { id: "main", name: "Main", identity: { name: "Main", emoji: "⚓" } },
                  { id: "research", name: "Research", identity: { name: "Research", emoji: "🔬" } },
                ],
              },
            },
          },
          {
            requestHandlers: {
              "plugins.sessionAction": (params) => {
                const request = params as Record<string, unknown>;
                sessionActions.push(structuredClone(request));
                const action = request.actionId as string;
                if (action === "agent_query" || action === "agent_action") {
                  const payload = request.payload as { agent: string; operation: string };
                  if (payload.operation === "status") {
                    return {
                      ok: true,
                      result: {
                        agent: payload.agent,
                        vault: `${payload.agent}-vault`,
                        scope: "private",
                        store: "ready",
                        snapshot: "s1",
                      },
                    };
                  }
                  if (payload.operation in sessionActionAnswers) {
                    return { ok: true, result: sessionActionAnswers[payload.operation] };
                  }
                  return { ok: false, error: `${payload.operation} is not part of this proof` };
                }
                if (!(action in sessionActionAnswers)) {
                  return { ok: false, error: `Unexpected proof action: ${action}` };
                }
                return { ok: true, result: sessionActionAnswers[action] };
              },
            },
          },
        );

        // Land on any ordinary page and wait for the gateway connection.
        await page.goto(new URL("systems", suite.server.baseUrl).href);
        await waitForControlUiGatewayReady(page);

        // 1. Switch the sidebar selection to research, the way an operator does.
        const sidebar = page.locator("openclaw-app-sidebar");
        await sidebar.getByRole("button", { name: /Agent menu|Switch agent/ }).click();
        await sidebar.locator('[data-value="agent:research"]').click();

        // 2. Open Knowledge from the sidebar (plugin navigation entry).
        await sidebar.getByRole("button", { name: "Pages", exact: true }).click();
        await sidebar
          .locator(".sidebar-pages-menu")
          .getByRole("link", { name: "Knowledge", exact: true })
          .click();
        await page.locator(".knowledge-agent-select select").waitFor({ timeout: 30_000 });

        // 3. The viewing selector shows the sidebar-selected agent, not the default.
        const dropdown = page.locator(".knowledge-agent-select select");
        const run = process.env.KNOWLEDGE_PROOF_TAG ?? "after";
        await dropdown.waitFor({ timeout: 30_000 });
        // Wait for the scope refresh to settle, then capture what the selector shows.
        await page.waitForTimeout(4_000);
        const dropdownValue = await dropdown.inputValue();
        writeFileSync(path.join(proofDir, `dropdown-value.${run}.txt`), dropdownValue || "(empty)");
        // 4. Request evidence: which agent the status read went through.
        const sessionActionsNow = () => {
          const plainStatus = sessionActions.filter((request) => request.actionId === "status");
          const proxied = sessionActions.filter((request) => request.actionId === "agent_query");
          writeFileSync(
            path.join(proofDir, `session-actions.${run}.json`),
            JSON.stringify(
              { dropdown: dropdownValue, all: sessionActions, plainStatus, proxied },
              null,
              2,
            ),
          );
          return { plainStatus, proxied };
        };
        await page.locator(".knowledge-content").first().waitFor({ timeout: 30_000 });
        // Let the scope refresh settle (status + recent) before capturing.
        await page.waitForTimeout(2500);
        const { plainStatus, proxied } = sessionActionsNow();
        writeFileSync(
          path.join(proofDir, `page-text.${run}.txt`),
          (await page.locator(".knowledge-page").first().innerText()) || "",
        );
        await page.screenshot({
          animations: "disabled",
          path: path.join(proofDir, `knowledge-selection.${run}.png`),
          fullPage: true,
        });
        // 5. Assertions (after capture, so a red run still leaves its artifacts).
        expect(dropdownValue).toBe("research");
        const proxiedStatus = proxied.filter(
          (request) => (request.payload as Record<string, unknown>).operation === "status",
        );
        // The selected agent is not the default, so the re-ask is proxied as research.
        expect(proxiedStatus).toHaveLength(1);
        expect(proxiedStatus[0]!.payload).toMatchObject({
          agent: "research",
          operation: "status",
        });
        // The parallel startup status request still ran exactly once.
        expect(plainStatus).toHaveLength(1);
      },
    );
  });
});
