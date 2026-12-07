import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { SYSTEM_ACCOUNT_ID, quotaGroupSchema, type QuotaGroup } from "../shared/contracts";
import { normalizeEmail } from "./activeEmail";
import { dataDir, REAL_GEMINI } from "./paths";

const pointSchema = z.object({ email: z.string(), sinceMs: z.number().nonnegative() });
type Point = z.infer<typeof pointSchema>;
const snapshotSchema = z.object({
  quota: z.array(quotaGroupSchema), plan: z.string().nullable(), checkedAt: z.number().nonnegative(),
});
export type QuotaSnapshot = z.infer<typeof snapshotSchema>;
const historySchema = z.object({
  version: z.literal(1), slots: z.record(z.string(), z.array(pointSchema)),
  accounts: z.record(z.string(), snapshotSchema),
});

interface ExternalHistory {
  points: Point[];
  hints: Point[];
  emails: Set<string>;
  quotas: Map<string, QuotaSnapshot>;
  samples: Map<string, Map<string, { reset: number; at: number }>>;
}

function emptyExternal(): ExternalHistory {
  return { points: [], hints: [], emails: new Set(), quotas: new Map(), samples: new Map() };
}

function validTime(at: unknown): at is number {
  return typeof at === "number" && Number.isFinite(at) && at > 0 && at <= 8.64e15;
}

function lookup(points: readonly Point[], at: number): string | null {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.sinceMs <= at) lo = mid + 1;
    else hi = mid;
  }
  return points[lo - 1]?.email ?? null;
}

function sorted(points: Point[]): Point[] {
  return points.sort((a, b) => a.sinceMs - b.sinceMs);
}

function addQuota(map: Map<string, QuotaSnapshot>, email: string, snapshot: QuotaSnapshot) {
  if ((map.get(email)?.checkedAt ?? -1) <= snapshot.checkedAt) map.set(email, snapshot);
}

function externalGroups(raw: unknown): QuotaGroup[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((g) => {
    if (typeof g?.displayName !== "string" || !Array.isArray(g.buckets)) return [];
    const buckets: QuotaGroup["buckets"] = [];
    for (const b of g.buckets) {
      if (typeof b?.bucketId !== "string" || b.disabled === true) continue;
      const fraction = typeof b.remainingFraction === "number" && b.remainingFraction >= 0 && b.remainingFraction <= 1
        ? b.remainingFraction : null;
      const reset = fraction === 1 && b.description === "" ? null : b.resetTimeMs;
      buckets.push({ id: b.bucketId, name: b.bucketId, window: String(b.window ?? ""),
        disabled: false, remainingFraction: fraction, resetTime: validTime(reset) ? new Date(reset).toISOString() : null });
    }
    return [{ name: g.displayName, buckets }];
  });
}

/** Parse only the public identity and quota fields. Never retain an external account document. */
function externalHistory(name: string, raw: unknown): ExternalHistory {
  const data = emptyExternal();
  if (name === "accounts.json") {
    const rows = (raw as { accounts?: unknown } | null)?.accounts;
    if (!Array.isArray(rows)) return data;
    for (const row of rows) {
      const email = normalizeEmail(row?.email);
      if (!email || row.source === "preview" || String(row.id).startsWith("preview-")) continue;
      data.emails.add(email);
      for (const at of [row.lastUsedAtMs, row.syncedAtMs]) {
        if (validTime(at)) data.hints.push({ email, sinceMs: at });
      }
      const quota = externalGroups(row.groups);
      if (quota.length && validTime(row.syncedAtMs)) {
        addQuota(data.quotas, email, { quota, plan: typeof row.tier?.name === "string" ? row.tier.name : null, checkedAt: row.syncedAtMs });
      }
    }
  } else if (Array.isArray(raw) && name === "account-timeline.json") {
    for (const row of raw) {
      const email = normalizeEmail(row?.email);
      if (!email || !(row.sinceMs === 0 || validTime(row.sinceMs))) continue;
      data.emails.add(email);
      data.points.push({ email, sinceMs: row.sinceMs });
    }
  } else if (Array.isArray(raw)) {
    // Scoped samples use "email::bucket-id". Unscoped samples cannot identify a login.
    for (const row of raw) {
      const [scope, id] = typeof row?.id === "string" ? row.id.split("::") : [];
      const email = normalizeEmail(scope);
      if (!email || !id || !validTime(row.lastAt)) continue;
      data.emails.add(email);
      data.hints.push({ email, sinceMs: row.lastAt });
      if (Array.isArray(row.checkpoints)) {
        for (const cp of row.checkpoints) if (validTime(cp?.atMs)) data.hints.push({ email, sinceMs: cp.atMs });
      }
      if (row.active !== true || !validTime(row.resetTimeMs) || !/weekly/i.test(id)) continue;
      const samples = data.samples.get(email) ?? new Map<string, { reset: number; at: number }>();
      if ((samples.get(id)?.at ?? -1) < row.lastAt) samples.set(id, { reset: row.resetTimeMs, at: row.lastAt });
      data.samples.set(email, samples);
    }
  }
  return data;
}

export class AccountHistory {
  private loaded = false;
  private writable = true;
  private dirty = false;
  private readonly slots = new Map<string, Point[]>();
  private readonly quotas = new Map<string, QuotaSnapshot>();
  private readonly external = new Map<string, { stamp: string; data: ExternalHistory }>();
  private system: Point[] = [];
  private soleSystemEmail: string | null = null;
  private emails = new Set<string>();
  private readonly spanEmails = new Set<string>();
  private readonly spanProfiles = new Map<string, Point[]>();
  private readonly profiles = new Map<string, Point[]>();

  constructor(private readonly file = path.join(dataDir(), "account-timeline.json"),
    private readonly externalDirs = ["antigravity", "antigravity-cli"].map(root => path.join(REAL_GEMINI, root, "plugin_data", "agy-powertools"))) {}

  refresh(): void {
    let changed = !this.loaded;
    if (!this.loaded) {
      this.loaded = true;
      try {
        const data = historySchema.parse(JSON.parse(fs.readFileSync(this.file, "utf8")));
        for (const [id, points] of Object.entries(data.slots)) this.slots.set(id, sorted(points));
        for (const [email, snap] of Object.entries(data.accounts)) this.quotas.set(email, snap);
      } catch (err) {
        // Preserve an unreadable or newer-format local history.
        this.writable = (err as NodeJS.ErrnoException).code === "ENOENT";
      }
    }
    for (const dir of this.externalDirs) {
      for (const name of ["quota-samples.json", "accounts.json", "account-timeline.json"]) {
        const file = path.join(dir, name);
        let stat: fs.Stats | undefined;
        try { stat = fs.statSync(file, { throwIfNoEntry: false }); } catch { /* Optional source. */ }
        const stamp = stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : "";
        if (this.external.get(file)?.stamp === stamp) continue;
        let data = emptyExternal();
        if (stat?.isFile() && stat.size <= 8 * 1024 * 1024) {
          try { data = externalHistory(name, JSON.parse(fs.readFileSync(file, "utf8"))); } catch { /* Optional source. */ }
        }
        this.external.set(file, { stamp, data });
        changed = true;
      }
    }
    if (changed) this.rebuild();
    this.flush();
  }

  private rebuild() {
    const emails = new Set([...this.quotas.keys(), ...this.spanEmails]);
    for (const points of this.slots.values()) for (const p of points) emails.add(p.email);
    this.profiles.clear();
    for (const slot of new Set([...this.slots.keys(), ...this.spanProfiles.keys()])) {
      if (slot !== SYSTEM_ACCOUNT_ID) this.profiles.set(slot, sorted([
        ...(this.spanProfiles.get(slot) ?? []), ...(this.slots.get(slot) ?? []),
      ]));
    }
    const explicit: Point[] = [], hints: Point[] = [];
    for (const { data } of this.external.values()) {
      for (const email of data.emails) emails.add(email);
      for (const point of data.points) explicit.push(point);
      for (const hint of data.hints) hints.push(hint);
    }
    // Powertools uses zero as a single-account backfill. Once other emails are known,
    // only dated observations can establish what happened before the first real switch.
    const dated = explicit.filter(p => p.sinceMs > 0);
    const first = dated.reduce((min, p) => Math.min(min, p.sinceMs), Infinity);
    this.system = sorted([...hints.filter(p => p.sinceMs < first), ...dated, ...(this.slots.get(SYSTEM_ACCOUNT_ID) ?? [])]);
    this.soleSystemEmail = emails.size === 1 ? this.system[0]?.email ?? explicit[0]?.email ?? null : null;
    this.emails = emails;
  }

  private flush() {
    if (!this.dirty || !this.writable) return;
    const tmp = this.file + "." + randomUUID() + ".tmp";
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, slots: Object.fromEntries(this.slots),
        accounts: Object.fromEntries(this.quotas) }), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* No temp file. Retry on the next refresh. */ }
    }
  }

  record(slot: string, value: unknown, at: number, snapshot?: QuotaSnapshot): void {
    const email = normalizeEmail(value);
    if (!email || !validTime(at)) return;
    if (!this.loaded) this.refresh();
    const points = this.slots.get(slot) ?? [];
    if (lookup(points, at) !== email || this.observedForSlot(slot, at) !== email) {
      const existing = points.findIndex(p => p.sinceMs === at);
      if (existing >= 0) points.splice(existing, 1);
      points.push({ email, sinceMs: at });
      this.slots.set(slot, sorted(points));
      this.dirty = true;
    }
    const previous = this.quotas.get(email);
    if (snapshot && validTime(snapshot.checkedAt) && (!previous || previous.checkedAt <= snapshot.checkedAt)) {
      if (snapshot.quota.length || !previous) {
        this.quotas.set(email, { ...snapshot, plan: snapshot.plan ?? previous?.plan ?? null });
        this.dirty = true;
      } else if (snapshot.plan && snapshot.plan !== previous.plan) {
        this.quotas.set(email, { ...previous, plan: snapshot.plan });
        this.dirty = true;
      }
    }
    if (this.dirty) { this.rebuild(); this.flush(); }
  }

  knownEmails(): Iterable<string> { return this.emails; }

  includeSpans(spans: Iterable<{ accountId: string; since: number; email?: string }>) {
    let changed = false;
    for (const span of spans) {
      const email = normalizeEmail(span.email) ?? normalizeEmail(span.accountId);
      if (!email) continue;
      if (!this.spanEmails.has(email)) { this.spanEmails.add(email); changed = true; }
      // An explicit profile binding can survive in the conversation file after removal
      // or restoration of an older account cache. A running system session is not a global switch.
      if (!/^a[0-9a-f]{8}$/.test(span.accountId)) continue;
      const points = this.spanProfiles.get(span.accountId) ?? [];
      if (lookup(points, span.since) === email) continue;
      points.push({ email, sinceMs: span.since });
      this.spanProfiles.set(span.accountId, sorted(points));
      changed = true;
    }
    if (changed) this.rebuild();
  }

  emailAt(at: number): string | null {
    return lookup(this.system, at) ?? this.soleSystemEmail;
  }

  forSlot(slot: string, at: number): string | null {
    if (slot === SYSTEM_ACCOUNT_ID) return this.emailAt(at);
    const points = this.profiles.get(slot) ?? [];
    return lookup(points, at) ?? points[0]?.email ?? null;
  }

  /** A retroactive single-account guess must not become a permanent, explicit turn annotation. */
  observedForSlot(slot: string, at: number): string | null {
    return lookup(slot === SYSTEM_ACCOUNT_ID ? this.system : this.profiles.get(slot) ?? [], at);
  }

  quotaFor(email: string | null): QuotaSnapshot | null {
    if (!email) return null;
    let best = this.quotas.get(email);
    for (const { data } of this.external.values()) {
      const snap = data.quotas.get(email);
      if (snap && (!best || snap.checkedAt > best.checkedAt)) best = snap;
    }
    // A more recent Gemini sample updates Gemini alone. Keep the other pools from
    // the last full snapshot, including the actual observation time of untouched pools.
    const samples = new Map<string, { reset: number; at: number }>();
    for (const { data } of this.external.values()) {
      for (const [id, sample] of data.samples.get(email) ?? []) {
        if (sample.at > (samples.get(id)?.at ?? best?.checkedAt ?? -1)) samples.set(id, sample);
      }
    }
    if (!samples.size) return best ?? null;
    const checkedAt = best?.checkedAt ?? [...samples.values()].reduce((max, s) => Math.max(max, s.at), 0);
    const quota = (best?.quota ?? []).map(group => ({
      ...group, buckets: group.buckets.map(bucket => {
        const sample = samples.get(bucket.id);
        if (!sample) return bucket;
        samples.delete(bucket.id);
        return { ...bucket, disabled: false, remainingFraction: null, resetTime: new Date(sample.reset).toISOString() };
      }),
    }));
    for (const [id, sample] of samples) quota.push({ name: id, buckets: [{ id, name: id, window: "weekly",
      disabled: false, remainingFraction: null, resetTime: new Date(sample.reset).toISOString() }] });
    return { quota, plan: best?.plan ?? null, checkedAt };
  }
}
