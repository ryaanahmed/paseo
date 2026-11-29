import { afterEach, expect, test } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConnectedHosts } from "./index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

// A disabled saved row never connects, so these checks touch no network.
async function hostsWithSavedPeer() {
  const home = await mkdtemp(path.join(os.tmpdir(), "paseo-peer-hosts-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const row = (registrationId: string, serverId: string, credentialFile: string | null) => ({
    registrationId,
    serverId,
    connection: "tcp://127.0.0.1:1",
    credentialFile,
    label: null,
    source: { id: "owner", key: registrationId },
    metadata: {},
    enabled: false,
    status: "disabled",
    targetDescription: "127.0.0.1:1",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
  });
  await writeFile(
    path.join(home, "hosts.json"),
    JSON.stringify([
      row("hst_view", "srv_view", null),
      row("hst_peer", "srv_peer", path.join(home, "grant-token")),
    ]),
  );
  const hosts = new ConnectedHosts(home, { serverId: "srv_self", label: "self" });
  cleanup.push(() => hosts.close());
  return hosts;
}

function route(hosts: ConnectedHosts, purpose: "client" | "agent", serverId: string) {
  return hosts.openRoute({
    purpose,
    serverId,
    scopeId: "scope",
    sourceId: "owner",
    originSessionId: "session",
    permissions: ["peer.deliver"],
    signal: new AbortController().signal,
    frame: () => {},
    ended: () => {},
  });
}

test("peer-only registrations stay out of viewing discovery and never leak the file path", async () => {
  const hosts = await hostsWithSavedPeer();
  expect((await hosts.list()).hosts.map((host) => host.registrationId)).toEqual(["hst_view"]);
  const all = await hosts.list({ includePeerHosts: true });
  expect(all.hosts.map((host) => host.registrationId)).toEqual(["hst_view", "hst_peer"]);
  expect(JSON.stringify(all)).not.toContain("grant-token");
  expect(JSON.stringify(all)).not.toContain("tcp://");
});

test("a viewing route to a peer-only registration is refused before connecting", async () => {
  const hosts = await hostsWithSavedPeer();
  await expect(route(hosts, "client", "srv_peer")).rejects.toMatchObject({
    code: "permission_denied",
  });
  // An agent route passes the purpose check and reaches the ordinary enabled check.
  await expect(route(hosts, "agent", "srv_peer")).rejects.toMatchObject({ code: "host_disabled" });
  await expect(route(hosts, "client", "srv_view")).rejects.toMatchObject({ code: "host_disabled" });
});

test("only an access manager may attach or change a host-link credential", async () => {
  const hosts = await hostsWithSavedPeer();
  const source = { sourceId: "owner", manageSources: false };
  await expect(
    hosts.add({ connection: "tcp://127.0.0.1:2", credentialFile: "/abs/token" }, source),
  ).rejects.toMatchObject({ code: "permission_denied" });
  await expect(
    hosts.update("hst_view", { credentialFile: "/abs/token" }, source),
  ).rejects.toMatchObject({ code: "permission_denied" });
  await expect(
    hosts.update("hst_peer", { connection: "tcp://127.0.0.1:3" }, source),
  ).rejects.toMatchObject({ code: "permission_denied" });
});
