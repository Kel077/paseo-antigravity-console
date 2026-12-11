import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { SYSTEM_ACCOUNT_ID, type QuotaGroup } from "../shared/contracts";
import { REAL_CLI_DIR, dataDir, profileCliDir, profileHome } from "./paths";

/** Older agy builds select file-backed sign-in in an SSH session. */
export const FAKE_SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

/**
 * Profile accounts use their own data directory and explicitly select file-backed sign-in.
 * SSH_CONNECTION also supports older agy builds that select file storage in SSH sessions.
 * ANTIGRAVITY_HOME is ignored by agy, but Paseo's built-in usage source reads it to show the quota
 * of the account the agent runs on.
 */
export function sessionEnv(accountId: string, current: Readonly<Record<string, string>>): Record<string, string> {
  if (accountId === SYSTEM_ACCOUNT_ID) return {};
  return {
    HOME: profileHome(accountId),
    SSH_CONNECTION: current.SSH_CONNECTION || FAKE_SSH_CONNECTION,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    ANTIGRAVITY_HOME: profileCliDir(accountId),
  };
}

const NO_BROWSER_STUB = "#!/bin/sh\nexit 1\n";
const NO_BROWSER_STUB_BYTES = Buffer.byteLength(NO_BROWSER_STUB);
const NO_BROWSER_SHIMS = ["open", "xdg-open"] as const;
const noBrowserBinInflight = new Map<string, Promise<string | null>>();

async function isValidNoBrowserStub(filePath: string): Promise<boolean> {
  const stat = await fs.lstat(filePath).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  if ((stat.mode & 0o777) !== 0o700 || stat.size !== NO_BROWSER_STUB_BYTES) return false;
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return false;
  try {
    if ((await handle.readFile("utf8")) !== NO_BROWSER_STUB) return false;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
  return fs.access(filePath, fsConstants.X_OK).then(() => true, () => false);
}

async function ensureNoBrowserStub(binDir: string, name: string): Promise<void> {
  const target = path.join(binDir, name);
  if (await isValidNoBrowserStub(target)) return;
  const tempFile = path.join(binDir, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(tempFile, flags, 0o700);
  let closed = false;
  try {
    await handle.writeFile(NO_BROWSER_STUB, "utf8");
    await handle.chmod(0o700);
    await handle.close();
    closed = true;
    await fs.rename(tempFile, target);
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await fs.rm(tempFile, { force: true }).catch(() => undefined);
    throw error;
  }
  await fs.access(target, fsConstants.X_OK);
}

async function prepareNoBrowserBin(
  root: string | null,
  binDir: string,
  options?: { strictOwnerAndMode?: boolean },
): Promise<string | null> {
  if (binDir.includes(path.delimiter)) return null;
  try {
    if (root !== null) {
      const rootStat = await fs.lstat(root).catch(() => null);
      if (rootStat && !rootStat.isDirectory()) return null;
    }
    await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
    const dirStat = await fs.lstat(binDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    if (options?.strictOwnerAndMode) {
      if ((dirStat.mode & 0o777) !== 0o700) return null;
      const uid = process.getuid?.();
      if (uid !== undefined && dirStat.uid !== uid) return null;
    }
    for (const name of NO_BROWSER_SHIMS) {
      await ensureNoBrowserStub(binDir, name);
    }
    return binDir;
  } catch {
    return null;
  }
}

/**
 * Ensures a private, symlink-checked directory containing `open` and `xdg-open` stubs that exit 1,
 * so background `agy` subprocesses cannot launch the host browser on macOS/Linux.
 */
export async function ensureNoBrowserBin(baseDir?: string): Promise<string | null> {
  if (process.platform === "win32") return null;
  const explicit = baseDir !== undefined;
  const root = baseDir ?? dataDir();
  const binDir = path.join(root, "no-browser-bin");
  const key = `${explicit ? "explicit" : "default"}:${path.resolve(binDir)}`;
  const inflight = noBrowserBinInflight.get(key);
  if (inflight) return inflight;
  const task = (async () => {
    const primary = await prepareNoBrowserBin(root, binDir);
    if (primary || explicit) return primary;
    const fallbackDir = path.join(
      os.tmpdir(),
      `paseo-antigravity-no-browser-${process.getuid?.() ?? "user"}`,
    );
    return prepareNoBrowserBin(null, fallbackDir, { strictOwnerAndMode: true });
  })().finally(() => {
    if (noBrowserBinInflight.get(key) === task) noBrowserBinInflight.delete(key);
  });
  noBrowserBinInflight.set(key, task);
  return task;
}

/** Full environment for the plugin's own agy calls (probes and sign-in). */
export function commandEnv(
  accountId: string,
  options?: { noBrowserBin?: string | null },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) base[key] = value;
  Object.assign(env, sessionEnv(accountId, base));
  if (options?.noBrowserBin) {
    env.PATH = env.PATH ? `${options.noBrowserBin}${path.delimiter}${env.PATH}` : options.noBrowserBin;
  }
  // Never let a probe or sign-in open a browser on the daemon host or update the CLI.
  env.BROWSER = "/usr/bin/false";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  return env;
}

/** Full environment for background agy calls, prepending no-browser PATH shims on POSIX. */
export async function probeCommandEnv(accountId: string, baseDir?: string): Promise<NodeJS.ProcessEnv> {
  const noBrowserBin = await ensureNoBrowserBin(baseDir);
  return commandEnv(accountId, { noBrowserBin });
}

/**
 * Like `probeCommandEnv`, but fails closed (returns `null`) on POSIX when no-browser PATH shims
 * cannot be prepared, so background probes never spawn `agy` with an unprotected PATH.
 */
export async function requireProbeCommandEnv(
  accountId: string,
  baseDir?: string,
): Promise<NodeJS.ProcessEnv | null> {
  if (process.platform === "win32") return commandEnv(accountId);
  const noBrowserBin = await ensureNoBrowserBin(baseDir);
  if (!noBrowserBin) return null;
  return commandEnv(accountId, { noBrowserBin });
}

export function accountHome(accountId: string): string {
  return accountId === SYSTEM_ACCOUNT_ID ? os.homedir() : profileHome(accountId);
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when `stopWhen` matched and the process was stopped early. */
  stopped: boolean;
}

/** Runs agy with stdin closed, a byte cap, and a hard timeout. */
export function runAgy(
  agyPath: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; stopWhen?: RegExp },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(agyPath, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;
    const cap = 4 * 1024 * 1024;
    const terminate = () => {
      child.kill("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
        killTimer.unref();
      }
    };
    const check = () => {
      if (stopped || !options.stopWhen) return;
      if (options.stopWhen.test(stdout) || options.stopWhen.test(stderr)) {
        stopped = true;
        terminate();
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString("utf8");
      check();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString("utf8");
      check();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut, stopped });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ code, stdout, stderr, timedOut, stopped });
    });
  });
}

export async function agyVersion(agyPath: string): Promise<string | null> {
  const result = await runAgy(agyPath, ["--version"], {
    env: await probeCommandEnv(SYSTEM_ACCOUNT_ID),
    cwd: os.tmpdir(),
    timeoutMs: 8000,
  });
  return /\b\d+\.\d+\.\d+\S*/.exec(result.stdout)?.[0] ?? null;
}

const usageResponse = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.string(),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

export type ProbeResult =
  | { kind: "signed-in"; quota: QuotaGroup[]; email?: string | null }
  | { kind: "signed-out"; detail: string }
  | { kind: "error"; detail: string };

const SIGN_IN_TEXT =
  /(authentication required|authentication failed|not signed in|please sign in|sign.?in required|login required|credentials.*(?:expired|invalid|missing)|oauth.*(?:expired|invalid|required))/i;
/** agy prints this and then waits up to 60 s for a code; there is no point waiting. */
export const NEEDS_SIGN_IN = /Authentication required|Waiting for authentication|paste the authorization code/i;

/** Strips URLs, auth headers, OAuth parameters, and long token-like strings so secrets never enter statusDetail. */
export function redactDetail(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/(Bearer\s+)\S+/gi, "$1<redacted>")
    .replace(/\b((?:access|refresh|id)_token|client_secret|api_key|code)\s*[:=]\s*[^\s&,"']+/gi, "$1=<redacted>")
    .replace(/\b[\w./~-]{40,}\b/g, "<redacted>")
    .trim();
}

function firstMeaningfulLine(text: string): string {
  const line = text
    .split("\n")
    .map((value) => value.trim())
    .find((value) => value.length > 0 && !value.startsWith("https://"));
  return redactDetail(line ?? "").slice(0, 300);
}

function probeLogFileName(accountId: string): string {
  return `${accountId.replace(/[^a-zA-Z0-9_-]/g, "_") || "account"}.log`;
}

/**
 * Prepares a private, symlink-checked rotating probe log file inside plugin data so background
 * probes neither accumulate thousands of files nor follow/truncate symlinks outside plugin data.
 */
export async function probeLogFile(accountId: string, baseDir?: string): Promise<string | null> {
  const root = baseDir ?? dataDir();
  const logDir = path.join(root, "probe-logs");
  try {
    const rootStat = await fs.lstat(root).catch(() => null);
    if (rootStat && !rootStat.isDirectory()) return null;
    await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
    const dirStat = await fs.lstat(logDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

    const file = path.join(logDir, probeLogFileName(accountId));
    // Open with O_NOFOLLOW so a symlink planted at the log path is rejected rather than truncated.
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await fs.open(file, flags, 0o600);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return null;
      if (stat.size > 256 * 1024) {
        await handle.truncate(0);
      }
    } finally {
      await handle.close();
    }
    return file;
  } catch {
    return null;
  }
}

function parseProbeResult(
  result: { stdout: string; stderr: string; code: number | null; timedOut: boolean; stopped: boolean },
  timeoutMs: number,
): ProbeResult {
  if (result.stopped) return { kind: "signed-out", detail: "Not signed in" };
  const stdout = result.stdout.trim();
  const jsonStart = stdout.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = usageResponse.parse(JSON.parse(stdout.slice(jsonStart)));
      if (parsed.status === "SUCCESS" && parsed.command?.name === "usage") {
        return {
          kind: "signed-in",
          quota: parsed.command.data.groups.map((group) => ({
            name: group.name,
            buckets: group.buckets.map((bucket) => ({
              id: bucket.id,
              name: bucket.name,
              window: bucket.window,
              remainingFraction: bucket.remaining_fraction ?? null,
              // Unused buckets report the Unix epoch instead of a reset time.
              resetTime: bucket.reset_time && !bucket.reset_time.startsWith("1970-01-01") ? bucket.reset_time : null,
              disabled: bucket.disabled === true,
            })),
          })),
        };
      }
      const detail = parsed.error || parsed.response || `agy reported ${parsed.status}`;
      if (SIGN_IN_TEXT.test(detail)) return { kind: "signed-out", detail: firstMeaningfulLine(detail) };
      return { kind: "error", detail: firstMeaningfulLine(detail) };
    } catch {
      // Fall through to the text checks below.
    }
  }
  const combined = `${result.stdout}\n${result.stderr}`;
  if (SIGN_IN_TEXT.test(combined)) {
    return { kind: "signed-out", detail: "Not signed in" };
  }
  if (result.timedOut) {
    const secs = Math.max(1, Math.round(timeoutMs / 1000));
    return { kind: "error", detail: `agy did not answer within ${secs} seconds` };
  }
  return {
    kind: "error",
    detail: firstMeaningfulLine(combined) || `agy exited with code ${String(result.code)}`,
  };
}

/** Reads an account's quota with `agy -p /usage`, which also tells whether it is signed in. */
export async function probeAccount(agyPath: string, accountId: string, timeoutMs = 25_000): Promise<ProbeResult> {
  const env = await requireProbeCommandEnv(accountId);
  if (!env) return { kind: "error", detail: "Could not prepare non-interactive probe environment" };
  const logFile = await probeLogFile(accountId);
  const before = logFile ? await fs.stat(logFile).catch(() => null) : null;
  const args = ["-p", "/usage", "--output-format", "json", ...(logFile ? ["--log-file", logFile] : [])];
  const result = await runAgy(agyPath, args, {
    env,
    cwd: accountId === SYSTEM_ACCOUNT_ID ? os.tmpdir() : profileHome(accountId),
    timeoutMs,
    stopWhen: NEEDS_SIGN_IN,
  });
  const parsed = parseProbeResult(result, timeoutMs);
  if (parsed.kind === "signed-in" && logFile) {
    // Match the quota to this invocation, even if the system switches accounts while agy runs.
    const handle = await fs.open(logFile, "r").catch(() => null);
    if (handle) {
      try {
        const stat = await handle.stat();
        const offset = before?.ino === stat.ino && stat.size >= before.size ? before.size : 0;
        const length = Math.min(LOG_CHUNK_BYTES, stat.size - offset);
        if (length > 0) {
          const bytes = Buffer.alloc(length);
          const { bytesRead } = await handle.read(bytes, 0, length, stat.size - length);
          parsed.email = lastLogEmail(bytes.toString("utf8", 0, bytesRead));
        }
      } catch { /* Fall back to the active identity reader. */ }
      finally { await handle.close(); }
    }
  }
  return parsed;
}

export interface AccountIdentityProbe {
  status: "signed-in" | "signed-out" | "error";
  email: string | null;
}

async function createExclusiveProbeLogFile(baseDir?: string): Promise<string | null> {
  const root = baseDir ?? dataDir();
  const logDir = path.join(root, "probe-logs");
  try {
    const rootStat = await fs.lstat(root).catch(() => null);
    if (rootStat && !rootStat.isDirectory()) return null;
    await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
    const dirStat = await fs.lstat(logDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

    const file = path.join(logDir, `verify-${randomUUID()}.log`);
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await fs.open(file, flags, 0o600);
    await handle.close();
    // Best-effort cleanup of orphaned verify-*.log files left behind by crashed processes (> 1h old).
    const staleCutoff = Date.now() - 60 * 60_000;
    void fs
      .readdir(logDir)
      .then((entries) =>
        Promise.all(
          entries
            .filter((name) => name.startsWith("verify-") && name.endsWith(".log") && path.join(logDir, name) !== file)
            .map(async (name) => {
              const candidate = path.join(logDir, name);
              const stat = await fs.lstat(candidate).catch(() => null);
              if (stat && !stat.isSymbolicLink() && stat.isFile() && stat.mtimeMs < staleCutoff) {
                await fs.rm(candidate, { force: true }).catch(() => undefined);
              }
            }),
        ),
      )
      .catch(() => undefined);
    return file;
  } catch {
    return null;
  }
}

async function readEmailFromSingleLog(filePath: string): Promise<string | null> {
  const stat = await fs.lstat(filePath).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) return null;
  const text = await readLogSample(filePath, stat.size).catch(() => "");
  return lastLogEmail(text);
}

/**
 * Runs an isolated, per-invocation `agy -p /usage` check with its own exclusive temporary log file
 * and extracts the email strictly from that single invocation (never from historical logs or caches).
 */
export async function probeAccountIdentity(
  agyPath: string,
  accountId: string,
  timeoutMs = 12_000,
  baseDir?: string,
): Promise<AccountIdentityProbe> {
  const env = await requireProbeCommandEnv(accountId, baseDir);
  if (!env) return { status: "error", email: null };
  const logFile = await createExclusiveProbeLogFile(baseDir);
  if (!logFile) return { status: "error", email: null };
  try {
    const result = await runAgy(
      agyPath,
      ["-p", "/usage", "--output-format", "json", "--log-file", logFile],
      {
        env,
        cwd: accountId === SYSTEM_ACCOUNT_ID ? os.tmpdir() : profileHome(accountId),
        timeoutMs,
        stopWhen: NEEDS_SIGN_IN,
      },
    );
    const parsed = parseProbeResult(result, timeoutMs);
    if (parsed.kind !== "signed-in") {
      return { status: parsed.kind, email: null };
    }
    const email = await readEmailFromSingleLog(logFile);
    return { status: "signed-in", email };
  } finally {
    await fs.rm(logFile, { force: true }).catch(() => undefined);
  }
}

export interface AccountPlan {
  /** agy's tier id, for example "g1-pro-tier". */
  id: string;
  /** The plan's name, for example "Google AI Pro". */
  name: string;
}

const PLAN_TIMEOUT_MS = 15_000;
/** The consumer Google sign-in, the one agy uses for Google AI plans. */
const PERSONAL_SIGN_IN = "oauth-personal";

const acpInitialize = z.object({
  agentCapabilities: z.object({
    _meta: z.object({ antigravity: z.object({ tier: z.literal(true) }) }),
  }),
  authMethods: z.array(z.object({ id: z.string() })),
});

const acpAuthenticate = z.object({
  _meta: z.object({
    antigravity: z.object({ tier: z.object({ id: z.string(), name: z.string().trim().min(1) }) }),
  }),
});

/**
 * The Google AI plan of a signed-in account, for example "Google AI Ultra". `/usage` does not
 * report it. agy's ACP server advertises `_meta.antigravity.tier` and answers `authenticate` with
 * the account's tier, reusing the stored sign-in. For a signed-out account `authenticate` would
 * start a sign-in instead, so call this only after the quota probe found the account signed in.
 * Returns null when agy does not report a plan.
 */
export async function readPlan(agyPath: string, accountId: string): Promise<AccountPlan | null> {
  const env = await requireProbeCommandEnv(accountId);
  if (!env) return null;
  const logFile = await probeLogFile(accountId);
  const args = ["acp", "--disable-telemetry", ...(logFile ? ["--log-file", logFile] : [])];
  return new Promise((resolve) => {
    const child = spawn(agyPath, args, {
      cwd: accountId === SYSTEM_ACCOUNT_ID ? os.tmpdir() : profileHome(accountId),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
    });
    let settled = false;
    let exited = false;
    let stdout = "";
    let stderr = "";
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => finish(null), PLAN_TIMEOUT_MS);
    function finish(plan: AccountPlan | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      if (!exited) {
        child.kill("SIGTERM");
        if (!killTimer) {
          killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
          killTimer.unref();
        }
      }
      resolve(plan);
    }
    function send(id: number, method: string, params: unknown) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    }
    function answer(message: { id?: unknown; result?: unknown }) {
      if (message.id === 1) {
        const init = acpInitialize.safeParse(message.result);
        if (!init.success || !init.data.authMethods.some((method) => method.id === PERSONAL_SIGN_IN)) {
          finish(null);
          return;
        }
        send(2, "authenticate", { methodId: PERSONAL_SIGN_IN });
      } else if (message.id === 2) {
        const auth = acpAuthenticate.safeParse(message.result);
        finish(auth.success ? auth.data._meta.antigravity.tier : null);
      }
    }
    child.on("error", () => {
      exited = true;
      clearTimeout(killTimer);
      finish(null);
    });
    child.on("close", () => {
      exited = true;
      clearTimeout(killTimer);
      finish(null);
    });
    child.stdin.on("error", () => finish(null));
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
      if (NEEDS_SIGN_IN.test(stderr)) finish(null);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      let newline = stdout.indexOf("\n");
      while (newline >= 0 && !settled) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        newline = stdout.indexOf("\n");
        if (!line.startsWith("{")) continue;
        try {
          answer(JSON.parse(line) as { id?: unknown; result?: unknown });
        } catch {
          // Not a JSON-RPC message.
        }
      }
      if (stdout.length > 1024 * 1024) finish(null);
    });
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
  });
}

const EMAIL_LINE = /authenticated successfully as (\S+@\S+)/g;
const LOG_CHUNK_BYTES = 64 * 1024;
const emailCache = new Map<
  string,
  { newestFile: string; newestMtime: number; newestSize: number; observation: { email: string; sinceMs: number } | null }
>();

function lastLogin(value: string): RegExpMatchArray | undefined {
  let last: RegExpMatchArray | undefined;
  for (const match of value.matchAll(EMAIL_LINE)) last = match;
  return last;
}

function lastLogEmail(value: string): string | null {
  return lastLogin(value)?.[1]?.replace(/[.,;)]+$/, "") ?? null;
}

/** The login line can be much older than the most recent write to a long-lived agy log. */
export function loginObservation(value: string, mtime: number): { email: string; sinceMs: number } | null {
  const match = lastLogin(value);
  const email = match?.[1]?.replace(/[.,;)]+$/, "");
  if (!match || !email) return null;
  const index = match.index ?? 0;
  const prefix = value.slice(value.lastIndexOf("\n", index) + 1, index);
  const stamp = /^[IWEF](\d\d)(\d\d)\s+(\d\d):(\d\d):(\d\d)(?:\.(\d+))?/.exec(prefix);
  if (!stamp) return { email, sinceMs: mtime };
  const date = new Date(new Date(mtime).getFullYear(), Number(stamp[1]) - 1, Number(stamp[2]),
    Number(stamp[3]), Number(stamp[4]), Number(stamp[5]), Number((stamp[6] ?? "").padEnd(3, "0").slice(0, 3)));
  if (date.getTime() > mtime + 86_400_000) date.setFullYear(date.getFullYear() - 1);
  return { email, sinceMs: Math.min(date.getTime(), mtime) };
}

/** Reads small logs in full, or the head and tail of large logs so memory stays bounded. */
async function readLogSample(filePath: string, size: number): Promise<string> {
  if (size <= LOG_CHUNK_BYTES * 2) return fs.readFile(filePath, "utf8");
  const handle = await fs.open(filePath, "r");
  try {
    const head = Buffer.alloc(LOG_CHUNK_BYTES);
    const tail = Buffer.alloc(LOG_CHUNK_BYTES);
    const [headRead, tailRead] = await Promise.all([
      handle.read(head, 0, LOG_CHUNK_BYTES, 0),
      handle.read(tail, 0, LOG_CHUNK_BYTES, Math.max(0, size - LOG_CHUNK_BYTES)),
    ]);
    return `${head.toString("utf8", 0, headRead.bytesRead)}\n${tail.toString("utf8", 0, tailRead.bytesRead)}`;
  } finally {
    await handle.close();
  }
}

const LOG_TIMESTAMP = /(\d{8})_(\d{6})/;
const MAX_EMAIL_STAT_CANDIDATES = 25;

/** Picks the newest candidate log filenames without calling fs.stat on thousands of historical files. */
export function selectRecentLogNames(names: readonly string[], limit = MAX_EMAIL_STAT_CANDIDATES): string[] {
  const logNames = names.filter((name) => name.endsWith(".log"));
  const pinned: string[] = [];
  const stamped: Array<{ name: string; stamp: string }> = [];
  const other: string[] = [];
  for (const name of logNames) {
    if (name === "paseo-probe.log") {
      pinned.push(name);
      continue;
    }
    const match = LOG_TIMESTAMP.exec(name);
    if (match) stamped.push({ name, stamp: `${match[1]}_${match[2]}` });
    else other.push(name);
  }
  stamped.sort((a, b) => (b.stamp !== a.stamp ? b.stamp.localeCompare(a.stamp) : b.name.localeCompare(a.name)));
  other.sort((a, b) => b.localeCompare(a));
  const picked: string[] = [...pinned];
  for (const entry of stamped) {
    if (picked.length >= limit) break;
    picked.push(entry.name);
  }
  for (const name of other.slice(0, 8)) {
    if (picked.length >= limit + 8) break;
    picked.push(name);
  }
  return picked;
}

/** The Google account agy last reported for this account, from its own logs and private probe log. */
export async function readAccountEmail(accountId: string): Promise<string | null> {
  return (await readAccountEmailObservation(accountId))?.email ?? null;
}

export async function readAccountEmailObservation(accountId: string) {
  const logDir = path.join(
    accountId === SYSTEM_ACCOUNT_ID ? REAL_CLI_DIR : profileCliDir(accountId),
    "log",
  );
  const privateProbe = path.join(dataDir(), "probe-logs", probeLogFileName(accountId));
  const names = await fs.readdir(logDir).catch(() => [] as string[]);
  const candidates = selectRecentLogNames(names, MAX_EMAIL_STAT_CANDIDATES);
  const fullCandidates = [
    privateProbe,
    ...candidates.map((name) => path.join(logDir, name)),
  ];
  const files = await Promise.all(
    fullCandidates.map(async (full) => {
      const stat = await fs.lstat(full).catch(() => null);
      return stat && !stat.isSymbolicLink() && stat.isFile() ? { full, mtime: stat.mtimeMs, size: stat.size } : null;
    }),
  );
  const recent = files
    .filter((file): file is { full: string; mtime: number; size: number } => file !== null)
    .sort((left, right) => right.mtime - left.mtime)
    .slice(0, MAX_EMAIL_STAT_CANDIDATES);
  const newest = recent[0];
  if (!newest) {
    emailCache.delete(logDir);
    return null;
  }
  const cached = emailCache.get(logDir);
  if (
    cached &&
    cached.newestFile === newest.full &&
    cached.newestMtime === newest.mtime &&
    cached.newestSize === newest.size
  ) {
    return cached.observation;
  }
  let observation: { email: string; sinceMs: number } | null = null;
  for (const file of recent) {
    if (observation && observation.sinceMs >= file.mtime) break;
    const text = await readLogSample(file.full, file.size).catch(() => "");
    const login = loginObservation(text, file.mtime);
    if (login && (!observation || login.sinceMs > observation.sinceMs)) observation = login;
  }
  emailCache.set(logDir, {
    newestFile: newest.full,
    newestMtime: newest.mtime,
    newestSize: newest.size,
    observation,
  });
  return observation;
}
