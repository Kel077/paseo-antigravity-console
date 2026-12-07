import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { REAL_GEMINI } from "./paths";

const MAX_BYTES = 64 * 1024;

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@"\\<>:]+@[^\s@"\\<>:.]+(?:\.[^\s@"\\<>:.]+)+$/.test(email) ? email : null;
}

/** The caller transfers ownership of the buffer. Only the email leaves this function. */
export function extractCredentialEmail(bytes: Buffer, nested = false): string | null {
  try {
    if (bytes.length > MAX_BYTES) return null;
    const data = JSON.parse(bytes.toString("utf8"));
    const email = normalizeEmail(data?.id_token_email);
    if (email || nested || typeof data?.token !== "string") return email;
    return extractCredentialEmail(Buffer.from(data.token, "base64"), true);
  } catch {
    return null;
  } finally {
    bytes.fill(0);
  }
}

async function fileEmail(): Promise<string | null> {
  const file = path.join(REAL_GEMINI, "jetski-standalone-oauth-token");
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BYTES) return null;
    const bytes = Buffer.alloc(stat.size);
    try {
      const { bytesRead } = await handle.read(bytes);
      return bytesRead === stat.size ? extractCredentialEmail(bytes) : null;
    } finally {
      bytes.fill(0);
    }
  } finally {
    await handle.close();
  }
}

function keyringEmail(): Promise<string | null> {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(mac ? "/usr/bin/security" : "/usr/bin/secret-tool",
      mac ? ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"]
        : ["lookup", "service", "gemini", "username", "antigravity"],
      { encoding: "buffer", timeout: 1200, killSignal: "SIGKILL", maxBuffer: MAX_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        stderr.fill(0);
        if (error) { stdout.fill(0); resolve(null); }
        else resolve(extractCredentialEmail(stdout));
      }).stdin?.end();
  });
}

/** The file backend is authoritative for force-file/SSH sessions. Never enumerate a credential vault. */
async function readActiveEmail(): Promise<string | null> {
  if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1") return fileEmail();
  if (process.env.SSH_CONNECTION || process.env.WSL_DISTRO_NAME) return (await fileEmail()) ?? keyringEmail();
  return (await keyringEmail()) ?? fileEmail();
}

export class ActiveEmailReader {
  private sample?: { at: number; result: Promise<string | null> };

  constructor(private readonly read = readActiveEmail) {}

  async observe(at = Date.now()) {
    if (!this.sample || at - this.sample.at >= 3000) {
      this.sample = { at, result: this.read().then(normalizeEmail).catch(() => null) };
    }
    const sample = this.sample;
    return { email: await sample.result, sinceMs: sample.at };
  }
}
