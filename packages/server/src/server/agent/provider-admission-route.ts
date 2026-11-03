import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export interface ProviderAdmissionRoute {
  helperRealPath: string;
  helperSha256: string;
  helperWorkspace: string;
  lockPath: string;
  linuxBootId: string;
  hostId: string;
}

// Match the helper's workspaceJobs/heavyLockPath resolution. A private tooling
// checkout routes to its Git common directory, not its provider's working directory.
export async function resolveProviderAdmissionRoute(
  helper: string,
): Promise<ProviderAdmissionRoute> {
  if (!path.isAbsolute(helper)) throw new Error("Admission helper path must be absolute");
  const helperRealPath = await realpath(helper);
  if (path.basename(path.dirname(helperRealPath)) !== "build") {
    throw new Error("Admission helper must live in its workspace build directory");
  }
  const before = await stat(helperRealPath);
  if (!before.isFile()) throw new Error("Admission helper is not a regular file");
  const helperSha256 = createHash("sha256")
    .update(await readFile(helperRealPath))
    .digest("hex");
  const environment = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete environment[name];
  }
  const { stdout } = await execute(
    "git",
    [
      "-C",
      path.dirname(path.dirname(helperRealPath)),
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ],
    { env: environment, timeout: 5_000, maxBuffer: 64 * 1024, encoding: "utf8" },
  );
  const commonDirectory = stdout.trim();
  if (!path.isAbsolute(commonDirectory) || commonDirectory.includes("\n")) {
    throw new Error("Admission helper Git common directory is invalid");
  }
  const helperWorkspace = path.dirname(commonDirectory);
  const linuxBootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  const hostId = (await readFile("/etc/machine-id", "utf8")).trim();
  if (!/^[0-9a-f-]{36}$/.test(linuxBootId) || !/^[0-9a-f]{32}$/.test(hostId)) {
    throw new Error("Admission host identity is invalid");
  }
  const after = await stat(helperRealPath);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs ||
    (await realpath(helper)) !== helperRealPath
  ) {
    throw new Error("Admission helper changed while binding its route");
  }
  return {
    helperRealPath,
    helperSha256,
    helperWorkspace,
    lockPath: path.join(helperWorkspace, "runs", ".locks", "heavy-command"),
    linuxBootId,
    hostId,
  };
}
