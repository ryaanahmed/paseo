import { AgentMessageRejectedError } from "@getpaseo/client/internal/daemon-client";
import { randomUUID } from "node:crypto";
import type { AgentExecution } from "@getpaseo/protocol/agent-execution";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import { type Command, Option } from "commander";
import { collectMultiple } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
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
  message: string;
  deliveryHint?: string;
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
  behavior?: ActiveTurnBehavior;
  wait?: boolean;
  interrupt?: boolean;
  steer?: boolean;
  queue?: boolean;
  server?: string;
  messageId?: string;
  asUser?: boolean;
  image?: string[];
  prompt?: string;
  promptFile?: string;
}

function resolveDeliveryBehavior(options: AgentSendOptions, asUser: boolean): ActiveTurnBehavior {
  if (options.behavior) return options.behavior;
  if (options.queue) return "queue";
  if (options.interrupt) return "interrupt";
  if (options.steer) return "steer";
  return asUser ? "interrupt" : "queue";
}

export function addSendOptions(cmd: Command): Command {
  return cmd
    .description("Send a peer message through this daemon, or use --as-user for a human message")
    .argument("<id>", "Agent ID (or prefix)")
    .argument("[prompt]", "The message to send")
    .option("--prompt <text>", "Provide the message inline as a flag")
    .option("--prompt-file <path>", "Read the message from a UTF-8 text file")
    .option("--image <path>", "Attach image(s) to the message", collectMultiple, [])
    .addOption(
      new Option("--behavior <behavior>", "Explicit active-turn behavior")
        .choices(["interrupt", "steer"])
        .conflicts(["interrupt", "steer", "queue"]),
    )
    .option("--server <id>", "Connected destination server ID (defaults to this daemon)")
    .option("--message-id <id>", "Stable peer message ID for an explicit retry or reconciliation")
    .option("--as-user", "Send through the legacy human message path")
    .option("--interrupt", "Interrupt the active turn (default for human messages)")
    .addOption(
      new Option("--steer", "Steer the active turn (agent messages queue by default)").conflicts([
        "interrupt",
        "queue",
      ]),
    )
    .addOption(
      new Option("--queue", "Queue until the recipient is available").conflicts([
        "interrupt",
        "steer",
      ]),
    )
    .option("--wait", "Wait for a local message to finish; unavailable for remote peer sends")
    .option("--no-wait", "Return after acceptance without waiting for completion (peer default)");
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
  activeTurnBehavior: ActiveTurnBehavior,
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
  if (activeTurnBehavior === "steer") {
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
  const deadline = Date.now() + 600000;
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
interface SubmittedMessage {
  agentId: string;
  serverId: string;
  queued: boolean;
}

async function submitHumanMessage(input: {
  client: ConnectedClient;
  agentIdArg: string;
  text: string;
  images: Array<{ data: string; mimeType: string }> | undefined;
  messageId: string;
  activeTurnBehavior: ActiveTurnBehavior;
  attempted: (agentId: string) => void;
}): Promise<SubmittedMessage> {
  const recipient = await input.client.fetchAgent({ agentId: input.agentIdArg });
  if (!recipient) throw new AgentMessageRejectedError(`Agent not found: ${input.agentIdArg}`);
  input.attempted(recipient.agent.id);
  const acknowledgement = await input.client.sendAgentMessage(recipient.agent.id, input.text, {
    images: input.images,
    messageId: input.messageId,
    activeTurnBehavior: input.activeTurnBehavior,
  });
  return {
    agentId: acknowledgement.agentId,
    serverId: input.client.getLastServerInfoMessage()?.serverId ?? "self",
    queued: acknowledgement.queued === true,
  };
}

async function submitPeerMessage(input: {
  client: ConnectedClient;
  senderAgentId: string;
  agentIdArg: string;
  serverId: string | undefined;
  text: string;
  images: Array<{ data: string; mimeType: string }> | undefined;
  messageId: string;
  activeTurnBehavior: ActiveTurnBehavior;
  attempted: (agentId: string) => void;
}): Promise<SubmittedMessage> {
  const sender = await input.client.fetchAgent({ agentId: input.senderAgentId });
  if (!sender || sender.agent.id !== input.senderAgentId) {
    throw new AgentMessageRejectedError(`Local sender agent not found: ${input.senderAgentId}`);
  }
  const serverId = input.serverId ?? input.client.getLastServerInfoMessage()!.serverId;
  input.attempted(input.agentIdArg);
  const acknowledgement = await input.client.sendPeerMessage({
    senderAgentId: input.senderAgentId,
    serverId,
    recipientAgentId: input.agentIdArg,
    text: input.text,
    clientMessageId: input.messageId,
    activeTurnBehavior: input.activeTurnBehavior,
    images: input.images,
  });
  return {
    agentId: acknowledgement.recipientAgentId,
    serverId: acknowledgement.serverId,
    queued: acknowledgement.queued,
  };
}

async function waitForAcceptedMessage(input: {
  client: ConnectedClient;
  submitted: SubmittedMessage;
  messageId: string;
  activeTurnBehavior: ActiveTurnBehavior;
  asUser: boolean;
}): Promise<AgentSendResult> {
  if (!input.asUser || input.activeTurnBehavior === "queue") {
    return waitForQueuedMessage({
      getExecution: (agentId, id) =>
        input.client.getAgentExecution(agentId, { kind: "submission", clientMessageId: id }),
      agentId: input.submitted.agentId,
      messageId: input.messageId,
    });
  }
  const state = await input.client.waitForFinish(input.submitted.agentId, 600000);
  return {
    ...buildSendResult(input.submitted.agentId, state, input.activeTurnBehavior),
    messageId: input.messageId,
  };
}

function validateAgentId(agentIdArg: string): void {
  if (agentIdArg.trim()) return;
  throw {
    code: "MISSING_AGENT_ID",
    message: "Agent ID is required",
    details: "Usage: paseo agent send [options] <id> [prompt]",
  } satisfies CommandError;
}

function validateSendContext(options: AgentSendOptions, sourceAgentId: string | undefined): void {
  if (options.messageId !== undefined && !options.messageId.trim()) {
    throw {
      code: "INVALID_MESSAGE_ID",
      message: "--message-id must be nonempty",
    } satisfies CommandError;
  }
  if (!options.asUser && !sourceAgentId) {
    throw {
      code: "PEER_SENDER_REQUIRED",
      message: "PASEO_AGENT_ID must identify a local sender. Use --as-user for a human message.",
    } satisfies CommandError;
  }
  if (!options.asUser && options.daemonTarget.kind !== "instance") {
    throw {
      code: "PEER_ORIGIN_REQUIRED",
      message: "Peer sends require a local origin daemon. Select its --home, not --host.",
    } satisfies CommandError;
  }
  if (options.asUser && options.server) {
    throw {
      code: "TARGET_AMBIGUOUS",
      message: "--server selects a peer destination; use --host for an explicit human target.",
    } satisfies CommandError;
  }
}

function validatePeerWait(options: AgentSendOptions, originServerId: string | undefined): void {
  if (
    !options.asUser &&
    options.wait === true &&
    options.server &&
    options.server !== originServerId
  ) {
    throw {
      code: "REMOTE_WAIT_UNAVAILABLE",
      message:
        "Remote peer completion cannot be observed with this host link. Omit --wait to receive an acceptance receipt.",
    } satisfies CommandError;
  }
}

function shouldWaitForSend(options: AgentSendOptions): boolean {
  return options.wait ?? Boolean(options.asUser);
}

export async function runSendCommand(
  agentIdArg: string,
  prompt: string | undefined,
  options: AgentSendOptions,
  _command: Command,
): Promise<SingleResult<AgentSendResult>> {
  validateAgentId(agentIdArg);
  const promptInput = await resolvePromptInput({
    promptArgument: prompt,
    promptOption: options.prompt,
    promptFile: options.promptFile,
  });
  const sourceAgentId = process.env.PASEO_AGENT_ID?.trim();
  validateSendContext(options, sourceAgentId);

  const client = await connectToDaemon({ target: options.daemonTarget });
  const attempted: { value: { agentId: string; messageId: string } | null } = { value: null };
  let accepted: { agentId: string; messageId: string } | null = null;

  try {
    validatePeerWait(options, client.getLastServerInfoMessage()?.serverId);
    // Read image files if provided
    const images =
      options.image && options.image.length > 0 ? await readImageFiles(options.image) : undefined;

    const messageId = options.messageId ?? randomUUID();
    const activeTurnBehavior = resolveDeliveryBehavior(options, Boolean(options.asUser));
    const submitted = options.asUser
      ? await submitHumanMessage({
          client,
          agentIdArg,
          text: promptInput,
          images,
          messageId,
          activeTurnBehavior,
          attempted: (agentId) => {
            attempted.value = { agentId, messageId };
          },
        })
      : await submitPeerMessage({
          client,
          senderAgentId: sourceAgentId!,
          agentIdArg,
          serverId: options.server,
          text: promptInput,
          images,
          messageId,
          activeTurnBehavior,
          attempted: (agentId) => {
            attempted.value = { agentId, messageId };
          },
        });
    accepted = { agentId: submitted.agentId, messageId };

    // If --no-wait, return immediately
    if (!shouldWaitForSend(options)) {
      return {
        type: "single",
        data: buildAcceptedSendResult({
          agentId: submitted.agentId,
          messageId,
          queued: submitted.queued,
        }),
        schema: agentSendSchema,
      };
    }

    const result = await waitForAcceptedMessage({
      client,
      submitted,
      messageId,
      activeTurnBehavior,
      asUser: Boolean(options.asUser),
    });
    return {
      type: "single",
      data: result,
      schema: agentSendSchema,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Durable acceptance survives losing the connection used to observe its execution.
    if (accepted) {
      return {
        type: "single",
        data: {
          ...accepted,
          status: "unknown",
          message: `Message accepted; completion could not be observed: ${message}`,
        },
        schema: agentSendSchema,
      };
    }

    if (err instanceof AgentMessageRejectedError) {
      throw {
        code: "SEND_REJECTED",
        message: err.message,
        ...(attempted.value ? { details: attempted.value } : {}),
      } satisfies CommandError;
    }
    // A missing acknowledgement cannot distinguish a rejected send from a persisted queue entry.
    if (attempted.value) {
      return {
        type: "single",
        data: {
          ...attempted.value,
          status: "unknown",
          message: `Submission acknowledgement was lost; acceptance is unknown: ${message}. Query this message ID before taking further action.`,
        },
        schema: agentSendSchema,
      };
    }

    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const error: CommandError = {
      code: "SEND_FAILED",
      message: `Failed to send message: ${message}`,
    };
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}
