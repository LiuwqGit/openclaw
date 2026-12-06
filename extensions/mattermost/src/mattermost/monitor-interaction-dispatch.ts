import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { resolveMattermostInteractionReplyRootId } from "./monitor-context.js";
import { deliverMattermostReplyWithDraftPreview } from "./monitor-draft-delivery.js";
import type { MattermostEventPlan } from "./monitor-event-plan.js";
import { createMattermostTurnPreview, type MattermostTurnPreview } from "./monitor-turn-preview.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { deliverMattermostReplyPayload } from "./reply-delivery.js";
import type { ReplyPayload } from "./runtime-api.js";
import { sendMessageMattermost } from "./send.js";
import { recordMattermostThreadParticipation } from "./thread-participation.js";

export async function dispatchMattermostInteractionReply(
  monitor: MattermostMonitorContext,
  eventPlan: MattermostEventPlan,
  params: {
    ctxPayload: ReturnType<MattermostEventPlan["buildContext"]>;
    interactionMessageSid: string;
    sourcePostId: string;
    kind: "button-click" | "model picker";
  },
) {
  const { account, cfg, client, core, runtime } = monitor;
  const { channelId, kind, route, thread, to } = eventPlan;
  const { replyOptions, replyPipeline, tableMode, textLimit } = eventPlan.createReplyPlan();
  const isModelPicker = params.kind === "model picker";
  // Button-click turns share the typed-message streaming contract: a live progress preview
  // while the agent works, then an in-place finalization or a normal send. Model picker
  // confirmations stay immediate and keep their pre-trimmed text path.
  const preview = isModelPicker
    ? undefined
    : createMattermostTurnPreview({
        monitor,
        channelId,
        rootId: thread.effectiveReplyToId,
        tableMode,
        textLimit,
      });
  const resolveReplyToId = (payloadReplyToId?: string) =>
    resolveMattermostInteractionReplyRootId({
      kind,
      threadRootId: thread.effectiveReplyToId,
      replyToId: payloadReplyToId,
      interactionMessageSid: params.interactionMessageSid,
      sourcePostId: params.sourcePostId,
    });
  // Picker confirmations preserve their immediate, pre-trimmed text path.
  const deliverModelPickerPayload = async (payload: ReplyPayload) => {
    const reply = {
      ...payload,
      text: core.channel.text.convertMarkdownTables(payload.text ?? "", tableMode).trim(),
    };
    return await deliverMattermostReplyPayload({
      core,
      cfg,
      payload: reply,
      channelId,
      accountId: account.accountId,
      agentId: route.agentId,
      replyToId: resolveReplyToId(reply.replyToId),
      textLimit,
      tableMode: "off",
      sendMessage: sendMessageMattermost,
    });
  };
  const deliverButtonPayload =
    (turnPreview: MattermostTurnPreview) =>
    async (payload: ReplyPayload, info: { kind: string }) => {
      const { draftStream } = turnPreview;
      if (info.kind === "final") {
        await turnPreview.enterBlockPreviewActivity("text");
        // Final text uses only confirmed-visible generations, so join prior boundary work before deciding whether to edit in place.
        await draftStream?.settleBoundaries();
      }
      // A visible same-thread final can be a send or an in-place draft edit; either path records participation.
      let threadParticipationRecorded = false;
      const markThreadParticipation = async () => {
        if (!threadParticipationRecorded && kind !== "direct" && thread.effectiveReplyToId) {
          threadParticipationRecorded = true;
          await recordMattermostThreadParticipation(
            account.accountId,
            channelId,
            thread.effectiveReplyToId,
          );
        }
      };
      const result = await deliverMattermostReplyWithDraftPreview({
        payload,
        info: { kind: info.kind as "tool" | "block" | "final" },
        kind,
        client,
        previewLifecycle: turnPreview.previewLifecycle,
        effectiveReplyToId: thread.effectiveReplyToId,
        resolvePreviewFinalText: turnPreview.resolvePreviewFinalText,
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
            replyToId: resolveReplyToId(payloadToDeliver.replyToId),
            textLimit,
            tableMode,
            sendMessage: sendMessageMattermost,
          });
          if (deliveryResult.visibleReplySent) {
            runtime.log?.(`delivered button-click reply to ${to}`);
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
    };
  try {
    await core.channel.inbound.dispatch({
      cfg,
      channel: "mattermost",
      accountId: account.accountId,
      route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: thread.sessionKey },
      ctxPayload: params.ctxPayload,
      delivery: {
        observeMessageSent: true,
        deliver: preview
          ? deliverButtonPayload(preview)
          : (payload) => deliverModelPickerPayload(payload),
        onError: (err, info) => {
          runtime.error?.(`mattermost ${params.kind} ${info.kind} reply failed: ${String(err)}`);
        },
      },
      replyPipeline,
      ...(!isModelPicker
        ? { dispatcherOptions: { humanDelay: resolveHumanDelayConfig(cfg, route.agentId) } }
        : {}),
      replyOptions: preview
        ? {
            ...replyOptions,
            ...preview.replyOptions,
            disableBlockStreaming: preview.draftPreviewEnabled
              ? true
              : replyOptions.disableBlockStreaming,
          }
        : replyOptions,
    });
  } finally {
    await preview?.cleanup();
  }
}
