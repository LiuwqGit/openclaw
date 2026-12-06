import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { beforeEach, expect, it, vi } from "vitest";
import { setMattermostRuntime } from "../runtime.js";
import type { MattermostEventPlan } from "./monitor-event-plan.js";
import { dispatchMattermostInteractionReply } from "./monitor-interaction-dispatch.js";
import type { MattermostMonitorContext } from "./monitor-types.js";

const sendMessageMock = vi.hoisted(() => vi.fn());
vi.mock("./send.js", async (importOriginal) => {
  const { createMessageReceiptFromOutboundResults } =
    await import("openclaw/plugin-sdk/channel-outbound");
  return {
    ...(await importOriginal<typeof import("./send.js")>()),
    sendMessageMattermost: async (to: string, text: string, opts: unknown) => {
      sendMessageMock(to, text, opts);
      const messageId = `sent-${sendMessageMock.mock.calls.length}`;
      return {
        messageId,
        channelId: "chan-1",
        receipt: createMessageReceiptFromOutboundResults({
          results: [{ channel: "mattermost", messageId }],
          kind: "text" as const,
        }),
        content: text,
      };
    },
  };
});

type TimelineEntry = {
  step: "create-post" | "patch-post" | "delete-post";
  id: string;
  message?: string;
  rootId?: string;
};

const timeline: TimelineEntry[] = [];
let postSeq = 0;

const client = {
  baseUrl: "https://mm.example.com",
  apiBaseUrl: "https://mm.example.com/api/v4",
  token: "token",
  request: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(init.body) as Record<string, string>) : {};
    if (method === "POST" && path === "/posts") {
      const post = {
        id: `post-${++postSeq}`,
        message: body.message,
        root_id: body.root_id,
        channel_id: body.channel_id,
      };
      timeline.push({
        step: "create-post",
        id: post.id,
        message: post.message,
        rootId: post.root_id,
      });
      return post;
    }
    if (method === "PUT" && path.startsWith("/posts/") && path.endsWith("/patch")) {
      const id = path.slice("/posts/".length, -"/patch".length);
      timeline.push({ step: "patch-post", id, message: body.message });
      return { id, message: body.message };
    }
    if (method === "DELETE" && path.startsWith("/posts/")) {
      timeline.push({ step: "delete-post", id: path.slice("/posts/".length) });
      return;
    }
    if (path.includes("/posts?")) {
      // Channel history after the preview: no newer post, so finals may edit in place.
      return { order: [], posts: {} };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  }),
  fetchImpl: vi.fn(async () => new Response(null, { status: 200 })),
};

const dispatchMock = vi.fn();

function buildMonitor(): MattermostMonitorContext {
  return {
    account: {
      accountId: "main",
      config: {},
      streamingMode: "progress",
      blockStreaming: undefined,
      textChunkLimit: undefined,
    },
    cfg: {},
    client,
    core: {
      channel: {
        commands: { shouldHandleTextCommands: () => true },
        routing: {
          resolveAgentRoute: () => ({ agentId: "main", sessionKey: "agent:main:main" }),
        },
        inbound: { buildContext: () => ({}), dispatch: dispatchMock },
        text: {
          resolveChunkMode: () => "length",
          convertMarkdownTables: (text: string) => text,
          chunkMarkdownTextWithMode: (text: string) => (text ? [text] : []),
          resolveTextChunkLimit: () => 4000,
          resolveMarkdownTableMode: () => "code",
        },
      },
    },
    pairing: { readAllowFromStore: async () => [] },
    resources: { resolveChannelInfo: async () => ({ id: "chan-1", type: "O" }) },
    runtime: { log: vi.fn(), error: vi.fn() },
    botUserId: "bot",
    logDebugMessage: vi.fn(),
    logVerboseMessage: vi.fn(),
  } as unknown as MattermostMonitorContext;
}

function buildEventPlan(kind: "direct" | "channel", threadRootId?: string): MattermostEventPlan {
  return {
    channelId: "chan-1",
    senderId: "user-1",
    kind,
    route: { agentId: "main", dmScope: "direct", sessionKey: "agent:main:main" },
    thread: {
      sessionKey: "agent:main:main",
      ...(threadRootId ? { effectiveReplyToId: threadRootId } : {}),
    },
    to: kind === "direct" ? "user:user-1" : "channel:chan-1",
    createReplyPlan: () => ({
      textLimit: 4000,
      tableMode: "code" as const,
      replyPipeline: { typing: { start: () => {}, onStartError: () => {} } },
      replyOptions: {},
    }),
  } as unknown as MattermostEventPlan;
}

/** Simulates a long button turn: one tool item, then a final answer. */
function simulateItemThenFinalTurn() {
  dispatchMock.mockImplementation(async (params) => {
    await params.replyOptions?.onItemEvent?.({
      itemId: "item-1",
      kind: "tool",
      title: "Exec",
      phase: "start",
      status: "running",
    });
    await params.delivery.deliver({ text: "Deployed." }, { kind: "final" });
    return { queuedFinal: true, counts: {} };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setMattermostRuntime(createPluginRuntimeMock());
  timeline.length = 0;
  postSeq = 0;
  simulateItemThenFinalTurn();
});

it("streams a progress preview for a flat-DM button-click turn and finalizes it in place", async () => {
  await dispatchMattermostInteractionReply(buildMonitor(), buildEventPlan("direct"), {
    ctxPayload: {} as never,
    interactionMessageSid: "sid-1",
    sourcePostId: "source-1",
    kind: "button-click",
  });

  const preview = timeline.find((entry) => entry.step === "create-post");
  expect(preview).toBeDefined();
  expect(preview?.message).toMatch(/Exec|Working/i);
  expect(preview?.rootId).toBeUndefined();

  const patch = timeline.find((entry) => entry.step === "patch-post");
  expect(patch).toMatchObject({ id: preview?.id, message: "Deployed." });
  expect(timeline.indexOf(preview!)).toBeLessThan(timeline.indexOf(patch!));
  expect(sendMessageMock).not.toHaveBeenCalled();
});

it("anchors the button-click preview to the clicked post's thread", async () => {
  await dispatchMattermostInteractionReply(buildMonitor(), buildEventPlan("channel", "root-1"), {
    ctxPayload: {} as never,
    interactionMessageSid: "sid-2",
    sourcePostId: "source-2",
    kind: "button-click",
  });

  const preview = timeline.find((entry) => entry.step === "create-post");
  expect(preview).toBeDefined();
  expect(preview?.rootId).toBe("root-1");
  expect(preview?.message).toMatch(/Exec|Working/i);

  const patch = timeline.find((entry) => entry.step === "patch-post");
  expect(patch).toMatchObject({ id: preview?.id, message: "Deployed." });
  expect(sendMessageMock).not.toHaveBeenCalled();
});

it("sends the final as a new post when the preview cannot finalize in place", async () => {
  // Channel history after the preview shows a newer post, so the final must not edit it.
  const originalRequest = client.request.getMockImplementation();
  client.request.mockImplementation((async (
    path: string,
    init?: { method?: string; body?: string },
  ) => {
    if (path.includes("/posts?")) {
      return {
        order: ["newer-1"],
        posts: { "newer-1": { id: "newer-1", message: "someone else", root_id: "root-1" } },
      };
    }
    return await originalRequest?.(path, init);
  }) as never);

  await dispatchMattermostInteractionReply(buildMonitor(), buildEventPlan("channel", "root-1"), {
    ctxPayload: {} as never,
    interactionMessageSid: "sid-3",
    sourcePostId: "source-3",
    kind: "button-click",
  });

  expect(sendMessageMock).toHaveBeenCalledWith("channel:chan-1", "Deployed.", expect.anything());
});

it("keeps model picker confirmations immediate without a progress preview", async () => {
  await dispatchMattermostInteractionReply(buildMonitor(), buildEventPlan("direct"), {
    ctxPayload: {} as never,
    interactionMessageSid: "sid-4",
    sourcePostId: "source-4",
    kind: "model picker",
  });

  expect(timeline.filter((entry) => entry.step === "create-post")).toHaveLength(0);
  expect(sendMessageMock).toHaveBeenCalledTimes(1);
  expect(sendMessageMock).toHaveBeenCalledWith("channel:chan-1", "Deployed.", expect.anything());
});
