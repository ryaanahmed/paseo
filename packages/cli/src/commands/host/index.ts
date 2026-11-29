import { Command } from "commander";
import { writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { HostSummary, HostUpdate } from "@getpaseo/client";
import {
  withOutput,
  type CommandOptions,
  type OutputSchema,
  type CommandResult,
} from "../../output/index.js";
import { addJsonAndDaemonHostOptions, collectMultiple } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";

const schema: OutputSchema<HostSummary> = {
  idField: "registrationId",
  columns: [
    { header: "ID", field: "registrationId" },
    { header: "LABEL", field: "label" },
    { header: "SERVER", field: "serverId" },
    { header: "ENABLED", field: "enabled" },
    { header: "STATUS", field: "status" },
    { header: "SOURCE", field: (row) => `${row.source.id}/${row.source.key}` },
  ],
};
function metadata(values: string[] = []): Record<string, string> {
  return Object.fromEntries(
    values.map((entry) => {
      const split = entry.indexOf("=");
      if (split < 1) throw { code: "invalid_metadata", message: "Metadata must use key=value" };
      return [entry.slice(0, split), entry.slice(split + 1)];
    }),
  );
}
interface Options extends CommandOptions {
  credentialFile?: string;
  originServerId?: string;
  output?: string;
  label?: string;
  meta?: string[];
  removeMeta?: string[];
  connection?: string;
  replaceIdentity?: boolean;
}
async function run(
  action: string,
  id: string | undefined,
  options: Options,
): Promise<CommandResult<HostSummary>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    if (action === "add")
      return {
        type: "single",
        data: await client.addHost({
          connection: id!,
          credentialFile: options.credentialFile,
          label: options.label,
          metadata: metadata(options.meta),
        }),
        schema,
      };
    if (action === "ls")
      return {
        type: "list",
        data: (await client.listHosts({ includePeerHosts: true })).hosts,
        schema,
      };
    const host = (await client.listHosts({ includePeerHosts: true })).hosts.find(
      (entry) => entry.registrationId === id,
    );
    if (!host) throw { code: "host_unknown", message: `Unknown registration ${id}` };
    if (action === "inspect")
      return {
        type: "single",
        data: host,
        schema: { ...schema, renderHuman: () => JSON.stringify(host, null, 2) },
      };
    if (action === "rm") {
      await client.removeHost(id!);
      return { type: "single", data: host, schema };
    }
    const patch: HostUpdate = {};
    if (action === "enable" || action === "disable") patch.enabled = action === "enable";
    if (options.label !== undefined) patch.label = options.label || null;
    if (options.connection !== undefined) patch.connection = options.connection;
    if (options.credentialFile !== undefined) patch.credentialFile = options.credentialFile;
    if (options.replaceIdentity) patch.replaceIdentity = true;
    if (options.meta?.length || options.removeMeta?.length) {
      patch.metadata = { ...host.metadata, ...metadata(options.meta) };
      for (const key of options.removeMeta ?? []) delete patch.metadata[key];
    }
    return { type: "single", data: await client.updateHost(id!, patch), schema };
  } finally {
    await client.close();
  }
}
export function createHostCommand(): Command {
  const host = new Command("host").description("Manage hosts connected to the selected daemon");
  const grant = host.command("grant").description("Manage peer-only host-link grants");
  addJsonAndDaemonHostOptions(
    grant
      .command("issue")
      .requiredOption("--origin-server-id <id>", "Expected origin daemon identity")
      .requiredOption("--output <absolute-path>", "New private token file"),
  ).action(
    withOutput<{ grantId: string; expectedOriginServerId: string; output: string }, []>(
      async (options: Options, _command: Command) => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          if (!isAbsolute(options.output!)) throw new Error("Grant output path must be absolute");
          const issued = await client.issueHostLink(options.originServerId!);
          try {
            await writeFile(options.output!, `${issued.token}\n`, { flag: "wx", mode: 0o600 });
          } catch (error) {
            await client.revokeHostLink(issued.grantId);
            throw error;
          }
          return {
            type: "single" as const,
            data: {
              grantId: issued.grantId,
              expectedOriginServerId: options.originServerId!,
              output: options.output!,
            },
            schema: {
              idField: "grantId" as const,
              columns: [
                { header: "GRANT", field: "grantId" },
                { header: "ORIGIN", field: "expectedOriginServerId" },
                { header: "FILE", field: "output" },
              ],
            },
          };
        } finally {
          await client.close();
        }
      },
    ),
  );
  addJsonAndDaemonHostOptions(grant.command("ls")).action(
    withOutput<{ id: string; expectedOriginServerId: string }, []>(
      async (options: Options, _command: Command) => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          return {
            type: "list" as const,
            data: (await client.listHostLinks()).grants,
            schema: {
              idField: "id",
              columns: [
                { header: "GRANT", field: "id" },
                { header: "ORIGIN", field: "expectedOriginServerId" },
              ],
            },
          };
        } finally {
          await client.close();
        }
      },
    ),
  );
  addJsonAndDaemonHostOptions(grant.command("revoke").argument("<grant-id>")).action(
    withOutput<{ grantId: string; revoked: boolean }, [string]>(
      async (grantId: string, options: Options, _command: Command) => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const result = await client.revokeHostLink(grantId);
          return {
            type: "single" as const,
            data: { grantId, revoked: result.revoked },
            schema: {
              idField: "grantId" as const,
              columns: [
                { header: "GRANT", field: "grantId" },
                { header: "REVOKED", field: "revoked" },
              ],
            },
          };
        } finally {
          await client.close();
        }
      },
    ),
  );
  addJsonAndDaemonHostOptions(
    host.command("ls").description("List saved hosts, including disabled and failed entries"),
  ).action(withOutput((options: Options, _command: Command) => run("ls", undefined, options)));
  addJsonAndDaemonHostOptions(
    host
      .command("add")
      .argument("<connection>")
      .option("--credential-file <absolute-path>", "Private host-link token file, mode 600")
      .option("--label <name>")
      .option("--meta <key=value>", "Set metadata", collectMultiple, []),
  ).action(
    withOutput((connection: string, options: Options, _command: Command) =>
      run("add", connection, options),
    ),
  );
  addJsonAndDaemonHostOptions(
    host
      .command("update")
      .argument("<registration-id>")
      .option("--label <name>")
      .option("--connection <connection>")
      .option("--credential-file <absolute-path>", "Private host-link token file, mode 600")
      .option("--replace-identity", "Accept a new destination identity")
      .option("--meta <key=value>", "Replace supplied metadata keys", collectMultiple, [])
      .option("--remove-meta <key>", "Remove a metadata key", collectMultiple, []),
  ).action(
    withOutput((id: string, options: Options, _command: Command) => run("update", id, options)),
  );
  for (const action of ["inspect", "enable", "disable", "rm"])
    addJsonAndDaemonHostOptions(host.command(action).argument("<registration-id>")).action(
      withOutput((id: string, options: Options, _command: Command) => run(action, id, options)),
    );
  return host;
}
