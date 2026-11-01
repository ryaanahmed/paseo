# Peer messages across connected hosts

Each agent submits a peer message to its own daemon. The origin daemon supplies the sender identity and reply address, then routes the message through a saved host registration. The destination accepts delivery only through a peer-only host-link grant bound to the origin server ID. The message enters the destination's durable receipt and queue path.

On the destination daemon, issue a grant for the origin server ID:

```sh
paseo host grant issue --origin-server-id <origin-server-id> --output /absolute/private/token-file
```

Issue the grant through a local daemon connection or TLS; an unencrypted external connection is rejected because the response contains the one-time token. The CLI creates the token file with mode `600` and prints only the grant ID, origin ID, and file path. Transfer that file privately to the origin host. On the origin daemon, add the destination with `paseo host add <connection> --credential-file /absolute/private/token-file`. The credential path is stored in the origin daemon's private host configuration; the token is read at connection time and sent only in the WebSocket hello. SSH, WSS, local sockets, and loopback connections are supported for host-link credentials. Relay host links are not yet supported. To allow replies, repeat the grant and registration in the other direction. Revoke a grant on its issuing daemon with `paseo host grant revoke <grant-id>`; this closes its active physical and virtual sessions.

`paseo agent send <recipient-id> <message> --server <destination-server-id>` acknowledges acceptance by default. Its message ID identifies the submission for an explicit retry or reconciliation; pass `--message-id <same-id>` to keep that identity. An unknown outcome means acceptance could not be established, so inspect the existing message ID before retrying. `--wait` can observe a local peer submission but is rejected before a remote submission because the peer-only link does not expose remote execution records. The native `send_agent_prompt` tool likewise rejects an explicit remote `notifyOnFinish: true` before submission; local finish notification remains available.
