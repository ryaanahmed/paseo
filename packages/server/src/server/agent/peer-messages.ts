import type { SessionInboundMessage, DaemonPermission } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import type { AgentManager } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { ConnectedHosts } from "../connected-hosts/index.js";
import type { MessageReceipts } from "../message-receipts/index.js";
import type { AgentMessageDelivery, AgentPromptSource } from "./agent-messages/index.js";
import { createToolHosts } from "./host-operations/index.js";
import { buildAgentPrompt } from "./prompt-attachments.js";
import { IdleSendRefused, sendPromptToAgent } from "./agent-prompt.js";

export type PeerSend = Omit<
  Extract<SessionInboundMessage, { type: "agent.peer.send.request" }>,
  "type" | "requestId"
>;
export type PeerDelivery = Omit<
  Extract<SessionInboundMessage, { type: "agent.peer.deliver.request" }>,
  "type" | "requestId"
>;
export interface PeerReceipt {
  serverId: string;
  recipientAgentId: string;
  clientMessageId: string;
  queued: boolean;
}

export interface PeerMessagesDependencies {
  serverId: string;
  connectedHosts: ConnectedHosts;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentMessages: Pick<AgentMessageDelivery, "enqueue" | "sendDirect">;
  messageReceipts: Pick<MessageReceipts, "send">;
  logger: Logger;
}

/**
 * Agent-to-agent messages between daemons. The origin derives the sender and reply address
 * from its own records; the destination accepts them only from a grant-bound origin route.
 */
export class PeerMessages {
  constructor(private readonly deps: PeerMessagesDependencies) {}

  async send(
    msg: PeerSend,
    context: {
      sourceId: string;
      originSessionId: string;
    },
  ): Promise<PeerReceipt> {
    const { serverId, agentStorage } = this.deps;
    const sender = await agentStorage.get(msg.senderAgentId);
    if (!sender || sender.archivedAt) {
      throw peerFailure("sender_unknown", "Sender must be an active agent on this daemon");
    }

    // Derive the peer address from this daemon's identity and exact local record.
    const delivery: PeerDelivery = {
      originServerId: serverId,
      senderAgentId: sender.id,
      senderTitle: sender.title?.trim() || undefined,
      recipientAgentId: msg.recipientAgentId,
      text: msg.text,
      clientMessageId: msg.clientMessageId,
      replyTo: {
        serverId,
        agentId: sender.id,
        messageId: msg.clientMessageId,
      },
      activeTurnBehavior: msg.activeTurnBehavior ?? "queue",
      sessionMode: msg.sessionMode,
      images: msg.images,
      attachments: msg.attachments,
    };
    if (msg.serverId === serverId) return this.deliver(delivery, serverId);

    // The route asks the destination for peer delivery only, whatever this caller may do locally.
    const peerRoute = { ...context, permissions: ["peer.deliver"] as DaemonPermission[] };
    return createToolHosts(this.deps.connectedHosts, peerRoute).use(
      msg.serverId,
      async (client) => {
        const { requestId: _destinationRequestId, ...receipt } =
          await client.deliverPeerMessage(delivery);
        return receipt;
      },
    );
  }

  async deliver(msg: PeerDelivery, verifiedOriginServerId: string | null): Promise<PeerReceipt> {
    if (!verifiedOriginServerId) {
      throw peerFailure("permission_denied", "Peer delivery requires a verified origin route");
    }
    if (
      msg.originServerId !== verifiedOriginServerId ||
      msg.replyTo.serverId !== verifiedOriginServerId ||
      msg.replyTo.agentId !== msg.senderAgentId ||
      msg.replyTo.messageId !== msg.clientMessageId
    ) {
      throw peerFailure("origin_mismatch", "Peer origin and reply address do not match the route");
    }
    const { agentManager, agentStorage, agentMessages, messageReceipts, logger } = this.deps;
    const recipient = await agentStorage.get(msg.recipientAgentId);
    if (!recipient) throw peerFailure("recipient_unknown", "Recipient agent not found");

    const prompt = buildAgentPrompt(msg.text, msg.images, msg.attachments);
    const activeTurnBehavior = msg.activeTurnBehavior ?? "queue";
    const source: AgentPromptSource = {
      kind: "agent-message",
      agentId: msg.senderAgentId,
      serverId: verifiedOriginServerId,
      title: msg.senderTitle,
      replyTo: msg.replyTo,
    };

    // The receipt owns durable deduplication; a queued message answers once the queue holds it.
    let acceptQueued!: () => void;
    const queuedAdmission = new Promise<void>((accept) => {
      acceptQueued = accept;
    });
    let queued = false;
    const sent = messageReceipts.send({
      agentId: recipient.id,
      messageId: msg.clientMessageId,
      request: {
        prompt,
        originServerId: verifiedOriginServerId,
        senderAgentId: msg.senderAgentId,
        senderTitle: msg.senderTitle,
        replyTo: msg.replyTo,
        activeTurnBehavior,
        sessionMode: msg.sessionMode,
      },
      refusedBeforeSubmission: (error) => error instanceof IdleSendRefused,
      send: async (beforeDispatch) => {
        if (activeTurnBehavior === "reject") {
          await sendPromptToAgent({
            agentMessages,
            agentManager,
            agentStorage,
            agentId: recipient.id,
            prompt,
            messageId: msg.clientMessageId,
            source,
            activeTurnBehavior: "reject",
            sessionMode: msg.sessionMode,
            clearPendingPermissions: false,
            beforeDispatch,
            logger,
          });
          return;
        }
        await beforeDispatch();
        const receipt = agentMessages.enqueue({
          recipientId: recipient.id,
          messageId: msg.clientMessageId,
          prompt,
          source,
          activeTurnBehavior,
          sessionMode: msg.sessionMode,
          clearPendingPermissions: false,
        });
        queued = true;
        acceptQueued();
        await receipt.dispatched;
      },
    });
    void sent.catch((error: unknown) => {
      if (!queued) return;
      logger.warn(
        { err: error, agentId: recipient.id, messageId: msg.clientMessageId },
        "Failed to dispatch queued peer message",
      );
    });
    await Promise.race([sent, queuedAdmission]);

    return {
      serverId: this.deps.serverId,
      recipientAgentId: recipient.id,
      clientMessageId: msg.clientMessageId,
      queued: activeTurnBehavior === "queue",
    };
  }
}

export function peerFailure(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function peerErrorCode(failure: Error): string {
  if ("code" in failure && typeof failure.code === "string") return failure.code;
  if (failure.message === "agent_request_key_conflict") return "message_id_conflict";
  if (failure.message === "agent_request_outcome_unknown") return "outcome_unknown";
  if (failure instanceof IdleSendRefused) return failure.message;
  return "peer_send_failed";
}
