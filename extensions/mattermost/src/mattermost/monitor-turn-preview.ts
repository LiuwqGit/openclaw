import {
  createChannelProgressDraftCompositor,
  createLivePreviewLifecycle,
  createMessageReceiptFromOutboundResults,
  listMessageReceiptPlatformIds,
} from "openclaw/plugin-sdk/channel-outbound";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { createMattermostDraftStream } from "./draft-stream.js";
import { shouldUpdateMattermostDraftToolProgress } from "./monitor-context.js";
import type { MattermostPreviewFinalResolution } from "./monitor-draft-delivery.js";
import type { MattermostEventPlan } from "./monitor-event-plan.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { joinMattermostVisibleContent } from "./reply-delivery.js";
import type { ReplyPayload } from "./runtime-api.js";

/**
 * Shared preview machinery for Mattermost turns that dispatch to the agent.
 *
 * Typed messages (`monitor-turn.ts`) and admitted button clicks
 * (`monitor-interaction-dispatch.ts`) both own the same streaming contract: a
 * live draft preview that mirrors reasoning, plan and tool progress, then
 * finalizes in place or falls back to a normal send. This factory builds that
 * machinery once so neither path duplicates the compositor, hook policy,
 * finalization or cleanup logic.
 */
export function createMattermostTurnPreview(params: {
  monitor: MattermostMonitorContext;
  channelId: string;
  rootId?: string;
  tableMode: ReturnType<MattermostEventPlan["createReplyPlan"]>["tableMode"];
  textLimit: number;
  resolveResponsePrefix?: () => string | undefined;
}) {
  const { channelId, monitor, rootId, tableMode, textLimit } = params;
  const { account, cfg, client, core } = monitor;
  const chunkMode = core.channel.text.resolveChunkMode(cfg, "mattermost", account.accountId);
  // Provider drafts are visible before outbound modifiers run. Keep them off whenever a hook
  // can rewrite or cancel so the original payload cannot escape the durable delivery gate.
  const hookRunner = getGlobalHookRunner();
  const allowProviderPreview = !(
    (hookRunner?.hasHooks("reply_payload_sending") ?? false) ||
    (hookRunner?.hasHooks("message_sending") ?? false)
  );
  const draftPreviewEnabled = allowProviderPreview && account.streamingMode !== "off";
  const draftProgressEnabled =
    draftPreviewEnabled &&
    (account.streamingMode === "progress" || shouldUpdateMattermostDraftToolProgress(account));
  const draftStream = draftPreviewEnabled
    ? createMattermostDraftStream({
        client,
        channelId,
        rootId,
        chunkText: (value) =>
          core.channel.text.chunkMarkdownTextWithMode(
            core.channel.text.convertMarkdownTables(value, tableMode),
            textLimit,
            chunkMode,
          ),
        log: monitor.logVerboseMessage,
        warn: monitor.logVerboseMessage,
      })
    : undefined;
  let hasStreamedPreview = false;
  let lastPartialText = "";
  let firstAssistantPreviewPrefix: string | undefined;
  let firstAssistantPreviewPrefixPending = true;
  let currentAssistantPreviewUsesPrefix = false;
  let blockPreviewActivity: "none" | "reasoning" | "text" | "tool" = "none";
  let blockPreviewAssistantMessagePending = false;
  const progressDraft = createChannelProgressDraftCompositor({
    preparedItems: true,
    entry: account.config,
    mode: account.streamingMode,
    active: draftPreviewEnabled,
    seed: `${account.accountId}:${channelId}`,
    shouldStartNow: (line) => typeof line === "object" && line.kind === "item",
    update: async (previewText, options) => {
      draftStream?.update(previewText);
      if (options?.flush) {
        await draftStream?.flush();
      }
    },
    deleteCurrent: () => draftStream?.deleteCurrentMessage(),
  });
  const enterBlockPreviewActivity = (activity: "reasoning" | "text" | "tool") => {
    if (account.streamingMode !== "block") {
      return undefined;
    }
    const continuingToolActivity = activity === "tool" && blockPreviewActivity === "tool";
    const continuingTextActivity =
      activity === "text" &&
      blockPreviewActivity === "text" &&
      !blockPreviewAssistantMessagePending;
    const continuingReasoningActivity =
      activity === "reasoning" && blockPreviewActivity === "reasoning";
    const continuesCurrentActivity =
      continuingToolActivity || continuingTextActivity || continuingReasoningActivity;
    // Reasoning placeholders are transient: a visible successor reuses them, while entering from durable text/tool rotates generations.
    const startsNewGeneration = !continuesCurrentActivity && blockPreviewActivity !== "reasoning";
    if (startsNewGeneration) {
      currentAssistantPreviewUsesPrefix = false;
    }
    let boundarySettled: Promise<void> | undefined;
    if (startsNewGeneration && draftStream && hasStreamedPreview) {
      hasStreamedPreview = false;
      boundarySettled = draftStream.forceNewMessage();
    }
    // Message-start is only a candidate boundary: consecutive tools stay together, while the first visible text or reasoning starts a new block.
    if (!continuesCurrentActivity) {
      progressDraft.resetActivity();
    }
    blockPreviewActivity = activity;
    blockPreviewAssistantMessagePending = false;
    if (activity === "tool") {
      lastPartialText = "";
    }
    return boundarySettled;
  };
  const previewLifecycle = createLivePreviewLifecycle<ReplyPayload, string>({
    draft: draftStream
      ? {
          flush: draftStream.flush,
          id: draftStream.postId,
          seal: draftStream.seal,
          discardPending: draftStream.discardPending,
          clear: draftStream.clear,
        }
      : undefined,
    onFinalStarted: () => progressDraft.markFinalReplyStarted(),
    onFinalDelivered: () => progressDraft.markFinalReplyDelivered(),
    onCleanupFailure: (err) =>
      monitor.logVerboseMessage(`mattermost draft preview cleanup failed: ${String(err)}`),
  });

  const resolvePreviewFinalText = (text?: string): MattermostPreviewFinalResolution | undefined => {
    const finalText = text ?? "";
    const resolution = draftStream?.resolveFinalText(finalText) ?? {
      kind: "full",
      text: finalText,
      publishedParts: [],
    };
    const confirmedDelivery =
      resolution.publishedParts.length > 0
        ? (() => {
            const receipt = createMessageReceiptFromOutboundResults({
              results: resolution.publishedParts.map((part) => ({
                channel: "mattermost",
                messageId: part.messageId,
                channelId,
              })),
              kind: "preview",
              ...(rootId ? { replyToId: rootId } : {}),
            });
            return {
              outcome: "text" as const,
              messageIds: listMessageReceiptPlatformIds(receipt),
              receipt,
              visibleReplySent: true,
              content: joinMattermostVisibleContent(
                resolution.publishedParts.map((part) => part.content),
              ),
            };
          })()
        : undefined;
    const deliveryText = resolution.kind === "already-delivered" ? "" : resolution.text;
    const formatted = core.channel.text.convertMarkdownTables(deliveryText, tableMode);
    const chunks = core.channel.text.chunkMarkdownTextWithMode(formatted, textLimit, chunkMode);
    if (!chunks.length && formatted) {
      chunks.push(formatted);
    }
    const trimmed = chunks.length === 1 ? chunks[0]?.trim() : undefined;
    if (!trimmed) {
      return {
        deliveryText,
        confirmedDelivery,
        alreadyDelivered: resolution.kind === "already-delivered",
      };
    }
    if (
      lastPartialText &&
      lastPartialText.startsWith(trimmed) &&
      trimmed.length < lastPartialText.length
    ) {
      return { deliveryText, confirmedDelivery, alreadyDelivered: false };
    }
    return {
      editText: trimmed,
      deliveryText,
      confirmedDelivery,
      alreadyDelivered: false,
    };
  };

  const updateDraftFromPartial = (text?: string) => {
    const cleaned = text?.trim();
    if (!cleaned || cleaned === lastPartialText) {
      return undefined;
    }
    if (
      lastPartialText &&
      lastPartialText.startsWith(cleaned) &&
      cleaned.length < lastPartialText.length
    ) {
      return undefined;
    }
    const boundarySettled = enterBlockPreviewActivity("text");
    progressDraft.resetActivity({ suppressed: true });
    lastPartialText = cleaned;
    if (firstAssistantPreviewPrefixPending) {
      firstAssistantPreviewPrefix = params.resolveResponsePrefix?.();
      firstAssistantPreviewPrefixPending = false;
      currentAssistantPreviewUsesPrefix = Boolean(firstAssistantPreviewPrefix);
    }
    const previewText =
      currentAssistantPreviewUsesPrefix && firstAssistantPreviewPrefix
        ? cleaned.startsWith(firstAssistantPreviewPrefix)
          ? cleaned
          : `${firstAssistantPreviewPrefix} ${cleaned}`
        : cleaned;
    draftStream?.updateAssistantText(previewText);
    hasStreamedPreview = true;
    return boundarySettled;
  };

  /** Progress reply callbacks shared by every preview-enabled turn dispatch. */
  const progressReplyOptions: Pick<
    GetReplyOptions,
    | "onPartialReply"
    | "onReasoningStream"
    | "onReasoningEnd"
    | "onAssistantMessageStart"
    | "onPlanUpdate"
    | "onToolStart"
    | "onItemEvent"
  > = {
    onPartialReply: (payloadResult) =>
      account.streamingMode === "progress" ? false : updateDraftFromPartial(payloadResult.text),
    onAssistantMessageStart: () => {
      lastPartialText = "";
      progressDraft.beginAssistantMessage();
      if (account.streamingMode === "block") {
        blockPreviewAssistantMessagePending = true;
      }
      return false;
    },
    onReasoningEnd: () => {
      // Hidden reasoning has no boundary; only rendered text, reasoning, or tools rotate preview posts.
      lastPartialText = "";
      progressDraft.resetReasoningProgress();
      return false;
    },
    onReasoningStream: async (payloadResult) => {
      if (account.streamingMode === "progress") {
        return await progressDraft.pushReasoningProgress(payloadResult.text || "Thinking…", {
          snapshot: payloadResult.isReasoningSnapshot === true,
        });
      }
      if (!lastPartialText) {
        const boundarySettled = enterBlockPreviewActivity("reasoning");
        draftStream?.update("Thinking…");
        hasStreamedPreview = true;
        await boundarySettled;
      }
      return false;
    },
    onPlanUpdate: async (payloadValue) => {
      if (!draftProgressEnabled || payloadValue.phase !== "update") {
        return false;
      }
      const boundarySettled = enterBlockPreviewActivity("tool");
      const progressSettled = progressDraft.pushPlanProgress(payloadValue.steps, {
        explanation: payloadValue.explanation,
        explanationFormat: payloadValue.explanationFormat,
      });
      hasStreamedPreview = true;
      const [, visible] = await Promise.all([boundarySettled, progressSettled]);
      return visible;
    },
    onToolStart: (payload) => progressDraft.pushToolEvent(payload),
    onItemEvent: async (payloadLocal) => {
      if (!draftProgressEnabled) {
        return false;
      }
      if (payloadLocal.hideFromChannelProgress || payloadLocal.suppressChannelProgress) {
        return progressDraft.pushItemEvent(payloadLocal);
      }
      const boundarySettled = enterBlockPreviewActivity("tool");
      const progressSettled = progressDraft.pushItemEvent(payloadLocal);
      hasStreamedPreview = true;
      const [, visible] = await Promise.all([boundarySettled, progressSettled]);
      return visible;
    },
  };

  const replyOptions: Pick<
    GetReplyOptions,
    | "progressPreambleEnabled"
    | "commentaryProgressEnabled"
    | "allowProgressCallbacksWhenSourceDeliverySuppressed"
    | "preserveProgressCallbackStartOrder"
    | "onObservedReplyDelivery"
    | "suppressDefaultToolProgressMessages"
    | "onPartialReply"
    | "onReasoningStream"
    | "onReasoningEnd"
    | "onAssistantMessageStart"
    | "onPlanUpdate"
    | "onToolStart"
    | "onItemEvent"
  > = {
    progressPreambleEnabled: draftProgressEnabled,
    commentaryProgressEnabled: progressDraft.commentaryProgressEnabled,
    allowProgressCallbacksWhenSourceDeliverySuppressed: draftProgressEnabled ? true : undefined,
    preserveProgressCallbackStartOrder: draftPreviewEnabled ? true : undefined,
    onObservedReplyDelivery: draftPreviewEnabled
      ? () => previewLifecycle.observeDelivery({ visibleReplySent: true })
      : undefined,
    ...(draftPreviewEnabled ? { suppressDefaultToolProgressMessages: true } : {}),
    ...progressReplyOptions,
  };

  const cleanup = async () => {
    try {
      await draftStream?.stop();
      await previewLifecycle.cleanup();
    } catch (err) {
      monitor.logVerboseMessage(`mattermost draft preview cleanup failed: ${String(err)}`);
    }
  };

  return {
    draftPreviewEnabled,
    draftProgressEnabled,
    draftStream,
    progressDraft,
    previewLifecycle,
    enterBlockPreviewActivity,
    updateDraftFromPartial,
    resolvePreviewFinalText,
    replyOptions,
    cleanup,
  };
}

export type MattermostTurnPreview = ReturnType<typeof createMattermostTurnPreview>;
