import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

const GrantSchema = z.object({
  id: z.string(),
  expectedOriginServerId: z.string().min(1),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
});
type Grant = z.infer<typeof GrantSchema>;

export class HostLinkCredentials {
  private readonly path: string;
  private readonly ready: Promise<void>;
  private grants: Grant[] = [];
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(
    home: string,
    private readonly revoked: (grantId: string) => Promise<void>,
  ) {
    this.path = join(home, "host-link-grants.json");
    this.ready = this.load();
  }

  private async load(): Promise<void> {
    try {
      this.grants = z.array(GrantSchema).parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private mutate<T>(action: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(async () => {
      await this.ready;
      return action();
    });
    this.writeQueue = result.catch(() => {});
    return result;
  }

  private async persist(grants: Grant[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(grants), { mode: 0o600 });
      await rename(temp, this.path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  issue(expectedOriginServerId: string): Promise<{ id: string; token: string }> {
    return this.mutate(async () => {
      if (!expectedOriginServerId.trim()) throw new Error("Origin server ID is required");
      const token = randomBytes(32).toString("base64url");
      const grant = {
        id: randomUUID(),
        expectedOriginServerId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
      };
      const grants = [...this.grants, grant];
      await this.persist(grants);
      this.grants = grants;
      return { id: grant.id, token };
    });
  }

  revoke(id: string): Promise<boolean> {
    return this.mutate(async () => {
      const grants = this.grants.filter((grant) => grant.id !== id);
      if (grants.length === this.grants.length) return false;
      await this.persist(grants);
      this.grants = grants;
      await this.revoked(id);
      return true;
    });
  }

  async authenticate(
    token: string,
  ): Promise<{ id: string; expectedOriginServerId: string } | null> {
    await this.ready;
    const hash = createHash("sha256").update(token).digest();
    for (const grant of this.grants) {
      if (timingSafeEqual(hash, Buffer.from(grant.tokenHash, "hex"))) {
        return { id: grant.id, expectedOriginServerId: grant.expectedOriginServerId };
      }
    }
    return null;
  }

  isActive(id: string, token: string): boolean {
    const grant = this.grants.find((entry) => entry.id === id);
    if (!grant) return false;
    return timingSafeEqual(
      createHash("sha256").update(token).digest(),
      Buffer.from(grant.tokenHash, "hex"),
    );
  }

  hasGrant(id: string): boolean {
    return this.grants.some((entry) => entry.id === id);
  }

  async list(): Promise<{ id: string; expectedOriginServerId: string }[]> {
    await this.ready;
    return this.grants.map(({ id, expectedOriginServerId }) => ({ id, expectedOriginServerId }));
  }
}
