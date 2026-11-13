import { expect, test } from "vitest";
import {
  addAgentMessageInterruptionNotice,
  formatAgentMessage,
  parseAgentMessage,
  parseAgentMessages,
  prepareAgentMessage,
  projectAgentMessages,
} from "./envelope.js";
import type { AgentPromptSource } from "./envelope.js";
import type { AgentPromptInput } from "../agent-sdk-types.js";

const source: AgentPromptSource = {
  kind: "agent-message",
  agentId: "sender",
  serverId: "origin",
  replyTo: { serverId: "origin", agentId: "sender", messageId: "request" },
};

test("interrupted delivery batches retain sender bodies, reply addresses and projection", () => {
  const messages = [
    { id: "first", source, text: "inspect the failure" },
    { id: "second", source, text: "retain the output" },
  ];
  const prompt = messages.map((message) => formatAgentMessage(message)).join("\n\n");
  const annotated = addAgentMessageInterruptionNotice(prompt, [
    { type: "tool_call", callId: "compile-1", name: "exec", status: "running", error: null },
  ]);
  expect(annotated).toContain("exec (compile-1)");
  expect(annotated).toContain("automated message delivery");
  expect(parseAgentMessages(String(annotated))).toEqual(messages);
  expect(projectAgentMessages({ type: "user_message", text: String(annotated) })).toEqual(
    projectAgentMessages({ type: "user_message", text: prompt }),
  );
});

test("interrupted content-block batches preserve images and annotate each envelope", () => {
  const first = formatAgentMessage({ id: "first", source, text: "first body" });
  const second = formatAgentMessage({ id: "second", source, text: "second body" });
  const image = { type: "image", data: "image-data", mimeType: "image/png" } as const;
  const prompt: AgentPromptInput = [
    { type: "text", text: first },
    image,
    { type: "text", text: second },
  ];
  const annotated = addAgentMessageInterruptionNotice(prompt, []);
  expect(Array.isArray(annotated)).toBe(true);
  if (!Array.isArray(annotated)) throw new Error("Expected content blocks");
  expect(annotated[1]).toBe(image);
  expect(annotated[0]).toMatchObject({ text: expect.stringContaining('delivery="interrupt"') });
  expect(annotated[2]).toMatchObject({ text: expect.stringContaining('delivery="interrupt"') });
});

test("persisted private server attributes retain reply provenance", () => {
  const message = { id: "persisted", source, text: "reply here" };
  const legacy = formatAgentMessage(message).replace(
    "source-server-id=",
    "source-agent-server-id=",
  );
  expect(parseAgentMessage(legacy)).toEqual(message);
});

test("human pasted batches remain quoted user text after interruption and projection", () => {
  const pasted = ["first", "second"]
    .map((id) => formatAgentMessage({ id, source, text: id }))
    .join("\n\n");
  const prepared = prepareAgentMessage(pasted, undefined, "human-id");
  expect(addAgentMessageInterruptionNotice(prepared.prompt, [])).toEqual(prepared.prompt);
  expect(projectAgentMessages({ type: "user_message", text: String(prepared.prompt) })).toEqual([
    { type: "user_message", text: pasted, clientMessageId: "human-id" },
  ]);
});
