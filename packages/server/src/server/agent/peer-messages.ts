import type { SessionInboundMessage, DaemonPermission } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import type { AgentManager } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { ConnectedHosts } from "../connected-hosts/index.js";
import type { MessageReceipts } from "../message-receipts/index.js";
import { createToolHosts } from "./host-operations/index.js";
import { buildAgentPrompt } from "./prompt-attachments.js";
import { sendPromptToAgent } from "./agent-prompt.js";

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

export class PeerMessages {
  constructor(
    private readonly serverId: string,
    private readonly connectedHosts: ConnectedHosts,
    private readonly agentManager: AgentManager,
    private readonly agentStorage: AgentStorage,
    private readonly messageReceipts: Pick<MessageReceipts, "send">,
    private readonly logger: Logger,
  ) {}

  async send(
    msg: PeerSend,
    context: {
      permissions: readonly DaemonPermission[];
      sourceId: string;
      originSessionId: string;
      queuedFinishNotification?: { callerAgentId: string };
    },
  ): Promise<PeerReceipt> {
    const sender = await this.agentStorage.get(msg.senderAgentId);
    if (!sender || sender.archivedAt) {
      throw peerFailure("sender_unknown", "Sender must be an active agent on this daemon");
    }

    // Derive the peer address from this daemon's identity and exact local record.
    const delivery: PeerDelivery = {
      originServerId: this.serverId,
      senderAgentId: sender.id,
      senderTitle: sender.title?.trim() || undefined,
      recipientAgentId: msg.recipientAgentId,
      text: msg.text,
      clientMessageId: msg.clientMessageId,
      replyTo: {
        serverId: this.serverId,
        agentId: sender.id,
        messageId: msg.clientMessageId,
      },
      activeTurnBehavior: msg.activeTurnBehavior ?? "queue",
      sessionMode: msg.sessionMode,
      images: msg.images,
      attachments: msg.attachments,
    };
    if (msg.serverId === this.serverId) {
      const notification = context.queuedFinishNotification;
      if (notification && notification.callerAgentId !== sender.id)
        throw peerFailure("permission_denied", "Finish caller does not match the sending agent");
      return this.deliver(delivery, this.serverId, notification);
    }
    return createToolHosts(this.connectedHosts, { ...context, permissions: ["peer.deliver"] }).use(
      msg.serverId,
      async (client) => {
        const { requestId: _destinationRequestId, ...receipt } =
          await client.deliverPeerMessage(delivery);
        return receipt;
      },
    );
  }

  async deliver(
    msg: PeerDelivery,
    verifiedOriginServerId: string | null,
    queuedFinishNotification?: { callerAgentId: string },
  ): Promise<PeerReceipt> {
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
    const recipient = await this.agentStorage.get(msg.recipientAgentId);
    if (!recipient) throw peerFailure("recipient_unknown", "Recipient agent not found");

    // The fork's receipt owns durable deduplication before the queue accepts a turn.
    const prompt = buildAgentPrompt(msg.text, msg.images, msg.attachments);
    const activeTurnBehavior = msg.activeTurnBehavior ?? "queue";
    await this.messageReceipts.send({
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
      send: async () => {
        await sendPromptToAgent({
          agentManager: this.agentManager,
          agentStorage: this.agentStorage,
          agentId: recipient.id,
          prompt,
          source: {
            kind: "agent-message",
            agentId: msg.senderAgentId,
            serverId: verifiedOriginServerId,
            title: msg.senderTitle,
            replyTo: msg.replyTo,
          },
          messageId: msg.clientMessageId,
          activeTurnBehavior,
          sessionMode: msg.sessionMode,
          clearPendingPermissions: false,
          ...(verifiedOriginServerId === this.serverId ? { queuedFinishNotification } : {}),
          logger: this.logger,
        });
      },
    });
    return {
      serverId: this.serverId,
      recipientAgentId: recipient.id,
      clientMessageId: msg.clientMessageId,
      queued: activeTurnBehavior === "queue",
    };
  }
}

export function peerFailure(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
