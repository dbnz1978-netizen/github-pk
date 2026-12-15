import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const TOKEN_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;

export class PortableTokenStore {
  constructor(private readonly tokenDirectory: string) {}

  createId(): string { return randomUUID(); }

  private tokenPath(tokenId: string): string {
    if (!TOKEN_ID_PATTERN.test(tokenId)) throw new Error("Invalid token identifier.");
    return path.join(this.tokenDirectory, `${tokenId}.token`);
  }

  async save(tokenId: string, token: string): Promise<void> {
    if (!token.trim()) throw new Error("GitHub token cannot be empty.");
    await mkdir(this.tokenDirectory, { recursive: true });
    const target = this.tokenPath(tokenId);
    const temporary = `${target}.tmp-${randomUUID()}`;
    try {
      await writeFile(temporary, token.trim(), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async read(tokenId: string): Promise<string> {
    return (await readFile(this.tokenPath(tokenId), "utf8")).trim();
  }

  async delete(tokenId: string): Promise<void> {
    await unlink(this.tokenPath(tokenId)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}
