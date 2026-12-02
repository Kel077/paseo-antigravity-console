import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { OrchestratorChoice } from "../shared/contracts";
import {
  REAL_CLI_DIR,
  REAL_GEMINI,
  REAL_HOME,
  REAL_SETTINGS_FILE,
  RECOVERY_DIR,
  SHARED_CLI_DIRS,
  displayPath,
  profileCliDir,
  profileHome,
  profileRoot,
} from "./paths";

/**
 * A profile is a HOME directory that mirrors the real home with symlinks, so tools an agent runs
 * still find ~/.gitconfig, ~/.ssh, ~/Library and so on. Only `.gemini/antigravity-cli` is a real
 * directory of its own: agy keeps the profile's sign-in there. Its conversation folders link back to
 * the real ones, so every account sees the same conversations.
 */

/** File names that may hold a sign-in. Never mirrored from the real ~/.gemini root. */
export const CREDENTIAL_NAME = /(auth|token|cred|oauth|keyring|secret|account)/i;

const locks = new Map<string, Promise<unknown>>();
let settingsSeq = 0;

interface ProfileSyncState {
  realHomeMtimeMs: number;
  realGeminiMtimeMs: number;
  settingsMtimeMs: number;
  orchestratorKey: string;
}

const syncedProfiles = new Map<string, ProfileSyncState>();
const lastSettingsBody = new Map<string, string>();

function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const marker = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, marker);
  void marker.finally(() => {
    if (locks.get(key) === marker) locks.delete(key);
  });
  return next;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

async function readDirSafe(dir: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

/** Ensures `link` is a symlink to `target`. Leaves real files and directories alone. */
async function ensureLink(link: string, target: string): Promise<void> {
  try {
    const stat = await fs.lstat(link);
    if (!stat.isSymbolicLink()) return;
    if ((await fs.readlink(link)) === target) return;
    await fs.unlink(link);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  try {
    await fs.symlink(target, link);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
}

/** Ensures `dir` is a real directory (replacing a symlink left by an older layout). */
async function ensureRealDir(dir: string): Promise<void> {
  try {
    const stat = await fs.lstat(dir);
    if (stat.isDirectory()) return;
    if (stat.isSymbolicLink()) await fs.unlink(dir);
    else throw new Error(`${dir} exists and is not a directory`);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Removes symlinks in `dir` that point into `sourceDir` at entries that no longer exist. */
async function pruneLinks(dir: string, sourceDir: string, keep: ReadonlySet<string>): Promise<void> {
  for (const entry of await readDirSafe(dir)) {
    if (!entry.isSymbolicLink() || keep.has(entry.name)) continue;
    const link = path.join(dir, entry.name);
    const target = await fs.readlink(link).catch(() => "");
    if (path.dirname(target) === sourceDir) await fs.unlink(link).catch(() => undefined);
  }
}

async function mirror(
  sourceDir: string,
  destinationDir: string,
  skip: (name: string) => boolean,
): Promise<void> {
  const keep = new Set<string>();
  const tasks: Array<Promise<void>> = [];
  for (const entry of await readDirSafe(sourceDir)) {
    if (skip(entry.name)) continue;
    keep.add(entry.name);
    tasks.push(ensureLink(path.join(destinationDir, entry.name), path.join(sourceDir, entry.name)));
  }
  await Promise.all(tasks);
  await pruneLinks(destinationDir, sourceDir, keep);
}

async function syncProfile(accountId: string, orchestratorOverride?: OrchestratorChoice | null): Promise<string> {
  const home = profileHome(accountId);
  const cli = profileCliDir(accountId);
  const orchestratorKey = orchestratorOverride
    ? `${orchestratorOverride.planner === undefined ? "<inherit>" : (orchestratorOverride.planner ?? "")}\0${orchestratorOverride.executor === undefined ? "<inherit>" : (orchestratorOverride.executor ?? "")}`
    : "";
  const [homeStat, geminiStat, settingsStat, cliStat] = await Promise.all([
    fs.stat(REAL_HOME).catch(() => null),
    fs.stat(REAL_GEMINI).catch(() => null),
    fs.stat(REAL_SETTINGS_FILE).catch(() => null),
    fs.lstat(cli).catch(() => null),
  ]);
  const realHomeMtimeMs = homeStat?.mtimeMs ?? -1;
  const realGeminiMtimeMs = geminiStat?.mtimeMs ?? -1;
  const settingsMtimeMs = settingsStat?.mtimeMs ?? -1;
  const cached = syncedProfiles.get(accountId);
  const profileExists = Boolean(cliStat?.isDirectory());

  if (
    cached &&
    profileExists &&
    cached.realHomeMtimeMs === realHomeMtimeMs &&
    cached.realGeminiMtimeMs === realGeminiMtimeMs
  ) {
    if (cached.settingsMtimeMs === settingsMtimeMs && cached.orchestratorKey === orchestratorKey) {
      return home;
    }
    await syncSettings(cli, orchestratorOverride);
    syncedProfiles.set(accountId, { realHomeMtimeMs, realGeminiMtimeMs, settingsMtimeMs, orchestratorKey });
    return home;
  }

  await ensureRealDir(profileRoot(accountId));
  await ensureRealDir(home);
  await mirror(REAL_HOME, home, (name) => name === ".gemini");

  const gemini = path.join(home, ".gemini");
  await ensureRealDir(gemini);
  await mirror(
    REAL_GEMINI,
    gemini,
    (name) => name === "antigravity-cli" || CREDENTIAL_NAME.test(name),
  );

  await ensureRealDir(cli);
  await Promise.all(
    SHARED_CLI_DIRS.map(async (name) => {
      const target = path.join(REAL_CLI_DIR, name);
      await fs.mkdir(target, { recursive: true });
      await ensureLink(path.join(cli, name), target);
    }),
  );
  await syncSettings(cli, orchestratorOverride);
  syncedProfiles.set(accountId, { realHomeMtimeMs, realGeminiMtimeMs, settingsMtimeMs, orchestratorKey });
  return home;
}

function applyOrchestratorOverride(
  raw: string,
  override: OrchestratorChoice,
): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1).trim() : raw.trim();
  const base: Record<string, unknown> = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  const existing =
    base.orchestrator && typeof base.orchestrator === "object" && !Array.isArray(base.orchestrator)
      ? { ...(base.orchestrator as Record<string, unknown>) }
      : {};
  if (override.planner !== undefined) {
    if (override.planner) existing.planner = override.planner;
    else delete existing.planner;
  }
  if (override.executor !== undefined) {
    if (override.executor) existing.executor = override.executor;
    else delete existing.executor;
  }
  if (Object.keys(existing).length > 0) base.orchestrator = existing;
  else delete base.orchestrator;
  return `${JSON.stringify(base, null, 2)}\n`;
}

/**
 * Atomically writes agy's settings.json into the profile, merging an optional per-account
 * Orchestrator override. A copy (via temp + rename), not a link: agy replaces the file when it
 * saves, and atomic replacement avoids a running agy process ever reading a truncated file.
 */
async function syncSettings(cli: string, orchestratorOverride?: OrchestratorChoice | null): Promise<void> {
  const target = path.join(cli, "settings.json");
  let body: string | null = null;
  try {
    body = await fs.readFile(REAL_SETTINGS_FILE, "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    body = null;
  }
  if (orchestratorOverride) {
    try {
      body = applyOrchestratorOverride(body ?? "{}", orchestratorOverride);
    } catch {
      // Keep raw file if user's settings.json is malformed rather than breaking launch.
    }
  }
  if (body === null) {
    // No settings of its own: a stale copy must not keep an old choice alive.
    lastSettingsBody.delete(target);
    await fs.rm(target, { force: true });
    return;
  }
  if (lastSettingsBody.get(target) === body) {
    const stat = await fs.lstat(target).catch(() => null);
    if (stat?.isFile()) return;
  } else {
    const existing = await fs.readFile(target, "utf8").catch(() => null);
    if (existing === body) {
      lastSettingsBody.set(target, body);
      return;
    }
  }
  const temp = `${target}.paseo-${process.pid}-${Date.now()}-${++settingsSeq}.tmp`;
  try {
    await fs.writeFile(temp, body, { mode: 0o600 });
    await fs.rename(temp, target);
    lastSettingsBody.set(target, body);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Creates or refreshes an account's profile and returns its HOME. Safe to call concurrently. */
export function ensureProfile(accountId: string, orchestratorOverride?: OrchestratorChoice | null): Promise<string> {
  return withLock(accountId, () => syncProfile(accountId, orchestratorOverride));
}

/**
 * Looks at a path in an account's profile without following links, but only when it is reached
 * from the profile folder through real folders. A linked folder on the way leads elsewhere: with a
 * `.gemini` that links to the real one, deleting the profile's agy data would delete the system
 * account's. Null for such paths, for paths outside the profile and for missing ones.
 */
async function profileEntry(accountId: string, target: string): Promise<Stats | null> {
  const root = profileRoot(accountId);
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  let current = root;
  let stat = await fs.lstat(current).catch(() => null);
  for (const part of relative ? relative.split(path.sep) : []) {
    // lstat: a link to a folder is not a directory here.
    if (!stat?.isDirectory()) return null;
    current = path.join(current, part);
    stat = await fs.lstat(current).catch(() => null);
  }
  return stat;
}

const OAUTH_TOKEN_FILE = "antigravity-oauth-token";
const MAX_TOKEN_FILE_BYTES = 1024 * 1024;
const fingerprintCache = new Map<string, { ino: number; mtimeMs: number; size: number; digest: string }>();

/** SHA-256 fingerprint of an arbitrary regular token file (never returning raw contents). */
export async function tokenFileFingerprint(filePath: string): Promise<string | null> {
  const stat = await fs.lstat(filePath).catch(() => null);
  if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_TOKEN_FILE_BYTES) {
    fingerprintCache.delete(filePath);
    return null;
  }
  const cached = fingerprintCache.get(filePath);
  if (cached && cached.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.digest;
  }
  try {
    const raw = await fs.readFile(filePath);
    if (raw.length === 0) return null;
    const digest = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
    fingerprintCache.set(filePath, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, digest });
    if (fingerprintCache.size > 128) {
      const oldest = fingerprintCache.keys().next().value;
      if (oldest) fingerprintCache.delete(oldest);
    }
    return digest;
  } catch {
    return null;
  }
}

/** Fingerprint of the system account's file-backed token if present. */
export async function systemSignInFingerprint(): Promise<string | null> {
  return tokenFileFingerprint(path.join(REAL_CLI_DIR, OAUTH_TOKEN_FILE));
}

/** A fingerprint of agy's actual file-backed login, never exposing its contents or matching cache sidecars. */
export async function profileSignInFingerprint(accountId: string): Promise<string | null> {
  const tokenPath = path.join(profileCliDir(accountId), OAUTH_TOKEN_FILE);
  const token = await profileEntry(accountId, tokenPath);
  if (!token?.isFile() || token.size === 0 || token.size > MAX_TOKEN_FILE_BYTES) {
    fingerprintCache.delete(tokenPath);
    return null;
  }
  const cached = fingerprintCache.get(tokenPath);
  if (cached && cached.ino === token.ino && cached.mtimeMs === token.mtimeMs && cached.size === token.size) {
    return cached.digest;
  }
  try {
    const raw = await fs.readFile(tokenPath);
    if (raw.length === 0) return null;
    const digest = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
    fingerprintCache.set(tokenPath, { ino: token.ino, mtimeMs: token.mtimeMs, size: token.size, digest });
    return digest;
  } catch {
    return null;
  }
}

/** Entries of a real folder in the profile. Never reads through a link, into the real home or elsewhere. */
async function realEntries(accountId: string, dir: string): Promise<Dirent[]> {
  return (await profileEntry(accountId, dir))?.isDirectory() ? readDirSafe(dir) : [];
}

/** True when a file, or a folder with at least one file or link somewhere inside. */
async function holdsData(full: string, entry: Dirent): Promise<boolean> {
  if (!entry.isDirectory()) return entry.isFile() || entry.isSymbolicLink();
  for (const child of await readDirSafe(full)) {
    if (await holdsData(path.join(full, child.name), child)) return true;
  }
  return false;
}

export interface SavedFilesOptions {
  /** Include non-symlink real `brain`/`conversations`/`implicit` dirs under `antigravity-cli` (only for removal, never live recovery). */
  includeRealSharedCliDirs?: boolean;
  /** Recorded credential relative paths (from profile HOME) to exclude from recovery/export. */
  credentialFiles?: readonly string[];
}

/** Known non-credential cache sidecars that match CREDENTIAL_NAME by substring but never carry login secrets. */
const IGNORED_CREDENTIAL_FILENAMES = new Set(["acp-auth-state.json", "account-timeline.json"]);
const SHARED_CLI_DIR_SET = new Set<string>(SHARED_CLI_DIRS);

/** Known credential extensions inside agy's own CLI directory (never user docs like .md/.txt). */
const CLI_CREDENTIAL_EXTENSIONS = new Set(["", ".json", ".db", ".sqlite", ".bin", ".dat", ".key", ".token", ".enc", ".pb"]);

/** Exact known credential filenames that Google/Gemini CLIs may store directly under `.gemini/`. */
const KNOWN_GEMINI_CREDENTIAL_FILES = new Set([
  "oauth_creds.json",
  "google_accounts.json",
  "credentials.json",
  "application_default_credentials.json",
  "auth.json",
  "token.json",
  "tokens.json",
  "keyring.json",
  "oauth_tokens.json",
]);

/**
 * Returns true only for verifiable credential file paths inside a profile's `.gemini` tree:
 * - Never inside real shared conversation/artifact folders (`brain`, `conversations`, `implicit`)
 * - Inside `antigravity-cli`: known token file or credential-named non-document file
 * - Outside `antigravity-cli` (directly under `.gemini`): only exact known Google/Gemini credential filenames
 * Protects user files such as `.gemini/author-notes.md` and legacy index entries pointing into `brain/`.
 */
export function isSafeDeletableCredentialPath(home: string, cli: string, absPath: string): boolean {
  const resolved = path.resolve(absPath);
  const resolvedGemini = path.resolve(home, ".gemini");
  const resolvedCli = path.resolve(cli);
  if (!resolved.startsWith(resolvedGemini + path.sep)) return false;
  const base = path.basename(resolved);
  if (IGNORED_CREDENTIAL_FILENAMES.has(base)) return false;
  if (resolved.startsWith(resolvedCli + path.sep)) {
    const relCli = path.relative(resolvedCli, resolved);
    const top = relCli.split(path.sep)[0] ?? "";
    if (SHARED_CLI_DIR_SET.has(top) || top === "node_modules" || top === "plugin_data") return false;
    if (base === OAUTH_TOKEN_FILE) return true;
    const ext = path.extname(base).toLowerCase();
    return CREDENTIAL_NAME.test(base) && CLI_CREDENTIAL_EXTENSIONS.has(ext);
  }
  // Outside antigravity-cli, only match exact known credential files directly under `.gemini/`
  // (never nested ordinary user files like `.gemini/demo/fixtures/credentials.json`).
  return path.dirname(resolved) === resolvedGemini && KNOWN_GEMINI_CREDENTIAL_FILES.has(base.toLowerCase());
}

function normalizeRecordedCredentials(home: string, cli: string, credentialFiles?: readonly string[]): Set<string> {
  const out = new Set<string>();
  const resolvedHome = path.resolve(home);
  for (const raw of credentialFiles ?? []) {
    const abs = path.resolve(resolvedHome, raw);
    if (!abs.startsWith(resolvedHome + path.sep)) continue;
    if (!isSafeDeletableCredentialPath(resolvedHome, cli, abs)) continue;
    const rel = path.relative(resolvedHome, abs);
    if (rel && !rel.startsWith("..")) out.add(rel);
  }
  return out;
}

function hasRecordedCredentialInside(relDir: string, recorded: ReadonlySet<string>): boolean {
  const prefix = `${relDir}${path.sep}`;
  for (const cred of recorded) {
    if (cred === relDir || cred.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * What agents saved in a profile's HOME, relative to it: entries that are not links to the real
 * home, excluding recorded credential files. Preserves ordinary user files even if their names
 * happen to contain words like "auth" or "account". When `includeRealSharedCliDirs` is set (during
 * account removal), also preserves any non-symlink real `brain`/`conversations`/`implicit`
 * directories under `antigravity-cli` without touching live agy runtime files (`mcp/`, `plugin_data/`, etc.).
 */
export async function savedFiles(accountId: string, options?: SavedFilesOptions): Promise<string[]> {
  const home = profileHome(accountId);
  const gemini = path.join(home, ".gemini");
  const cli = profileCliDir(accountId);
  const recorded = normalizeRecordedCredentials(home, cli, options?.credentialFiles);
  const found: string[] = [];

  const collectSafe = async (dir: string, skip?: string) => {
    for (const entry of await realEntries(accountId, dir)) {
      if (entry.isSymbolicLink() || (skip && entry.name === skip)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(home, full);
      if (recorded.has(rel) || (!entry.isDirectory() && isSafeDeletableCredentialPath(home, cli, full))) continue;
      if (entry.isDirectory() && hasRecordedCredentialInside(rel, recorded)) {
        // Directory contains a recorded credential file: split by child so user files stay preserved while credentials never leak.
        await collectSafe(full);
        continue;
      }
      if (await holdsData(full, entry)) found.push(rel);
    }
  };

  await collectSafe(home, ".gemini");
  await collectSafe(gemini, "antigravity-cli");

  if (options?.includeRealSharedCliDirs) {
    const sharedSet = new Set<string>(SHARED_CLI_DIRS);
    for (const entry of await realEntries(accountId, cli)) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !sharedSet.has(entry.name)) continue;
      const full = path.join(cli, entry.name);
      if (await holdsData(full, entry)) found.push(path.relative(home, full));
    }
  }

  return found.sort((a, b) => a.localeCompare(b));
}

/** A folder name made from an account label. */
function folderName(label: string): string {
  const name = label
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 60)
    .trim();
  return name || "Account";
}

function candidate(name: string, attempt: number): string {
  return path.join(RECOVERY_DIR, attempt === 1 ? name : `${name} ${attempt}`);
}

/** The folder a removal or recovery would move saved files to, without creating it. */
export async function recoveryFolder(label: string): Promise<string> {
  const name = folderName(label);
  for (let attempt = 1; ; attempt++) {
    const folder = candidate(name, attempt);
    if (!(await fs.lstat(folder).catch(() => null))) return folder;
  }
}

/** Creates and returns a new, empty recovery folder for an account. */
async function claimRecoveryFolder(label: string): Promise<string> {
  await fs.mkdir(RECOVERY_DIR, { recursive: true, mode: 0o700 });
  const name = folderName(label);
  for (let attempt = 1; ; attempt++) {
    const folder = candidate(name, attempt);
    try {
      await fs.mkdir(folder, { mode: 0o700 });
      return folder;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
}

/** `destination`, or the first free "name 2.ext", "name 3.ext" beside it. */
async function freePath(destination: string): Promise<string> {
  const { dir, name, ext } = path.parse(destination);
  for (let attempt = 1; ; attempt++) {
    const candidate = attempt === 1 ? destination : path.join(dir, `${name} ${attempt}${ext}`);
    if (!(await fs.lstat(candidate).catch(() => null))) return candidate;
  }
}

type MoveOutcome = "moved" | "copied" | "skipped";

/**
 * Copies a file, symlink, or directory tree across volumes during account removal, removing only
 * each individual copied entry (checking that a regular file was not modified during copy) and
 * using `rmdir` on directories so any file written by a running agent after traversal stays intact
 * rather than being deleted recursively.
 */
async function moveAcrossVolumes(accountId: string, source: string, target: string): Promise<void> {
  const stat = await profileEntry(accountId, source);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    const linkTarget = await fs.readlink(source);
    await fs.symlink(linkTarget, target);
    if ((await profileEntry(accountId, source))?.isSymbolicLink()) {
      await fs.unlink(source).catch(() => undefined);
    }
    return;
  }
  if (stat.isFile()) {
    await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
    await fs.utimes(target, stat.atime, stat.mtime).catch(() => undefined);
    const after = await profileEntry(accountId, source);
    if (
      after?.isFile() &&
      after.ino === stat.ino &&
      after.size === stat.size &&
      after.mtimeMs === stat.mtimeMs
    ) {
      await fs.unlink(source).catch(() => undefined);
    }
    return;
  }
  if (stat.isDirectory()) {
    await fs.mkdir(target, { recursive: true });
    for (const entry of await readDirSafe(source)) {
      await moveAcrossVolumes(accountId, path.join(source, entry.name), path.join(target, entry.name));
    }
    await fs.utimes(target, stat.atime, stat.mtime).catch(() => undefined);
    // rmdir removes only an empty directory, so files written concurrently stay for the next pass.
    if ((await profileEntry(accountId, source))?.isDirectory()) {
      await fs.rmdir(source).catch(() => undefined);
    }
  }
}

/**
 * Moves a file or folder out of the profile without replacing anything. On EXDEV (different
 * volumes): when `preserveOnExdev` is set, copies the source and leaves the original in place so
 * concurrent writes by a running agent can never be deleted; otherwise moves entry-by-entry
 * without recursive deletion.
 */
async function move(
  accountId: string,
  source: string,
  destination: string,
  options: { preserveOnExdev?: boolean } = {},
): Promise<MoveOutcome> {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const target = await freePath(destination);
  try {
    await fs.rename(source, target);
    return "moved";
  } catch (error) {
    if (errorCode(error) !== "EXDEV") throw error;
    if (options.preserveOnExdev) {
      if (!(await profileEntry(accountId, source))) return "skipped";
      await fs.cp(source, target, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
        verbatimSymlinks: true,
        // Sockets and pipes cannot be copied and hold nothing worth keeping.
        filter: async (file) => {
          const stat = await fs.lstat(file).catch(() => null);
          return Boolean(stat && (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()));
        },
      });
      return "copied";
    }
    await moveAcrossVolumes(accountId, source, target);
    return "moved";
  }
}

/**
 * Deletes what is left of a profile once its saved files are out: links into the real home,
 * sockets and other special files, and empty folders. A link is removed, never followed, and a
 * regular file is never deleted, so a file written after the scan stays where it is. True when
 * nothing is left at `dir`.
 */
async function clearProfile(dir: string): Promise<boolean> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat) return true;
  if (stat.isFile()) return false;
  const gone = (error: unknown) => errorCode(error) === "ENOENT";
  if (!stat.isDirectory()) return fs.unlink(dir).then(() => true, gone);
  for (const entry of await readDirSafe(dir)) await clearProfile(path.join(dir, entry.name));
  return fs.rmdir(dir).then(() => true, gone);
}

export interface PreservedFiles {
  /** Absolute path of the folder the saved files were moved or copied to. */
  folder: string;
  /** The recovered entries, relative to the profile HOME (and to `folder`). */
  items: string[];
  /** Subset of `items` that were copied instead of moved (originals left in place). */
  copied: string[];
}

/**
 * Recovers saved files out of a profile HOME into RECOVERY_DIR without removing the account or its
 * sign-in. Uses atomic rename on the same volume; across volumes (EXDEV), copies files and leaves
 * the originals untouched so a running agent cannot lose concurrent writes. Returns null when there
 * were no saved files.
 */
export function recoverSavedFiles(
  accountId: string,
  label: string,
  credentialFiles?: readonly string[],
): Promise<PreservedFiles | null> {
  return withLock(accountId, async () => {
    const home = profileHome(accountId);
    // Live recovery never touches `antigravity-cli` runtime files.
    const items = await savedFiles(accountId, { includeRealSharedCliDirs: false, credentialFiles });
    if (!items.length) return null;
    let folder: string | null = null;
    const recovered: string[] = [];
    const copied: string[] = [];
    const savedSoFar = () => (folder ? ` Files recovered so far are in ${displayPath(folder)}.` : "");
    for (const item of items) {
      const source = path.join(home, item);
      if (!(await profileEntry(accountId, source))) continue;
      folder ??= await claimRecoveryFolder(label);
      try {
        const outcome = await move(accountId, source, path.join(folder, item), { preserveOnExdev: true });
        if (outcome === "skipped") continue;
        if (outcome === "copied") copied.push(item);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Couldn't recover ${item} from the account's home folder: ${reason}.${savedSoFar()}`);
      }
      recovered.push(item);
    }
    if (folder && recovered.length === 0) {
      await fs.rmdir(folder).catch(() => undefined);
      return null;
    }
    return folder ? { folder, items: recovered, copied } : null;
  });
}

/**
 * Deletes a profile. Files agents saved in its HOME (and any non-symlink real shared session
 * directories inside `antigravity-cli`) are first moved to a new folder under RECOVERY_DIR, then
 * confirmed credential files and agy's internal data for the account are deleted. A failed move
 * stops the removal. Only agy's data is deleted recursively, and only when every folder from the
 * profile folder down to it is a real folder. Links anywhere in the profile are removed without
 * touching what they point at.
 */
export function removeProfile(
  accountId: string,
  label: string,
  credentialFiles?: readonly string[],
): Promise<PreservedFiles | null> {
  return withLock(accountId, async () => {
    const home = profileHome(accountId);
    const gemini = path.join(home, ".gemini");
    const cli = profileCliDir(accountId);
    const recorded = normalizeRecordedCredentials(home, cli, credentialFiles);
    syncedProfiles.delete(accountId);
    lastSettingsBody.delete(path.join(cli, "settings.json"));
    let folder: string | null = null;
    const moved: string[] = [];
    const movedSoFar = () => (folder ? ` Files moved so far are in ${displayPath(folder)}.` : "");
    // Pass 1..3: preserve user/session files first; only delete cli & recorded tokens once quiet.
    for (let pass = 1; pass <= 3; pass++) {
      for (const item of await savedFiles(accountId, { includeRealSharedCliDirs: true, credentialFiles })) {
        const source = path.join(home, item);
        // Listed behind real folders a moment ago; skip it if a folder above it became a link since.
        if (!(await profileEntry(accountId, source))) continue;
        folder ??= await claimRecoveryFolder(label);
        try {
          await move(accountId, source, path.join(folder, item));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`Couldn't move ${item} out of the account's home folder: ${reason}.${movedSoFar()}`);
        }
        if (!moved.includes(item)) moved.push(item);
      }
      // Verify no more saved files appeared before removing cli and sign-in credentials.
      const remaining = await savedFiles(accountId, { includeRealSharedCliDirs: true, credentialFiles });
      if (remaining.length > 0) continue;

      // Remove confirmed recorded credentials AND exact known credential files directly under `.gemini`
      // (never fuzzy-deleting ordinary user files like author-notes.md).
      for (const rel of recorded) {
        const full = path.resolve(home, rel);
        if (!full.startsWith(gemini + path.sep)) continue;
        if ((await profileEntry(accountId, full))?.isFile()) {
          await fs.unlink(full).catch(() => undefined);
          fingerprintCache.delete(full);
        }
      }
      for (const entry of await realEntries(accountId, gemini)) {
        if (entry.isSymbolicLink() || entry.isDirectory()) continue;
        const full = path.join(gemini, entry.name);
        if (isSafeDeletableCredentialPath(home, cli, full)) {
          await fs.unlink(full).catch(() => undefined);
          fingerprintCache.delete(full);
        }
      }

      // Behind a linked folder this would be another account's agy data, such as the system one's.
      if ((await profileEntry(accountId, cli))?.isDirectory()) {
        // Double-check no real shared directory appeared right before rm.
        const cliSaved = (await savedFiles(accountId, { includeRealSharedCliDirs: true, credentialFiles })).filter(
          (item) => item.startsWith(`.gemini${path.sep}antigravity-cli${path.sep}`),
        );
        if (cliSaved.length > 0) continue;
        fingerprintCache.delete(path.join(cli, OAUTH_TOKEN_FILE));
        await fs.rm(cli, { recursive: true, force: true });
      }
      if (await clearProfile(profileRoot(accountId))) return folder ? { folder, items: moved, copied: [] } : null;
    }
    throw new Error(`Files keep appearing in the account's home folder. Stop its agents and remove it again.${movedSoFar()}`);
  });
}

interface ScanOptions {
  since: number;
  maxDepth: number;
  /** Skip real `brain`/`conversations`/`implicit` dirs under this CLI path so user artifacts are never scanned or deleted. */
  skipSharedDirsUnder?: string;
  /** When set, only match verifiable profile credential paths (prevents ordinary files like author-notes.md from being registered). */
  profileScope?: { home: string; cli: string };
}

/** Files (not followed through symlinks) changed since `since` whose names look like credentials. */
async function scanCredentialFiles(root: string, options: ScanOptions): Promise<string[]> {
  const found: string[] = [];
  const skipCliRoot = options.skipSharedDirsUnder ? path.resolve(options.skipSharedDirsUnder) : null;
  async function walk(dir: string, depth: number): Promise<void> {
    const resolvedDir = skipCliRoot ? path.resolve(dir) : "";
    for (const entry of await readDirSafe(dir)) {
      if (entry.isSymbolicLink() || entry.name === "node_modules" || entry.name === "plugin_data") continue;
      if (skipCliRoot && resolvedDir === skipCliRoot && SHARED_CLI_DIR_SET.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < options.maxDepth) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !CREDENTIAL_NAME.test(entry.name) || IGNORED_CREDENTIAL_FILENAMES.has(entry.name)) continue;
      if (options.profileScope && !isSafeDeletableCredentialPath(options.profileScope.home, options.profileScope.cli, full)) {
        continue;
      }
      const stat = await fs.stat(full).catch(() => null);
      if (stat && stat.mtimeMs >= options.since) found.push(full);
    }
  }
  await walk(root, 0);
  return found;
}

export interface CredentialScan {
  /** Sign-in files agy wrote inside the profile, relative to the profile HOME. */
  own: string[];
  /** Sign-in-looking files written outside the profile during the sign-in (absolute paths). */
  leaked: string[];
}

/**
 * After a sign-in, finds where agy stored it. `leaked` is non-empty when something landed in a
 * folder the profile shares with the system sign-in, which would let accounts overwrite each other.
 */
export async function scanAfterSignIn(
  accountId: string,
  since: number,
  options?: { systemTokenBefore?: string | null },
): Promise<CredentialScan> {
  const home = profileHome(accountId);
  const cli = profileCliDir(accountId);
  const own = (
    await scanCredentialFiles(path.join(home, ".gemini"), {
      since,
      maxDepth: 4,
      skipSharedDirsUnder: cli,
      profileScope: { home, cli },
    })
  ).map((file) => path.relative(home, file));
  const leaked: string[] = [];
  const systemTokenPath = path.join(REAL_CLI_DIR, OAUTH_TOKEN_FILE);
  for (const entry of await readDirSafe(REAL_GEMINI)) {
    const full = path.join(REAL_GEMINI, entry.name);
    if (entry.name === "antigravity-cli") {
      // The system sign-in's own folder: check top-level files and cache, never shared agent artifacts
      // in brain/conversations/implicit (where running agents legitimately write files named e.g. auth.md).
      for (const file of await readDirSafe(full)) {
        const filePath = path.join(full, file.name);
        if (file.isFile() && CREDENTIAL_NAME.test(file.name) && !IGNORED_CREDENTIAL_FILENAMES.has(file.name)) {
          const stat = await fs.stat(filePath).catch(() => null);
          if (stat && stat.mtimeMs >= since) {
            // Ignore mtime-only touches on the system token if its content fingerprint did not change.
            if (filePath === systemTokenPath && options?.systemTokenBefore) {
              const after = await systemSignInFingerprint();
              if (after && after === options.systemTokenBefore) continue;
            }
            leaked.push(filePath);
          }
        }
      }
      leaked.push(...(await scanCredentialFiles(path.join(full, "cache"), { since, maxDepth: 2 })));
      continue;
    }
    // Skip user skill/plugin configs, plugin data, and sandbox scratch dirs so unrelated edits never trip leak detection.
    if (entry.name === "config" || entry.name === "sandbox" || entry.name === "plugin_data") continue;
    if (entry.isDirectory()) {
      leaked.push(...(await scanCredentialFiles(full, { since, maxDepth: 3 })));
    } else if (entry.isFile() && CREDENTIAL_NAME.test(entry.name) && !IGNORED_CREDENTIAL_FILENAMES.has(entry.name)) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat && stat.mtimeMs >= since) leaked.push(full);
    }
  }
  return { own, leaked };
}

/**
 * Deletes the sign-in files recorded for a profile (or found by name inside agy's own CLI folder
 * when none were recorded, never touching real brain/conversations/implicit artifacts).
 */
export function deleteSignIn(accountId: string, recorded: readonly string[]): Promise<string[]> {
  return withLock(accountId, async () => {
    const home = profileHome(accountId);
    const gemini = path.join(home, ".gemini");
    const cli = profileCliDir(accountId);
    const cliExists = Boolean((await profileEntry(accountId, cli))?.isDirectory());
    const geminiExists = Boolean((await profileEntry(accountId, gemini))?.isDirectory());
    if (!cliExists && !geminiExists) return [];
    const targets = new Set<string>();
    let hasRecordedTarget = false;
    for (const relative of recorded) {
      const full = path.resolve(home, relative);
      if (isSafeDeletableCredentialPath(home, cli, full)) {
        targets.add(full);
        hasRecordedTarget = true;
      }
    }
    if (geminiExists) {
      for (const entry of await realEntries(accountId, gemini)) {
        if (entry.isSymbolicLink() || entry.isDirectory()) continue;
        const full = path.join(gemini, entry.name);
        if (isSafeDeletableCredentialPath(home, cli, full)) targets.add(full);
      }
    }
    if (!hasRecordedTarget && cliExists) {
      for (const file of await scanCredentialFiles(cli, {
        since: 0,
        maxDepth: 3,
        skipSharedDirsUnder: cli,
        profileScope: { home, cli },
      })) {
        targets.add(file);
      }
    }
    // The old index can contain only a cache entry, or omit a token agy wrote later.
    if (cliExists) targets.add(path.join(cli, OAUTH_TOKEN_FILE));
    const removed: string[] = [];
    for (const file of targets) {
      // lstat through every segment from profileRoot: a link is never followed or unlinked as a file.
      if (!(await profileEntry(accountId, file))?.isFile()) continue;
      await fs.unlink(file);
      fingerprintCache.delete(file);
      removed.push(path.relative(home, file));
    }
    return removed;
  });
}
