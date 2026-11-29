import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHostCommand } from "./index.js";

const client = {
  issueHostLink: vi.fn(async () => ({ requestId: "r", grantId: "grant-1", token: "secret-token" })),
  revokeHostLink: vi.fn(async () => ({ requestId: "r", revoked: true })),
  close: vi.fn(async () => undefined),
};

vi.mock("../../utils/client.js", () => ({ connectToDaemon: async () => client }));

let directory = "";
beforeEach(async () => {
  vi.clearAllMocks();
  directory = await mkdtemp(path.join(os.tmpdir(), "paseo-grant-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

async function issue(output: string): Promise<string> {
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("exit");
  }) as never);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await createHostCommand()
    .parseAsync(
      ["grant", "issue", "--origin-server-id", "srv_origin", "--output", output, "--json"],
      { from: "user" },
    )
    .catch((error: unknown) => {
      if (!exit.mock.calls.length) throw error;
    });
  return written.join("");
}

test("grant issue writes the token to a new private file and prints only its identity", async () => {
  const output = path.join(directory, "token");
  const printed = await issue(output);

  expect(client.issueHostLink).toHaveBeenCalledExactlyOnceWith("srv_origin");
  expect(await readFile(output, "utf8")).toBe("secret-token\n");
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(printed)).toEqual({
    grantId: "grant-1",
    expectedOriginServerId: "srv_origin",
    output,
  });
  expect(printed).not.toContain("secret-token");
});

test("grant issue revokes the new grant when its file cannot be created", async () => {
  const output = path.join(directory, "existing");
  await writeFile(output, "keep\n");
  await issue(output);

  expect(client.revokeHostLink).toHaveBeenCalledExactlyOnceWith("grant-1");
  expect(await readFile(output, "utf8")).toBe("keep\n");
});
