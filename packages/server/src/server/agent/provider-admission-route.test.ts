import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { resolveProviderAdmissionRoute } from "./provider-admission-route.js";

const execute = promisify(execFile);

test.skipIf(process.platform !== "linux")(
  "private helper checkout binds the primary admission lock",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "admission-route-"));
    const primary = path.join(root, "primary");
    const checkout = path.join(root, "private");
    try {
      await execute("git", ["init", primary]);
      await execute("git", [
        "-C",
        primary,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "Fixture",
      ]);
      await execute("git", ["-C", primary, "worktree", "add", "--detach", checkout]);
      await mkdir(path.join(checkout, "build"));
      const helper = path.join(checkout, "build", "worker");
      const contents = "Unexecuted helper identity fixture\n";
      await writeFile(helper, contents, { mode: 0o700 });
      const route = await resolveProviderAdmissionRoute(helper);
      expect(route.helperRealPath).toBe(helper);
      expect(route.helperWorkspace).toBe(primary);
      expect(route.lockPath).toBe(path.join(primary, "runs", ".locks", "heavy-command"));
      expect(route.helperSha256).toBe(createHash("sha256").update(contents).digest("hex"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("refuses a helper outside the supported workspace layout", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "admission-route-invalid-"));
  try {
    const helper = path.join(root, "worker");
    await writeFile(helper, "unexecuted", { mode: 0o700 });
    await expect(resolveProviderAdmissionRoute(helper)).rejects.toThrow(
      "workspace build directory",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
