import { describe, expect, it } from "vitest";
import { createWorkspaceCommand } from "./index.js";
import { restoreWorkspaceById } from "./restore.js";

type RecoveryClient = Parameters<typeof restoreWorkspaceById>[0];

describe("workspace restore", () => {
  it("offers exact-ID restore with JSON output", () => {
    const restore = createWorkspaceCommand().commands.find(
      (command) => command.name() === "restore",
    );
    expect(restore?.helpInformation()).toContain("<workspace-id>");
    expect(restore?.helpInformation()).toContain("--json");
  });

  it("inspects and restores the same archived workspace ID", async () => {
    const calls: string[] = [];
    const client = {
      inspectWorkspaceRecovery: async (id: string) => {
        calls.push(`inspect:${id}`);
        return {
          kind: "recoverable" as const,
          workspaceId: id,
          workspaceName: "Worker",
          action: "restore",
          branch: "work",
        };
      },
      restoreWorkspace: async (id: string) => {
        calls.push(`restore:${id}`);
      },
    } as RecoveryClient;

    expect(await restoreWorkspaceById(client, "workspace-full-id")).toEqual({
      workspaceId: "workspace-full-id",
      status: "restored",
      action: "restore",
    });
    expect(calls).toEqual(["inspect:workspace-full-id", "restore:workspace-full-id"]);
  });

  it("reports unavailable ownership and does not restore", async () => {
    const calls: string[] = [];
    const client = {
      inspectWorkspaceRecovery: async (id: string) => ({
        kind: "unavailable" as const,
        workspaceId: id,
        reason: "workspace_not_archived",
        message: "This workspace is not archived.",
      }),
      restoreWorkspace: async (id: string) => {
        calls.push(id);
      },
    } as RecoveryClient;

    await expect(restoreWorkspaceById(client, "workspace-full-id")).rejects.toMatchObject({
      code: "WORKSPACE_RECOVERY_UNAVAILABLE",
      message: "This workspace is not archived.",
      details: "workspace-full-id: workspace_not_archived",
    });
    expect(calls).toEqual([]);
  });
});
