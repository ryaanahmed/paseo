import { randomUUID } from "node:crypto";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { AgentExecution } from "@getpaseo/protocol/agent-execution";
import { type Command, Option } from "commander";
import type { AgentActiveTurnBehavior } from "@getpaseo/protocol/messages";
import { collectMultiple } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
import type { AgentMessageReceipt } from "@getpaseo/client/internal/daemon-client";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

/** Result type for agent send command */
export interface AgentSendResult {
  agentId: string;
  status: "queued" | "sent" | "completed" | "timeout" | "permission" | "error" | "unknown";
  messageId?: string;
  executionId?: string;
  deliveryHint?: string;
  message: string;
}

/** Schema for agent send output */
export const agentSendSchema: OutputSchema<AgentSendResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId", width: 12 },
    { header: "STATUS", field: "status", width: 12 },
    { header: "MESSAGE ID", field: "messageId" },
    { header: "MESSAGE", field: "message", width: 40 },
    { header: "DELIVERY", field: "deliveryHint" },
  ],
};

export interface AgentSendOptions extends CommandOptions {
  behavior?: AgentActiveTurnBehavior;
  wait?: boolean;
  interrupt?: boolean;
  steer?: boolean;
  queue?: boolean;
  messageId?: string;
  asUser?: boolean;
  server?: string;
  image?: string[];
  prompt?: string;
  promptFile?: string;
}

export function addSendOptions(cmd: Command): Command {
  return cmd
    .description("Send a message/task to an existing agent")
    .argument("<id>", "Agent ID (or prefix)")
    .argument("[prompt]", "The message to send")
    .option("--prompt <text>", "Provide the message inline as a flag")
    .option("--prompt-file <path>", "Read the message from a UTF-8 text file")
    .option("--image <path>", "Attach image(s) to the message", collectMultiple, [])
    .addOption(
      new Option(
        "--behavior <behavior>",
        "Leave out unless the message cannot wait. From an agent (PASEO_AGENT_ID set): queue (default) waits for the running turn to end, steer joins it, interrupt replaces it. From a person: interrupt (default) or steer",
      )
        .choices(["queue", "steer", "interrupt"])
        .conflicts(["interrupt", "steer", "queue"]),
    )
    .option("--interrupt", "Interrupt the active turn")
    .addOption(new Option("--steer", "Steer the active turn").conflicts(["interrupt", "queue"]))
    .addOption(
      new Option("--queue", "Wait for the current turn to end").conflicts(["interrupt", "steer"]),
    )
    .option("--message-id <id>", "Stable message ID for receipt reconciliation")
    .option("--as-user", "Send a human message without agent provenance")
    .option("--server <id>", "Connected destination server ID (defaults to this daemon)")
    .option("--wait", "Wait for a local message to finish; unavailable for remote peer sends")
    .option("--no-wait", "Return after acceptance (agent default)");
}

/**
 * Read image files and convert them to base64 data URIs
 */
async function readImageFiles(
  imagePaths: string[],
): Promise<Array<{ data: string; mimeType: string }>> {
  return Promise.all(
    imagePaths.map(async (path) => {
      try {
        const buffer = await readFile(path);
        const ext = extname(path).toLowerCase();

        let mimeType = "image/jpeg";
        switch (ext) {
          case ".png":
            mimeType = "image/png";
            break;
          case ".jpg":
          case ".jpeg":
            mimeType = "image/jpeg";
            break;
          case ".gif":
            mimeType = "image/gif";
            break;
          case ".webp":
            mimeType = "image/webp";
            break;
          default:
            mimeType = "image/jpeg";
        }

        return { data: buffer.toString("base64"), mimeType };
      } catch (err) {
        if (err && typeof err === "object" && "code" in err) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw {
          code: "IMAGE_READ_ERROR",
          message: `Failed to read image file: ${path}`,
          details: message,
        } satisfies CommandError;
      }
    }),
  );
}

async function resolvePromptInput(options: {
  promptArgument: string | undefined;
  promptOption: string | undefined;
  promptFile: string | undefined;
}): Promise<string> {
  const promptText = options.promptArgument?.trim();
  const promptOptionText = options.promptOption?.trim();
  const promptFilePath = options.promptFile?.trim();
  const providedSourceCount = [promptText, promptOptionText, promptFilePath].filter(Boolean).length;

  if (providedSourceCount > 1) {
    const error: CommandError = {
      code: "CONFLICTING_PROMPT_INPUT",
      message: "Provide exactly one of prompt argument, --prompt, or --prompt-file",
    };
    throw error;
  }

  if (promptText) {
    return options.promptArgument as string;
  }

  if (promptOptionText) {
    return options.promptOption as string;
  }

  if (!promptFilePath) {
    const error: CommandError = {
      code: "MISSING_PROMPT",
      message: "A prompt is required",
      details:
        "Usage: paseo agent send [options] <id> [prompt] | --prompt <text> | --prompt-file <path>",
    };
    throw error;
  }

  try {
    return await readFile(resolve(promptFilePath), "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "PROMPT_FILE_READ_ERROR",
      message: `Failed to read prompt file: ${promptFilePath}`,
      details: message,
    };
    throw error;
  }
}

type SendWaitState = Awaited<
  ReturnType<Awaited<ReturnType<typeof connectToDaemon>>["waitForFinish"]>
>;

function buildSendResult(
  agentIdArg: string,
  state: SendWaitState,
  behavior: AgentActiveTurnBehavior,
): AgentSendResult {
  const agentId = state.final?.id ?? agentIdArg;
  if (state.status === "timeout") {
    return { agentId, status: "timeout", message: "Timed out waiting for agent to finish" };
  }
  if (state.status === "permission") {
    return { agentId, status: "permission", message: "Agent is waiting for permission" };
  }
  if (state.status === "error") {
    return {
      agentId,
      status: "error",
      message: state.error ?? "Agent finished with error",
    };
  }
  if (behavior === "steer") {
    return {
      agentId,
      status: "sent",
      message:
        "Message accepted; recipient is idle. Completion of this steered message was not independently verified.",
    };
  }
  return { agentId, status: "completed", message: "Agent completed processing the message" };
}

// A queued send can outlive the current turn; only its submission receipt establishes completion.
async function waitForQueuedMessage(input: {
  getExecution: (agentId: string, messageId: string) => Promise<AgentExecution | null>;
  agentId: string;
  messageId: string;
}): Promise<AgentSendResult> {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    const execution = await input.getExecution(input.agentId, input.messageId);
    if (execution) {
      const result = queuedExecutionResult(execution, input.messageId);
      if (result) return result;
    }
    await new Promise((finishDelay) => setTimeout(finishDelay, 1000));
  }
  return {
    agentId: input.agentId,
    messageId: input.messageId,
    status: "timeout",
    message: "Timed out waiting for this message; it may still be queued or running",
  };
}

function queuedExecutionResult(
  execution: AgentExecution,
  messageId: string,
): AgentSendResult | null {
  if (execution.status === "starting" || execution.status === "running") return null;
  const completed = execution.status === "completed";
  return {
    agentId: execution.agentId,
    messageId,
    executionId: execution.executionId,
    status: completed ? "completed" : "error",
    message: completed
      ? "Agent completed processing this message"
      : `Message execution ${execution.status}${execution.errorCode ? `: ${execution.errorCode}` : ""}`,
  };
}

interface AcceptedSendInput {
  agentId: string;
  messageId: string;
  queued?: boolean;
}

function buildAcceptedSendResult(input: AcceptedSendInput): AgentSendResult {
  return {
    agentId: input.agentId,
    messageId: input.messageId,
    ...(input.queued
      ? {
          deliveryHint:
            "If the recipient is busy, this message waits until its turn ends. Use --steer to deliver at once.",
        }
      : {}),
    status: input.queued ? "queued" : "sent",
    message: input.queued
      ? "Message queued; not waiting for execution"
      : "Message accepted; not waiting for completion",
  };
}

type ConnectedClient = Awaited<ReturnType<typeof connectToDaemon>>;

function resolveDeliveryBehavior(options: AgentSendOptions): AgentActiveTurnBehavior {
  if (options.behavior) return options.behavior;
  if (options.queue) return "queue";
  if (options.interrupt) return "interrupt";
  if (options.steer) return "steer";
  return options.asUser ? "interrupt" : "queue";
}

function getAgentSender(options: AgentSendOptions): string | undefined {
  if (options.messageId !== undefined && !options.messageId.trim()) {
    throw {
      code: "INVALID_MESSAGE_ID",
      message: "--message-id must be nonempty",
    } satisfies CommandError;
  }
  if (options.asUser && options.server) {
    throw {
      code: "TARGET_AMBIGUOUS",
      message: "--server selects a peer destination; use --host for an explicit human target.",
    } satisfies CommandError;
  }
  if (options.asUser) {
    if (resolveDeliveryBehavior(options) === "queue") {
      throw {
        code: "QUEUE_REQUIRES_AGENT",
        message: "--queue requires an agent sender",
      } satisfies CommandError;
    }
    return undefined;
  }
  const sender = process.env.PASEO_AGENT_ID?.trim();
  if (!sender) {
    throw {
      code: "PEER_SENDER_REQUIRED",
      message: "PASEO_AGENT_ID must identify a local sender. Use --as-user for a human message.",
    } satisfies CommandError;
  }
  if (options.daemonTarget.kind !== "instance") {
    throw {
      code: "PEER_ORIGIN_REQUIRED",
      message: "Agent sends require a local origin daemon. Select its --home.",
    } satisfies CommandError;
  }
  return sender;
}

async function requireLocalSender(client: ConnectedClient, sender: string): Promise<void> {
  if ((await client.fetchAgent({ agentId: sender }))?.agent.id !== sender) {
    throw {
      code: "SEND_REJECTED",
      message: `Local sender agent not found: ${sender}`,
    } satisfies CommandError;
  }
}

async function resolveSendRecipient(
  client: ConnectedClient,
  id: string,
  sender?: string,
): Promise<string> {
  if (sender) await requireLocalSender(client, sender);
  const recipient = await client.fetchAgent({ agentId: id });
  if (!recipient) {
    throw { code: "SEND_REJECTED", message: `Agent not found: ${id}` } satisfies CommandError;
  }
  return recipient.agent.id;
}

function unknownReceipt(
  agentId: string,
  messageId: string,
  error: unknown,
  accepted: boolean,
): AgentSendResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    agentId,
    messageId,
    status: "unknown",
    message: accepted
      ? `Message accepted; completion could not be observed: ${message}`
      : `Submission acknowledgement was lost; acceptance is unknown: ${message}. Query this message ID before taking further action.`,
  };
}

function isUnknownAdmission(error: unknown): boolean {
  return (
    (error instanceof DaemonConnectionError && error.outcome === "unknown") ||
    (error instanceof Error && error.message === "agent_request_outcome_unknown")
  );
}

async function submitLocalMessage(input: {
  client: ConnectedClient;
  agentId: string;
  prompt: string;
  images: Awaited<ReturnType<typeof readImageFiles>> | undefined;
  messageId: string;
  sourceAgentId: string | undefined;
  behavior: AgentActiveTurnBehavior;
  wait: boolean;
}): Promise<AgentSendResult> {
  const { client, agentId, messageId, behavior, sourceAgentId } = input;
  let receipt: AgentMessageReceipt;
  try {
    receipt = await client.sendAgentMessage(agentId, input.prompt, {
      images: input.images,
      messageId,
      sourceAgentId,
      activeTurnBehavior: behavior,
    });
  } catch (error) {
    if (isUnknownAdmission(error)) return unknownReceipt(agentId, messageId, error, false);
    throw {
      code: "SEND_REJECTED",
      message: error instanceof Error ? error.message : String(error),
      details: { agentId, messageId },
    } satisfies CommandError;
  }
  if (!input.wait) {
    return buildAcceptedSendResult({
      agentId,
      messageId,
      queued: receipt.deliveryStatus === "queued" && behavior === "queue",
    });
  }
  try {
    if (sourceAgentId) {
      return await waitForQueuedMessage({
        agentId,
        messageId,
        getExecution: (id, clientMessageId) =>
          client.getAgentExecution(id, { kind: "submission", clientMessageId }),
      });
    }
    return {
      ...buildSendResult(agentId, await client.waitForFinish(agentId, 600000), behavior),
      messageId,
    };
  } catch (error) {
    return unknownReceipt(agentId, messageId, error, true);
  }
}

/** A remote peer send returns the destination's acceptance receipt; completion is not observable. */
async function submitRemotePeerMessage(input: {
  client: ConnectedClient;
  serverId: string;
  recipientAgentId: string;
  prompt: string;
  images: Awaited<ReturnType<typeof readImageFiles>> | undefined;
  messageId: string;
  sourceAgentId: string;
  behavior: AgentActiveTurnBehavior;
}): Promise<AgentSendResult> {
  const { client, recipientAgentId, messageId } = input;
  try {
    const receipt = await client.sendPeerMessage({
      senderAgentId: input.sourceAgentId,
      serverId: input.serverId,
      recipientAgentId,
      text: input.prompt,
      clientMessageId: messageId,
      activeTurnBehavior: input.behavior,
      images: input.images,
    });
    return buildAcceptedSendResult({
      agentId: receipt.recipientAgentId,
      messageId,
      queued: receipt.queued,
    });
  } catch (error) {
    if (isUnknownAdmission(error)) return unknownReceipt(recipientAgentId, messageId, error, false);
    throw {
      code: "SEND_REJECTED",
      message: error instanceof Error ? error.message : String(error),
      details: { agentId: recipientAgentId, messageId },
    } satisfies CommandError;
  }
}

export async function runSendCommand(
  agentIdArg: string,
  prompt: string | undefined,
  options: AgentSendOptions,
  command: Command,
): Promise<SingleResult<AgentSendResult>> {
  if (!agentIdArg.trim()) {
    throw { code: "MISSING_AGENT_ID", message: "Agent ID is required" } satisfies CommandError;
  }
  const sourceAgentId = getAgentSender(options);
  const promptInput = await resolvePromptInput({
    promptArgument: prompt,
    promptOption: options.prompt,
    promptFile: options.promptFile,
  });
  const images = options.image?.length ? await readImageFiles(options.image) : undefined;
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // Commander also supplies defaults to a negated boolean flag.
    const waitRequested = command.getOptionValueSource("wait") === "cli";
    const wait = waitRequested ? options.wait === true : Boolean(options.asUser);
    const localServerId = client.getLastServerInfoMessage()?.serverId;
    if (sourceAgentId && options.server && options.server !== localServerId) {
      if (wait) {
        throw {
          code: "REMOTE_WAIT_UNAVAILABLE",
          message:
            "Remote peer completion cannot be observed with this host link. Omit --wait to receive an acceptance receipt.",
        } satisfies CommandError;
      }
      await requireLocalSender(client, sourceAgentId);
      const data = await submitRemotePeerMessage({
        client,
        serverId: options.server,
        recipientAgentId: agentIdArg.trim(),
        prompt: promptInput,
        images,
        messageId: options.messageId ?? randomUUID(),
        sourceAgentId,
        behavior: resolveDeliveryBehavior(options),
      });
      return { type: "single", data, schema: agentSendSchema };
    }
    const agentId = await resolveSendRecipient(client, agentIdArg, sourceAgentId);
    const data = await submitLocalMessage({
      client,
      agentId,
      prompt: promptInput,
      images,
      messageId: options.messageId ?? randomUUID(),
      sourceAgentId,
      behavior: resolveDeliveryBehavior(options),
      wait,
    });
    return { type: "single", data, schema: agentSendSchema };
  } finally {
    await client.close().catch(() => undefined);
  }
}
