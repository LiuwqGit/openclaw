import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  isChannelPartialDeliveryError,
  type BuiltChannelInboundEventContext,
  type ChannelBotLoopProtectionFacts,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import type { MattermostPost } from "./client.js";
import { normalizeMattermostAllowEntry } from "./ingress-identity.js";
import {
  formatMattermostFinalDeliveryOutcomeLog,
  resolveMattermostReplyRootId,
} from "./monitor-context.js";
import { deliverMattermostReplyWithDraftPreview } from "./monitor-draft-delivery.js";
import type { MattermostEventPlan } from "./monitor-event-plan.js";
import type { MattermostIngressLifecycle } from "./monitor-ingress.js";
import { createMattermostTurnPreview } from "./monitor-turn-preview.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { deliverMattermostReplyPayload } from "./reply-delivery.js";
import type { HistoryEntry, ReplyPayload } from "./runtime-api.js";
import { createChannelMessageReplyPipeline } from "./runtime-api.js";
import { sendMessageMattermost } from "./send.js";
import { recordMattermostThreadParticipation } from "./thread-participation.js";

type MattermostInboundTurnParams = {
  post: MattermostPost;
  rawText: string;
  ctxPayload: BuiltChannelInboundEventContext;
  eventPlan: MattermostEventPlan;
  historyKey: string | null;
  historyLimit: number;
  channelHistories: Map<string, HistoryEntry[]>;
  pinnedMainDmOwner: string | null;
  botLoopProtection?: ChannelBotLoopProtectionFacts;
  turnAdoptionLifecycle?: MattermostIngressLifecycle;
};

export async function dispatchMattermostInboundTurn(
  monitor: MattermostMonitorContext,
  params: MattermostInboundTurnParams,
): Promise<void> {
  const { account, cfg, client, core, runtime } = monitor;
  const {
    botLoopProtection,
    channelHistories,
    ctxPayload,
    eventPlan,
    historyKey,
    historyLimit,
    pinnedMainDmOwner,
    post,
    rawText,
    turnAdoptionLifecycle,
  } = params;
  const { channelId, kind, route, senderId, thread, to } = eventPlan;
  const { effectiveReplyToId } = thread;
  const {
    replyOptions,
    replyPipeline: baseReplyPipeline,
    tableMode,
    textLimit,
  } = eventPlan.createReplyPlan();
  const { onModelSelected, typingCallbacks, resolveResponsePrefix, ...dispatcherPipeline } =
    createChannelMessageReplyPipeline({
      cfg,
      agentId: route.agentId,
      channel: "mattermost",
      accountId: account.accountId,
      typing: baseReplyPipeline.typing,
    });
  const preview = createMattermostTurnPreview({
    monitor,
    channelId,
    rootId: effectiveReplyToId,
    tableMode,
    textLimit,
    resolveResponsePrefix,
  });
  const { draftStream, previewLifecycle } = preview;
  const { enterBlockPreviewActivity, resolvePreviewFinalText } = preview;

  const dispatcherOptions: NonNullable<ChannelInboundTurnPlan["dispatcherOptions"]> = {
    ...dispatcherPipeline,
    humanDelay: resolveHumanDelayConfig(cfg, route.agentId),
    typingCallbacks,
  };
  const delivery: ChannelInboundTurnPlan["delivery"] = {
    observeMessageSent: true,
    deliver: async (payloadEntry: ReplyPayload, info) => {
      if (info.kind === "final") {
        await enterBlockPreviewActivity("text");
        // Final text uses only confirmed-visible generations, so join prior boundary work before deciding whether to edit in place.
        await draftStream?.settleBoundaries();
      }
      // A visible same-thread final can be a send or an in-place draft edit; either path records participation.
      let threadParticipationRecorded = false;
      const markThreadParticipation = async () => {
        if (!threadParticipationRecorded && kind !== "direct" && effectiveReplyToId) {
          threadParticipationRecorded = true;
          await recordMattermostThreadParticipation(
            account.accountId,
            channelId,
            effectiveReplyToId,
          );
        }
      };
      const result = await deliverMattermostReplyWithDraftPreview({
        payload: payloadEntry,
        info,
        kind,
        client,
        previewLifecycle,
        effectiveReplyToId,
        resolvePreviewFinalText,
        logVerboseMessage: monitor.logVerboseMessage,
        recordThreadParticipation: markThreadParticipation,
        findPostAfterPreview: draftStream?.findPostAfter,
        deliverPayload: async (payloadToDeliver) => {
          const finalTextResolution =
            info.kind === "final" &&
            !payloadToDeliver.isError &&
            payloadToDeliver.text !== undefined
              ? draftStream?.resolveFinalText(payloadToDeliver.text)
              : undefined;
          const resolvedPayload = finalTextResolution
            ? {
                ...payloadToDeliver,
                text:
                  finalTextResolution.kind === "already-delivered" ? "" : finalTextResolution.text,
              }
            : payloadToDeliver;
          const deliveryResult = await deliverMattermostReplyPayload({
            core,
            cfg,
            payload: resolvedPayload,
            channelId,
            accountId: account.accountId,
            agentId: route.agentId,
            replyToId: resolveMattermostReplyRootId({
              kind,
              threadRootId: effectiveReplyToId,
              replyToId: payloadToDeliver.replyToId,
            }),
            textLimit,
            tableMode,
            sendMessage: sendMessageMattermost,
          });
          const deliveryLog = formatMattermostFinalDeliveryOutcomeLog({
            outcome: deliveryResult.outcome,
            payload: resolvedPayload,
            to,
            accountId: account.accountId,
            agentId: route.agentId,
          });
          if (deliveryLog) {
            runtime.log?.(deliveryLog);
          }
          return deliveryResult;
        },
      }).catch(async (error: unknown) => {
        if (isChannelPartialDeliveryError(error)) {
          await markThreadParticipation();
        }
        throw error;
      });
      if (result.visibleReplySent) {
        await markThreadParticipation();
      }
      return result;
    },
    onError: (err, info) => {
      runtime.error?.(`mattermost ${info.kind} reply failed: ${String(err)}`);
    },
  };
  const inboundLastRouteSessionKey = resolveInboundLastRouteSessionKey({
    route,
    sessionKey: route.sessionKey,
  });

  try {
    await core.channel.inbound.run({
      channel: "mattermost",
      accountId: route.accountId,
      raw: post,
      log: (event) => {
        if (event.reason === "bot-loop-protection") {
          runtime.log?.(
            `mattermost: drop bot post (bot-loop-protection channel=${channelId} sender=${senderId})`,
          );
        }
      },
      adapter: {
        ingest: () => ({
          id: post.id ?? `${to}:${Date.now()}`,
          timestamp: post.create_at ?? undefined,
          rawText,
          textForAgent: ctxPayload.BodyForAgent,
          textForCommands: ctxPayload.CommandBody,
          raw: post,
        }),
        resolveTurn: () => ({
          cfg,
          channel: "mattermost",
          accountId: route.accountId,
          route: {
            agentId: route.agentId,
            dmScope: route.dmScope,
            sessionKey: route.sessionKey,
          },
          ctxPayload,
          botLoopProtection,
          record: {
            updateLastRoute:
              kind === "direct"
                ? {
                    sessionKey: inboundLastRouteSessionKey,
                    channel: "mattermost",
                    to,
                    accountId: route.accountId,
                    mainDmOwnerPin:
                      inboundLastRouteSessionKey === route.mainSessionKey && pinnedMainDmOwner
                        ? {
                            ownerRecipient: pinnedMainDmOwner,
                            senderRecipient: normalizeMattermostAllowEntry(senderId),
                            onSkip: ({ ownerRecipient, senderRecipient }) => {
                              monitor.logVerboseMessage(
                                `mattermost: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                              );
                            },
                          }
                        : undefined,
                  }
                : undefined,
            onRecordError: (err) => {
              monitor.logVerboseMessage(
                `mattermost: failed updating session meta id=${post.id ?? "unknown"}: ${String(err)}`,
              );
            },
          },
          history: {
            isGroup: Boolean(historyKey),
            historyKey: historyKey ?? undefined,
            historyMap: channelHistories,
            limit: historyLimit,
          },
          dispatcherOptions,
          delivery,
          replyOptions: {
            ...(turnAdoptionLifecycle
              ? bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle)
              : {}),
            onModelSelected,
            ...preview.replyOptions,
            disableBlockStreaming: preview.draftPreviewEnabled
              ? true
              : replyOptions.disableBlockStreaming,
          },
        }),
      },
    });
  } finally {
    await preview.cleanup();
  }
}
