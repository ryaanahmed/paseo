export { createHostChannelTransport } from "../hosts/index.js";
export { HostTransportBudget } from "./buffering.js";
export { parseHostTarget } from "@getpaseo/protocol/host-target";
export type { SshTunnel } from "./ssh-tunnel.js";
export { createSshTunnel, resolveSshFailureDetail } from "./ssh-tunnel.js";
export { createHostTransportFactory, type HostTransportOptions } from "./transport.js";
export { createLeanHostClient } from "./lean.js";

import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { DaemonClient, type DaemonClientConfig } from "../daemon-client.js";
import { HostTransportBudget } from "./buffering.js";
import { createHostTransportFactory, type HostTransportOptions } from "./transport.js";

export function createHostClient(
  connection: string,
  config: Omit<DaemonClientConfig, "url"> & HostTransportOptions,
  budget?: HostTransportBudget,
): DaemonClient {
  const target = parseHostTarget(connection);
  const { webSocketAgent, transportFactory, ...clientConfig } = config;
  // A grant token travels only over SSH, WSS or loopback, never with a password or relay.
  if (config.hostLinkCredential) {
    if (target.password) throw new Error("Host-link credentials cannot use a password connection");
    if (target.kind === "socket" && target.offer)
      throw new Error("Relay host links are unavailable; use SSH, WSS, or loopback");
    if (target.kind === "socket" && !target.socketPath && !target.url.startsWith("wss://")) {
      const hostname = new URL(target.url).hostname;
      if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname))
        throw new Error("Host-link credentials require encrypted transport or loopback");
    }
  }
  return new DaemonClient({
    ...clientConfig,
    url: "ws://host-connector/ws",
    ...(target.password ? { password: target.password } : {}),
    transportFactory:
      transportFactory ?? createHostTransportFactory(connection, budget, { webSocketAgent }),
  });
}
