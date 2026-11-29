import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { HostLinkCredentials } from "./host-link-credentials.js";

test("issued host-link credentials persist as owner-only hashes and reload without disclosing tokens", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-host-link-"));
  try {
    const credentials = new HostLinkCredentials(home, async () => {});
    const issued = await credentials.issue("origin-server-a");
    const grantFile = join(home, "host-link-grants.json");
    const contents = await readFile(grantFile, "utf8");
    const saved = JSON.parse(contents) as {
      id: string;
      expectedOriginServerId: string;
      tokenHash: string;
    }[];

    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(contents).not.toContain(issued.token);
    expect(saved).toEqual([
      {
        id: issued.id,
        expectedOriginServerId: "origin-server-a",
        tokenHash: createHash("sha256").update(issued.token).digest("hex"),
      },
    ]);
    expect((await stat(grantFile)).mode & 0o777).toBe(0o600);
    expect(await credentials.list()).toEqual([
      { id: issued.id, expectedOriginServerId: "origin-server-a" },
    ]);

    const reloaded = new HostLinkCredentials(home, async () => {});
    expect(await reloaded.authenticate(issued.token)).toEqual({
      id: issued.id,
      expectedOriginServerId: "origin-server-a",
    });
    expect(await reloaded.authenticate("invalid-test-token")).toBeNull();
    expect(reloaded.isActive(issued.id, issued.token)).toBe(true);
    expect(reloaded.isActive(issued.id, "invalid-test-token")).toBe(false);
    expect(reloaded.hasGrant(issued.id)).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("revocation persists before the callback and makes the old token unusable", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-host-link-"));
  try {
    let revokedId: string | null = null;
    const revoked = vi.fn(async (id: string) => {
      revokedId = id;
      const onDisk = new HostLinkCredentials(home, async () => {});
      expect(await onDisk.list()).not.toContainEqual({
        id,
        expectedOriginServerId: "origin-server-a",
      });
    });
    const credentials = new HostLinkCredentials(home, revoked);
    const issued = await credentials.issue("origin-server-a");
    const retained = await credentials.issue("origin-server-b");

    expect(await credentials.revoke(issued.id)).toBe(true);
    expect(revoked).toHaveBeenCalledExactlyOnceWith(issued.id);
    expect(revokedId).toBe(issued.id);
    expect(credentials.hasGrant(issued.id)).toBe(false);
    expect(credentials.isActive(issued.id, issued.token)).toBe(false);
    expect(await credentials.authenticate(issued.token)).toBeNull();

    const reloaded = new HostLinkCredentials(home, async () => {});
    expect(await reloaded.authenticate(issued.token)).toBeNull();
    expect(reloaded.hasGrant(issued.id)).toBe(false);
    expect(await reloaded.authenticate(retained.token)).toEqual({
      id: retained.id,
      expectedOriginServerId: "origin-server-b",
    });
    expect(await credentials.revoke(issued.id)).toBe(false);
    expect(revoked).toHaveBeenCalledTimes(1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
