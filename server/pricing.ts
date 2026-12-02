import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { modelRatesSchema, type PricingModelRow, type PricingState } from "../shared/contracts";
import { DEFAULT_PRICING, defaultPricingEntry, officialRatesAt, resolvePricingKey, type ModelRates } from "../shared/pricing";
import { dataDir } from "./paths";

const pricingFile = () => path.join(dataDir(), "pricing.json");

const fileSchema = z.object({
  version: z.literal(1).default(1),
  overrides: z.record(z.string(), modelRatesSchema).default({}),
});

function parsePricingDocument(raw: unknown): { overrides: Record<string, ModelRates>; unknownVersionError: Error | null } {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const version = (raw as { version?: unknown }).version;
    if (typeof version === "number" && version > 1) {
      return {
        overrides: {},
        unknownVersionError: new Error(
          `pricing.json uses newer schema version ${version}. Custom pricing is read-only to avoid overwriting newer data.`,
        ),
      };
    }
  }
  const parsed = fileSchema.parse(raw);
  return { overrides: parsed.overrides, unknownVersionError: null };
}

/** Stores user-customized per-model API rates (USD per 1M tokens) alongside official defaults. */
export class PricingStore {
  private overrides: Record<string, ModelRates> = {};
  private loaded: Promise<void> | null = null;
  private readOnlyError: Error | null = null;
  private writing: Promise<void> = Promise.resolve();
  private writeSeq = 0;
  private readonly filePath: () => string;

  constructor(filePath: () => string = pricingFile) {
    this.filePath = filePath;
  }

  private async writePrimaryAtomic(file: string, overrides: Record<string, ModelRates>): Promise<void> {
    const validated = fileSchema.parse({ version: 1, overrides });
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${Date.now()}.${++this.writeSeq}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, file);
  }

  private async tryRestoreBackup(file: string): Promise<"restored" | "missing" | "corrupt" | "io-error"> {
    let bakRaw: string;
    try {
      bakRaw = await fs.readFile(`${file}.bak`, "utf8");
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") return "missing";
      // Backup unreadable (e.g. transient EACCES): lock read-only so subsequent writes never overwrite it.
      this.overrides = {};
      this.readOnlyError = new Error(
        `Could not read pricing.json.bak (${code ?? "I/O error"}). Custom pricing is read-only until file access is restored.`,
      );
      console.error("antigravity-accounts: could not read pricing.json.bak; entering read-only mode", error);
      return "io-error";
    }
    try {
      const parsed = parsePricingDocument(JSON.parse(bakRaw) as unknown);
      this.overrides = parsed.overrides;
      this.readOnlyError = parsed.unknownVersionError;
      if (!parsed.unknownVersionError) {
        await this.writePrimaryAtomic(file, parsed.overrides).catch((err) => {
          console.error("antigravity-accounts: restored pricing.json.bak in memory but failed to rewrite pricing.json", err);
        });
      }
      console.warn("antigravity-accounts: restored pricing.json from pricing.json.bak");
      return "restored";
    } catch (parseError) {
      console.error("antigravity-accounts: pricing.json.bak could not be parsed", parseError);
      return "corrupt";
    }
  }

  async load(): Promise<void> {
    this.loaded ??= (async () => {
      const file = this.filePath();
      let rawText: string;
      try {
        rawText = await fs.readFile(file, "utf8");
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "ENOENT") {
          const restored = await this.tryRestoreBackup(file);
          if (restored === "restored" || restored === "io-error") return;
          this.overrides = {};
          this.readOnlyError = null;
          return;
        }
        this.overrides = {};
        this.readOnlyError = new Error(
          `Could not read pricing.json (${code ?? "I/O error"}). Custom pricing is read-only until file access is restored.`,
        );
        console.error("antigravity-accounts: could not read pricing.json; entering read-only mode", error);
        return;
      }

      try {
        const parsed = parsePricingDocument(JSON.parse(rawText) as unknown);
        this.overrides = parsed.overrides;
        this.readOnlyError = parsed.unknownVersionError;
      } catch (parseError) {
        const backup = `${file}.corrupt-${Date.now()}`;
        try {
          await fs.rename(file, backup);
          console.error(`antigravity-accounts: pricing.json was corrupted, moved to ${backup}`, parseError);
          const restored = await this.tryRestoreBackup(file);
          if (restored !== "restored" && restored !== "io-error") {
            this.overrides = {};
            this.readOnlyError = null;
          }
        } catch (renameError) {
          console.error("antigravity-accounts: pricing.json was corrupted and could not be backed up", renameError);
          this.overrides = {};
          this.readOnlyError = new Error(
            "pricing.json is corrupted and could not be backed up. Custom pricing is read-only until fixed manually.",
          );
        }
      }
    })();
    return this.loaded;
  }

  snapshot(): Record<string, ModelRates> {
    return structuredClone(this.overrides);
  }

  async overridesOnly(): Promise<Record<string, ModelRates>> {
    await this.load();
    return structuredClone(this.overrides);
  }

  hasCustomOverrides(): boolean {
    return Object.keys(this.overrides).length > 0;
  }

  async update(input: { key?: string; rates?: ModelRates | null; resetAll?: boolean }): Promise<void> {
    await this.load();
    if (this.readOnlyError) throw this.readOnlyError;
    const run = this.writing.then(async () => {
      if (this.readOnlyError) throw this.readOnlyError;
      const next = input.resetAll ? {} : structuredClone(this.overrides);
      if (!input.resetAll) {
        const raw = input.key?.trim().toLowerCase();
        if (!raw) throw new Error("Choose a model key to update.");
        // Keep exact custom keys idempotent while normalizing known model aliases.
        const canonical = defaultPricingEntry(raw)
          ? raw
          : Object.prototype.hasOwnProperty.call(next, raw)
            ? raw
            : resolvePricingKey(raw, null);
        if (input.rates === null || input.rates === undefined) {
          delete next[raw];
          delete next[canonical];
        } else {
          if (raw !== canonical) delete next[raw];
          next[canonical] = modelRatesSchema.parse(input.rates);
        }
      }
      const validated = fileSchema.parse({ version: 1, overrides: next });
      const file = this.filePath();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const bakTemp = `${file}.bak.${process.pid}.${++this.writeSeq}.tmp`;
      await fs
        .copyFile(file, bakTemp)
        .then(() => fs.chmod(bakTemp, 0o600).catch(() => undefined))
        .then(() => fs.rename(bakTemp, `${file}.bak`))
        .catch(() => fs.rm(bakTemp, { force: true }).catch(() => undefined));
      await this.writePrimaryAtomic(file, validated.overrides);
      this.overrides = validated.overrides;
    });
    this.writing = run.catch(() => undefined);
    await run;
  }

  /** Builds the complete pricing table combining official entries, custom overrides, and seen models. */
  async state(seenModels: ReadonlyMap<string, string> = new Map()): Promise<PricingState> {
    await this.load();
    const now = Date.now();
    const rows: PricingModelRow[] = [];
    const listed = new Set<string>();

    for (const entry of DEFAULT_PRICING) {
      listed.add(entry.key);
      const official = officialRatesAt(entry, now);
      const custom = this.overrides[entry.key] ?? null;
      rows.push({
        key: entry.key,
        label: entry.label,
        provider: entry.provider,
        official,
        custom,
        effective: custom ?? official,
        note: entry.note ?? null,
        seenLocally: seenModels.has(entry.key),
      });
    }

    // Add any custom keys or unrecognized models seen in local conversations.
    const extras = new Set<string>([...Object.keys(this.overrides), ...seenModels.keys()]);
    for (const key of [...extras].sort((a, b) => a.localeCompare(b))) {
      if (listed.has(key) || defaultPricingEntry(key)) continue;
      const custom = this.overrides[key] ?? null;
      rows.push({
        key,
        label: seenModels.get(key) ?? key,
        provider: null,
        official: null,
        custom,
        effective: custom,
        note: null,
        seenLocally: seenModels.has(key),
      });
    }

    // Put models observed on this host (or customized by the user) first, keeping catalog order within groups.
    rows.sort((a, b) => {
      const aRank = a.seenLocally || a.custom ? 0 : 1;
      const bRank = b.seenLocally || b.custom ? 0 : 1;
      return aRank - bRank;
    });

    return { models: rows, overrides: this.snapshot() };
  }
}
