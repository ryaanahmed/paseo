import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { acquirePidLock, releasePidLock } from "../pid-lock.js";
import {
  journalCommandExitCode,
  parseJournalCommand,
  runJournalCommand,
} from "./provider-admission-journal-cli.js";
import {
  ProviderAdmissionJournal,
  providerAdmissionJournalDirectory,
} from "./provider-admission-journal.js";
import {
  fixtureBinding,
  fixtureRegistration,
  noRetryPolicy,
} from "./provider-admission-journal.fixture.js";
import { resolveProviderAdmissionRoute } from "./provider-admission-route.js";

const execute = promisify(execFile);

test("offline inspection of a home without a journal creates no files", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "admission-inspect-"));
  try {
    const result = await runJournalCommand(parseJournalCommand(["inspect", "--home", home]));
    expect(result.status).toBe("clear");
    expect(result.journal.unresolved).toEqual([]);
    expect(await readdir(home)).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a live supervisor prevents an offline clear receipt", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "admission-inspect-busy-"));
  try {
    await acquirePidLock(home, null);
    const result = await runJournalCommand(parseJournalCommand(["inspect", "--home", home]));
    expect(result.status).toBe("in-use");
    const settlement = await runJournalCommand(
      parseJournalCommand(["settle", "--home", home, "--id", "request-one"]),
    );
    expect(settlement.status).toBe("in-use");
    expect(settlement.settlement).toBeNull();
  } finally {
    await releasePidLock(home);
    await rm(home, { recursive: true, force: true });
  }
});

test("unrecognized journal entries refuse offline clear without repairing files", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "admission-inspect-invalid-"));
  const journal = path.join(home, "runtime", "provider-admissions");
  try {
    await mkdir(journal, { recursive: true, mode: 0o700 });
    await writeFile(path.join(journal, "unknown"), "preserve", { mode: 0o600 });
    const result = await runJournalCommand(parseJournalCommand(["inspect", "--home", home]));
    expect(result.status).toBe("refused");
    expect(result.journal.error).toContain("unexpected_entry");
    expect(await readdir(journal)).toEqual(["unknown"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("offline settlement requires one exact ID and an absolute home", () => {
  expect(() => parseJournalCommand(["settle", "--home", "/fixture"])).toThrow("exact --id");
  expect(() => parseJournalCommand(["inspect", "--home", "relative"])).toThrow("absolute");
  expect(() => parseJournalCommand(["inspect", "--home", "/fixture", "--id", "x"])).toThrow(
    "does not accept",
  );
  expect(() => parseJournalCommand(["inspect", "--home", "/fixture", "--home", "/other"])).toThrow(
    "repeated option",
  );
});

test.skipIf(process.platform !== "linux")(
  "offline settlement retains uncertainty and clears only the exact released ID",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "admission-offline-settle-"));
    const home = path.join(root, "home");
    const workspace = path.join(root, "workspace");
    const helper = path.join(workspace, "build", "worker");
    try {
      await mkdir(home, { mode: 0o700 });
      await execute("git", ["init", workspace]);
      await mkdir(path.dirname(helper));
      await writeFile(
        helper,
        `#!/usr/bin/env node
const fs = require("node:fs");
const id = process.argv[process.argv.indexOf("--id") + 1];
fs.appendFileSync(__dirname + "/calls", id + "\\n");
process.stdout.write(JSON.stringify({id, status: fs.readFileSync(__dirname + "/reply", "utf8").trim()}));
`,
        { mode: 0o700 },
      );
      await writeFile(path.join(workspace, "build", "reply"), "retained");
      const route = await resolveProviderAdmissionRoute(helper);
      const binding = {
        ...fixtureBinding,
        ...route,
        helper,
        executionRoot: path.join(home, "executions"),
      };
      const registration = {
        ...fixtureRegistration,
        executionRoot: binding.executionRoot,
        linuxBootId: binding.linuxBootId,
        owner: { ...fixtureRegistration.owner, executablePath: helper, sha256: route.helperSha256 },
      };
      const journal = await ProviderAdmissionJournal.open({
        directory: providerAdmissionJournalDirectory(home),
        binding,
        create: true,
        cleanupPolicy: noRetryPolicy,
        release: async () => {
          throw new Error("Only the offline command may settle this fixture");
        },
      });
      for (const id of ["request-one", "request-two"]) {
        await journal.admit({
          owner: { kind: "agent", id },
          requestKind: "runtime",
          registration,
          newRequestId: () => id,
          signal: null,
        });
        journal.releaseLive(id);
      }
      const command = parseJournalCommand(["settle", "--home", home, "--id", "request-one"]);
      const retained = await runJournalCommand(command);
      expect(retained.settlement).toBe("retained");
      expect(journalCommandExitCode(retained)).toBe(1);
      expect(retained.journal.unresolved.map((r) => r.requestId).sort()).toEqual([
        "request-one",
        "request-two",
      ]);
      await writeFile(path.join(workspace, "build", "reply"), "released");
      const released = await runJournalCommand(command);
      expect(released.settlement).toBe("settled");
      expect(released.status).toBe("unresolved");
      expect(journalCommandExitCode(released)).toBe(0);
      expect(released.journal.unresolved.map((r) => r.requestId)).toEqual(["request-two"]);
      const final = await runJournalCommand(
        parseJournalCommand(["settle", "--home", home, "--id", "request-two"]),
      );
      expect(journalCommandExitCode(final)).toBe(0);
      const clear = await runJournalCommand(parseJournalCommand(["inspect", "--home", home]));
      expect(clear.status).toBe("clear");
      expect(journalCommandExitCode(clear)).toBe(0);
      expect(
        await readdir(path.join(providerAdmissionJournalDirectory(home), "settled")),
      ).toHaveLength(2);
      expect(await readFile(path.join(workspace, "build", "calls"), "utf8")).toBe(
        "request-one\nrequest-one\nrequest-two\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
