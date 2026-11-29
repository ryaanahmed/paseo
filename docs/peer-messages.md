# Peer messages across connected hosts

Each agent submits a peer message to its own daemon. The origin daemon supplies the sender identity and reply address, then routes the message through a saved host registration. The destination accepts delivery only through a peer-only host-link grant bound to the origin server ID. The message enters the destination's durable receipt and queue path.

On the destination daemon, issue a grant for the origin server ID:

```sh
paseo host grant issue --origin-server-id <origin-server-id> --output /absolute/private/token-file
```

Issue the grant through a local daemon connection or TLS; an unencrypted external connection is rejected because the response contains the one-time token. The CLI creates the token file with mode `600` and prints only the grant ID, origin ID, and file path. Transfer that file privately to the origin host. On the origin daemon, add the destination with `paseo host add <connection> --credential-file /absolute/private/token-file`. The credential path is stored in the origin daemon's private host configuration; the token is read at connection time and sent only in the WebSocket hello. SSH, WSS, local sockets, and loopback connections are supported for host-link credentials. Relay host links are not yet supported. To allow replies, repeat the grant and registration in the other direction. Revoke a grant on its issuing daemon with `paseo host grant revoke <grant-id>`; this closes its active physical and virtual sessions. Messages already accepted into the destination's durable queue remain pending and may run when admission clears.

`paseo agent send <recipient-id> <message> --server <destination-server-id>` acknowledges acceptance by default. Its message ID identifies the submission for an explicit retry or reconciliation; pass `--message-id <same-id>` to keep that identity. An unknown outcome means acceptance could not be established, so inspect the existing message ID before retrying. Without `--server`, or with this daemon's own server ID, the send stays on the local agent message path, where `--wait` observes the submission. `--wait` is rejected before a remote submission because the peer-only link does not expose remote execution records. The native `send_agent_prompt` tool still opens an owner route to a remote host; a peer-only registration refuses that route, so agents send to a peer host with `paseo agent send --server`.

The CLI requires `PASEO_AGENT_ID` to identify a sender on its local daemon for an agent message. A missing or nonlocal identity is rejected; it never becomes human input. Use `--as-user` explicitly for a human message. A human send to another daemon selects that target with `--host`; `--server` selects a peer destination from the local origin daemon.

Peer registrations are excluded from ordinary host discovery and cannot open viewing routes. Administrator `paseo host` commands request the management directory explicitly, including peer registrations. Cached app routes to a peer registration fail before handshake, allowing the app to use an ordinary connection. Agent delivery keeps using the authenticated peer route and its restricted permissions.

A host-link grant authenticates possession by the connecting origin daemon and binds its registered server ID. It does not authenticate an individual agent process. Processes running as the same OS user can still access local agent context and daemon credentials under Paseo's existing local trust boundary; the peer envelope and local sender lookup prevent accidental misattribution, not cryptographic impersonation between those processes.
