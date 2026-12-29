import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  UNATTRIBUTED_ACCOUNT_ID as unknown, conversationUsageDetailRpc, usageStatsRpc, usageDailyRpc,
  type QuotaGroup,
} from "../shared/contracts";
import { AccountHistory, type QuotaSnapshot } from "../server/accountHistory";
import { ActiveEmailReader, extractCredentialEmail } from "../server/activeEmail";
import { AccountService } from "../server/accounts";
import { loginObservation } from "../server/agy";
import {
  STEP_TYPE_CHECKPOINT,
  STEP_TYPE_GENERIC,
  readStepRecordsIncremental,
} from "../server/agyRecords";
import { openUsageDatabase, UsageStatsReader, WalSnapshotBusyError } from "../server/stats";
import { estimateWeeklyPools, resolveWeeklyQuotaWindow, weeklyBillingTime } from "../server/weeklyQuota";
import { buildConversationCsv, quotaDateTime, shortDate } from "../client/format";
import { canShowUsagePeriod, initialAccountFilter, signedInDefaultProfileEmail, updateAccountFilter } from "../client/statsFilters";

const a = "alpha@example.test";
const b = "a.long.but.valid.account.for.usage.filtering@example.test";
const profile = "a12345678";
const hour = 3_600_000;
const week = 7 * 24 * hour;
const now = Date.UTC(2026, 11, 6, 18, 30);
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

test("usage filter follows the active email across login switches only while multiple choices are available", () => {
  const system = { kind: "system", isDefaultForNewAgents: false, status: "signed-in", email: " Alpha@Example.Test " } as const;
  const backup = { kind: "profile", isDefaultForNewAgents: true, status: "signed-in", email: b } as const;
  assert.equal(initialAccountFilter([backup, system]).accountId, a);
  assert.equal(initialAccountFilter([{ ...system, status: "signed-out" }, backup]).accountId, b);
  assert.equal(signedInDefaultProfileEmail([{ ...backup, status: "signed-out" }]), null);
  let state = initialAccountFilter([system]);
  assert.equal(state.accountId, null);
  // A single configured slot can expose several historical emails after the first RPC.
  state = updateAccountFilter(state, { type: "sync", activeEmail: a, multiple: true, observedAt: 100 });
  assert.equal(state.accountId, a);
  state = updateAccountFilter(state, { type: "sync", activeEmail: b, multiple: true, observedAt: 200 });
  assert.equal(state.accountId, b);
  assert.equal(updateAccountFilter(state, { type: "sync", activeEmail: a, multiple: true, observedAt: 100 }), state);
  assert.equal(updateAccountFilter(state, { type: "sync", activeEmail: b, multiple: false, observedAt: 300 }).accountId, null);
});

test("picking an email, unattributed history or All locks the choice across refreshes until another manual pick", () => {
  const automatic = updateAccountFilter(initialAccountFilter([]), { type: "sync", activeEmail: a, multiple: true, observedAt: 100 });
  for (const selected of [a, b, unknown, null]) {
    const picked = updateAccountFilter(automatic, { type: "pick", accountId: selected });
    assert.equal(picked.userPickedAccount, true);
    assert.equal(picked.accountId, selected);
    assert.equal(updateAccountFilter(picked, { type: "sync", activeEmail: b, multiple: true, observedAt: 500 }), picked);
    assert.equal(updateAccountFilter(picked, { type: "pick", accountId: null }).accountId, null);
  }
});

test("retained stats can label a matching fixed range, and weekly reset text waits for the selected account and range", () => {
  assert.equal(canShowUsagePeriod("24h", "weekly", true), false);
  assert.equal(canShowUsagePeriod("weekly", "24h", true), false);
  assert.equal(canShowUsagePeriod("weekly", "weekly", true), false);
  assert.equal(canShowUsagePeriod("24h", "24h", true), true);
  assert.equal(canShowUsagePeriod("weekly", "weekly", false), true);
  assert.equal(canShowUsagePeriod("weekly", undefined, false), false);
});

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-test-"));
  const roots = ["cli", "ide"].map(name => path.join(dir, name));
  for (const root of roots) fs.mkdirSync(path.join(root, "conversations"), { recursive: true });
  const file = path.join(dir, "plugin", "account-timeline.json");
  const attribution = path.join(dir, "conversation-accounts.json");
  const external = roots.map(root => path.join(root, "powers"));
  for (const root of external) fs.mkdirSync(root);
  const history = new AccountHistory(file, external);
  const reader = new UsageStatsReader(() => attribution, { history, roots });
  t.after(() => {
    reader.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, roots, file, attribution, external, history, reader };
}

function json(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value));
}

function quotaGroup(name: string, start: number | null, fraction = 0.5): QuotaGroup {
  return { name, buckets: [{ id: name + "-weekly", name, window: "weekly", disabled: false,
    remainingFraction: fraction, resetTime: start === null ? null : new Date(start + week).toISOString() }] };
}

function snapshot(quota: QuotaGroup[], checkedAt = now - 1000): QuotaSnapshot {
  return { quota, checkedAt, plan: "Test plan" };
}

test("usage identity: bounded credential decoding erases direct, wrapped and malformed input; reads share a short cache", async () => {
  const direct = Buffer.from(JSON.stringify({ id_token_email: " Alpha@Example.Test " }));
  const wrapped = Buffer.from(JSON.stringify({ token: direct.toString("base64") }));
  for (const buf of [direct, wrapped]) {
    assert.equal(extractCredentialEmail(buf), a);
    assert.ok(buf.every(byte => byte === 0));
  }
  for (const buf of [Buffer.from("{"), Buffer.from('{"id_token_email":"invalid"}'), Buffer.alloc(65_537, 1)]) {
    assert.equal(extractCredentialEmail(buf), null);
    assert.ok(buf.every(byte => byte === 0));
  }
  let calls = 0;
  const reader = new ActiveEmailReader(async () => ++calls === 1 ? a : b);
  const observed = await Promise.all([reader.observe(1000), reader.observe(1005)]);
  assert.deepEqual(observed, [{ email: a, sinceMs: 1000 }, { email: a, sinceMs: 1000 }]);
  assert.deepEqual(await reader.observe(4000), { email: b, sinceMs: 4000 });
  assert.equal(calls, 2);
});

test("log fallback uses the authentication line timestamp across New Year, even when the file was touched later", () => {
  const mtime = +new Date(2026, 0, 1, 9);
  assert.deepEqual(loginObservation("I1231 23:59:58.123456 source.go:7] authenticated successfully as " + a, mtime),
    { email: a, sinceMs: +new Date(2025, 11, 31, 23, 59, 58, 123) });
  assert.deepEqual(loginObservation("authenticated successfully as " + b, mtime), { email: b, sinceMs: mtime });
});

test("usage identity: only a sole observed system login covers earlier history; switches and profile identities survive restart", t => {
  const { history, file } = fixture(t);
  history.record(profile, a, 80);
  assert.equal(history.emailAt(50), null);
  history.record("default", " Alpha@Example.Test ", 100, snapshot([quotaGroup("Gemini", now - hour)]));
  assert.equal(history.emailAt(1), a);
  history.record("default", b, 200);
  assert.equal(history.emailAt(99), null);
  assert.equal(history.emailAt(199), a);
  assert.equal(history.emailAt(200), b);
  history.record("default", a, 300);
  history.record(profile, b, 400);
  assert.equal(history.forSlot(profile, 10), a);
  assert.equal(history.forSlot(profile, 399), a);
  assert.equal(history.forSlot(profile, 400), b);
  const restored = new AccountHistory(file, []);
  restored.refresh();
  assert.equal(restored.emailAt(250), b);
  assert.equal(restored.emailAt(310), a);
  assert.equal(restored.quotaFor(a)?.plan, "Test plan");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("Powertools: merge both read-only timelines, fill earlier gaps from scoped samples/accounts and reload only changed sources", t => {
  const { external: [cli, ide], history, file } = fixture(t);
  const timeline = path.join(ide!, "account-timeline.json");
  const samples = path.join(ide!, "quota-samples.json");
  const accounts = path.join(cli!, "accounts.json");
  json(timeline, [{ email: a, sinceMs: 0 }, { email: a, sinceMs: 300 }, { email: b.toUpperCase(), sinceMs: 400 }]);
  json(samples, [
    { id: b + "::gemini-weekly", active: true, lastAt: 220, resetTimeMs: now + hour },
    { id: "gemini-weekly", active: true, lastAt: 10, resetTimeMs: now + 2 * hour },
    { id: a + "::gemini-weekly", active: true, lastAt: 420, resetTimeMs: now + 3 * hour },
  ]);
  json(accounts, { accounts: [
    { id: "real", email: a, lastUsedAtMs: 150, syncedAtMs: 151, tier: { name: "Example" }, groups: [] },
    { id: "preview-demo", email: "preview@example.test", lastUsedAtMs: 1 },
  ] });
  const files = [timeline, samples, accounts];
  const before = files.map(f => [fs.readFileSync(f, "utf8"), fs.statSync(f).mtimeMs]);
  history.refresh();
  assert.deepEqual([...history.knownEmails()].sort(), [a, b].sort());
  assert.deepEqual([149, 150, 219, 220, 301, 400, 450].map(at => history.emailAt(at)), [null, a, a, b, a, b, b]);
  assert.equal(history.quotaFor(b)?.quota[0]?.buckets[0]?.resetTime, new Date(now + hour).toISOString());
  history.refresh();
  assert.deepEqual(files.map(f => [fs.readFileSync(f, "utf8"), fs.statSync(f).mtimeMs]), before);
  assert.equal(fs.existsSync(file), false);
  history.record("default", a, 500);
  const second = path.join(cli!, "account-timeline.json");
  json(second, [{ email: b, sinceMs: 600 }]);
  history.refresh();
  assert.equal(history.emailAt(610), b);
  history.record("default", a, 700);
  assert.equal(history.emailAt(710), a);
  fs.writeFileSync(second, "{");
  fs.unlinkSync(samples);
  history.refresh();
  assert.equal(history.emailAt(450), b);
  assert.equal(history.emailAt(600), a);
});

test("Powertools: inactive account groups retain their own reset, including untouched pools", t => {
  const { external: [root], history } = fixture(t);
  json(path.join(root!, "accounts.json"), { activeId: "b", accounts: [
    { id: "a", email: a, syncedAtMs: now - hour, tier: { name: "A plan" }, groups: [
      { displayName: "Gemini Models", buckets: [{ bucketId: "gemini-weekly", remainingFraction: 0.7, resetTimeMs: now + hour }] },
      { displayName: "Claude and GPT", buckets: [{ bucketId: "3p-weekly", remainingFraction: 1, description: "", resetTimeMs: now + 2 * hour }] },
    ] }, { id: "b", email: b, lastUsedAtMs: now - 500 },
  ] });
  history.refresh();
  assert.equal(history.emailAt(now), b);
  assert.equal(history.quotaFor(a)?.plan, "A plan");
  const weekly = resolveWeeklyQuotaWindow(a, history.quotaFor(a), now);
  assert.equal(weekly.resetAt, now + hour);
  assert.equal(weekly.pools.find(p => p.key === "third-party")?.status, "unstarted");
  assert.equal(resolveWeeklyQuotaWindow(b, history.quotaFor(b), now).status, "unavailable");
  json(path.join(root!, "quota-samples.json"), [{ id: a + "::gemini-weekly", active: true,
    lastAt: now - 100, resetTimeMs: now + 3 * hour }]);
  history.refresh();
  const updated = resolveWeeklyQuotaWindow(a, history.quotaFor(a), now);
  assert.equal(updated.resetAt, now + 3 * hour);
  assert.equal(updated.pools.find(p => p.key === "third-party")?.start, now - hour);
});

test("weekly quota: each model uses its pool and inclusive completion boundary, with separate untouched and unavailable states", () => {
  const gemini = quotaGroup("Gemini", now - 5 * hour);
  gemini.buckets[0]!.window = "";
  const unused = quotaGroup("Unused", now - week);
  unused.buckets[0]!.disabled = true;
  const other = quotaGroup("Short", now - week);
  Object.assign(other.buckets[0]!, { window: "5h", id: "5h" });
  const weekly = resolveWeeklyQuotaWindow(a, snapshot([gemini, quotaGroup("Claude / GPT", now - hour),
    quotaGroup("Gemini Argon", now - 3 * hour), unused, other]), now);
  assert.equal(weekly.status, "active");
  assert.equal(weekly.windowStart, now - 5 * hour);
  assert.equal(weekly.resetAt, now - 5 * hour + week);
  assert.equal(weekly.pools.length, 3);
  assert.equal(weeklyBillingTime(weekly, now - 4 * hour, 0, "Gemini Carbon"), now - 4 * hour);
  assert.equal(weeklyBillingTime(weekly, now - 2 * hour, 0, "Orchestrator (Claude Opus)"), null);
  assert.equal(weeklyBillingTime(weekly, now - hour - 1000, 1, "GPT"), now - hour);
  assert.equal(weeklyBillingTime(weekly, now - hour - 1001, 1, "GPT"), null);
  assert.equal(weeklyBillingTime(weekly, now - 4 * hour, 0, "Gemini Argon"), null);
  assert.equal(weeklyBillingTime(weekly, now - 1000, 1, "Gemini"), now);
  assert.equal(weeklyBillingTime(weekly, now, 1, "Gemini"), null);
  const noArgon = resolveWeeklyQuotaWindow(a, snapshot([gemini]), now);
  assert.equal(weeklyBillingTime(noArgon, now - 4 * hour, 0, "Argon"), now - 4 * hour);
  const untouched = resolveWeeklyQuotaWindow(a, snapshot([quotaGroup("Gemini", null, 1)], now - hour), now);
  assert.equal(untouched.status, "unstarted");
  assert.equal(weeklyBillingTime(untouched, now - hour - 1, 0, "Gemini"), null);
  assert.equal(weeklyBillingTime(untouched, now - hour, 0, "Gemini"), now - hour);
  const expired = resolveWeeklyQuotaWindow(a, snapshot([quotaGroup("Gemini", now - week - hour)]), now);
  assert.equal(expired.status, "expired");
  assert.equal(weeklyBillingTime(expired, now - hour - 1000, 0, "Gemini"), null);
  assert.equal(weeklyBillingTime(expired, now - hour, 0, "Gemini"), now - hour);
  for (const quota of [null, snapshot([quotaGroup("Gemini", null)]), snapshot([quotaGroup("Gemini", now - 2 * week - 1000)]),
    snapshot([quotaGroup("Gemini", null, 1)], now - 2 * week)]) {
    const period = resolveWeeklyQuotaWindow(null, quota, now);
    assert.equal(period.status, "unavailable");
    assert.equal(period.windowStart, now - week);
    assert.equal(period.resetAt, null);
  }
});

// Encode just the documented agy protobuf fields read by the real SQLite collector.
function varint(value: number): Buffer {
  const bytes = [];
  while (value >= 128) { bytes.push(value % 128 + 128); value = Math.floor(value / 128); }
  return Buffer.from([...bytes, value]);
}
function field(n: number, value: number | string | Buffer): Buffer {
  if (typeof value === "number") return Buffer.concat([varint(n * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(n * 8 + 2), varint(bytes.length), bytes]);
}

type Call = { id: string; at: number; model?: string; seconds?: number };
function database(root: string, conversation: string, calls: Call[], wal = false) {
  const file = path.join(root, "conversations", conversation + ".db");
  const db = new DatabaseSync(file);
  if (wal) db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)");
  for (const [i, call] of calls.entries()) {
    const model = call.model ?? "Gemini Carbon";
    const usage = Buffer.concat([field(2, 10), field(3, 5), field(5, 3), field(7, call.id)]);
    const gen = field(1, Buffer.concat([field(4, usage), field(12, field(1, call.seconds ?? 0)), field(21, model)]));
    const timestamp = Buffer.concat([field(1, Math.floor(call.at / 1000)), field(2, (call.at % 1000) * 1e6)]);
    const step = Buffer.concat([field(1, timestamp), field(9, field(7, call.id))]);
    db.prepare("INSERT INTO gen_metadata VALUES(?,?)").run(i, gen);
    db.prepare("INSERT INTO steps VALUES(?,?)").run(i, step);
  }
  if (!wal) db.close();
  return db;
}

function titles(root: string, rows: Array<[string, string, string | null]>) {
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, parent_conversation_id TEXT)");
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)");
  for (const row of rows) insert.run(...row);
  db.close();
}

test("stats RPC data: legacy slots, explicit turn emails, IDE history and parent chains share request-level identities", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli, ide], reader, history, attribution, file } = fixture(t);
  const first = now - 8 * hour, sw = now - 4 * hour;
  history.record("default", a, first);
  history.record("default", b, sw);
  history.record(profile, a, sw);
  json(attribution, {
    [id(1)]: "default", [id(3)]: [{ accountId: profile, since: 0 }],
    [id(4)]: { spans: [{ accountId: "default", since: 0 }], watermark: -1 },
    [id(5)]: "a00000001", __labels: { a00000001: "Spare" },
  });
  database(cli!, id(1), [{ id: "old", at: first - 1000 }, { id: "first", at: first }, { id: "second", at: sw }]);
  database(ide!, id(2), [{ id: "outside1", at: first + hour }, { id: "outside2", at: sw + hour }]);
  database(cli!, id(3), [{ id: "isolated", at: sw + hour }]);
  database(cli!, id(4), [{ id: "child", at: sw + hour }]);
  database(ide!, id(5), [{ id: "unknown-slot", at: sw }]);
  database(cli!, id(6), [{ id: "explicit", at: sw + hour }]);
  titles(cli!, [[id(4), "Worker", id(6)], [id(6), "Parent", null]]);
  titles(ide!, [[id(2), "IDE conversation", null]]);
  reader.recordConversationAccount(id(6), "default", sw - 1000, "System", a.toUpperCase());
  const stats = usageStatsRpc.output.parse(await reader.summary({ range: "24h" }));
  assert.equal(stats.totals.requests, 9);
  assert.deepEqual(Object.fromEntries(stats.accounts.map(v => [v.accountId, v.requests])), { [a]: 5, [b]: 2, [unknown]: 1, a00000001: 1 });
  assert.equal(stats.availableAccounts.some(item => item.accountId === "default" || item.accountId === profile), false);
  assert.deepEqual(stats.topConversations.find(c => c.conversationId === id(2))?.accountIds, [a, b]);
  assert.equal(stats.topConversations.find(c => c.conversationId === id(2))?.title, "IDE conversation");
  for (const [accountId, requests] of [[a, 5], [b, 2], [unknown, 1], ["a00000001", 1]] as const) {
    const sel = usageStatsRpc.input.parse({ accountId, range: "24h" });
    const sum = await reader.summary(sel);
    const daily = await reader.daily(usageDailyRpc.input.parse({ accountId }));
    assert.equal(sum.totals.requests, requests);
    assert.equal(daily.days.reduce((n, d) => n + d.requests, 0), requests);
    assert.deepEqual(sum.accounts, stats.accounts);
    assert.equal(sum.accounts.find(row => row.accountId === accountId)?.requests, sum.totals.requests);
    assert.ok(sum.topConversations.every(conv => conv.accountIds.every(id => id === accountId)));
    assert.deepEqual(sum.availableAccounts, stats.availableAccounts);
  }
  const worker = await reader.summary({ range: "24h", accountId: a, scope: "subagent" });
  assert.equal(worker.totals.requests, 1);
  const other = await reader.summary({ range: "24h", accountId: b, scope: "subagent" });
  assert.equal(other.totals.requests, 0);
  assert.deepEqual(other.accounts.map(row => [row.accountId, row.requests]), [[a, 1]]);
  assert.deepEqual((await reader.conversationDetail(id(1))).requests.map(r => r.accountId), [unknown, a, b]);
  assert.equal((await reader.conversationDetail(id(4))).requests[0]?.accountId, a);
  reader.dispose();
  const saved = JSON.parse(fs.readFileSync(attribution, "utf8"));
  assert.deepEqual(saved[id(6)].spans, [{ accountId: "default", since: sw - 1000, email: a }]);
  assert.equal(saved.__labels.a00000001, "Spare");
  assert.equal(fs.statSync(attribution).mode & 0o777, 0o600);
  const restarted = new UsageStatsReader(() => attribution, { history: new AccountHistory(file, []), roots: [cli!, ide!] });
  assert.deepEqual((await restarted.conversationDetail(id(2))).requests.map(r => r.accountId), [a, b]);
  restarted.dispose();
});

test("weekly RPCs: inactive quota cache, completion-time bins, strict identity/calendar/audit and duplicate IDE/CLI calls", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli, ide], history, reader } = fixture(t);
  const quotaA = snapshot([quotaGroup("Gemini", now - 5 * hour), quotaGroup("Claude / GPT", now - 2 * hour)]);
  const quotaB = snapshot([quotaGroup("Gemini", now - hour)]);
  history.record("default", a, now - 8 * hour, quotaA);
  history.record("default", b, now - 90 * 60_000, quotaB);
  history.record(profile, a, now - 7 * hour);
  const cross = { id: "cross", at: now - 5 * hour - 1000, seconds: 1 };
  database(cli!, id(1), [cross, { id: "claude-before", model: "Claude", at: now - 3 * hour },
    { id: "claude-in", model: "Claude", at: now - 2 * hour }]);
  database(ide!, id(1), [cross, { id: "b", at: now - 1000 }]);
  database(ide!, id(2), [{ id: "profile", at: now - 2000 }]);
  reader.recordConversationAccount(id(2), profile, now - hour, "Profile", a);
  const sum = await reader.summary({ range: "weekly", accountId: a });
  assert.equal(sum.weeklyWindow?.windowStart, now - 5 * hour);
  assert.equal(sum.weeklyWindow?.accountId, a);
  assert.equal(sum.totals.requests, 3);
  assert.deepEqual(sum.accounts.map(row => [row.accountId, row.requests]), [[a, 3], [b, 1]]);
  assert.equal(sum.bins[0]?.requests, 1);
  assert.equal(sum.bins.reduce((n, bin) => n + bin.requests, 0), 3);
  assert.equal(sum.bins.at(-1)?.end, now);
  const detail = conversationUsageDetailRpc.output.parse(await reader.conversationDetail(id(1), undefined, {}, { accountId: a, range: "weekly" }));
  assert.deepEqual(detail.requests.map(row => row.timestamp), [cross.at, now - 2 * hour]);
  assert.ok(detail.requests.every(row => row.accountLabel === a));
  const csv = buildConversationCsv(detail.requests).split("\n");
  assert.equal(csv[0]?.split(",").at(-1), "account_email");
  assert.equal(csv.length, 3);
  assert.ok(csv.slice(1).every(line => line.split(",").at(-1) === a && line.split(",")[3] === a));
  const all = await reader.summary({ range: "weekly" });
  assert.equal(all.weeklyWindow?.accountId, b);
  assert.equal(all.weeklyWindow?.windowStart, now - hour);
  assert.equal(all.totals.requests, 2);
  const onlyB = await reader.summary({ range: "weekly", accountId: b });
  assert.equal(onlyB.totals.requests, 1);
  assert.deepEqual(onlyB.accounts, all.accounts);
  assert.deepEqual(Object.fromEntries(onlyB.accounts.map(row => [row.accountId, row.requests])), { [a]: 1, [b]: 1 });
  const gemini = await reader.summary({ range: "weekly", accountId: a, model: "Gemini Carbon" });
  assert.deepEqual(gemini.accounts.map(row => [row.accountId, row.requests]), [[a, 2], [b, 1]]);
  assert.equal(gemini.totals.requests, 2);
  assert.equal((await reader.conversationDetail(id(1))).requests.length, 4);
  const cost = await reader.conversationCost(id(1));
  assert.equal(cost!.pricedRequests + cost!.unpricedRequests, 4);
  const unavailable = await reader.summary({ range: "weekly", accountId: unknown });
  assert.equal(unavailable.weeklyWindow?.status, "unavailable");
  assert.equal(unavailable.totals.requests, 0);
});

test("quota date labels follow the daemon timezone and a configured profile can anchor All without a system login", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  assert.match(quotaDateTime(Date.UTC(2026, 11, 7, 0, 14), "zh-CN", "America/New_York", true), /2026\/12\/06.*19:14/);
  const { history, attribution, roots } = fixture(t);
  history.record(profile, a, now - hour, snapshot([quotaGroup("Gemini", now - 2 * hour)]));
  const reader = new UsageStatsReader(() => attribution, { history, roots, currentAccounts: () => ({ activeEmail: null, quotaEmail: a }) });
  try {
    const all = await reader.summary({ range: "weekly" });
    assert.equal(all.activeEmail, null);
    assert.equal(all.weeklyWindow?.accountId, a);
    assert.equal(all.weeklyWindow?.windowStart, now - 2 * hour);
  } finally { reader.dispose(); }
});

test("stats reader sees committed WAL requests without changing input databases or creating sidecars", async t => {
  const { roots: [cli], reader } = fixture(t);
  const db = database(cli!, id(1), [{ id: "pending-checkpoint", at: Date.now() - hour }], true);
  try {
    const dir = path.join(cli!, "conversations");
    const stamps = () => fs.readdirSync(dir).sort().map(name => [name, fs.statSync(path.join(dir, name)).mtimeMs]);
    const before = stamps();
    assert.equal((await reader.summary({ range: "24h" })).totals.requests, 1);
    assert.deepEqual(stamps(), before);
  } finally { db.close(); }
});

test("stored turn identities survive compaction and a swarm worker inherits through an archived intermediate parent", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { history, reader, roots: [cli], attribution } = fixture(t);
  const first = now - 6 * hour, second = now - 4 * hour;
  history.record("default", b, first);
  const swarm = path.join(cli!, "brain", id(2), ".system_generated", "swarm");
  fs.mkdirSync(swarm, { recursive: true });
  json(path.join(swarm, "members.json"), { members: [{ name: "worker", conversation_id: id(3), state: "DONE" }] });
  titles(cli!, [[id(2), "Archived parent", id(1)]]);
  database(cli!, id(3), [{ id: "a", at: first + hour }, { id: "b", at: second + 1000 }]);
  reader.recordConversationAccount(id(1), "default", first, "Main", a);
  reader.recordConversationAccount(id(1), "default", second, "Main", b);
  reader.recordConversationAccount(id(1), "default", second + hour, "Main", b);
  reader.recordConversationAccount(id(1), "default", now - hour, "Main", a);
  assert.deepEqual((await reader.conversationDetail(id(3))).requests.map(r => r.accountId), [a, b]);
  assert.equal((await reader.summary({ range: "24h", scope: "subagent", accountId: a })).totals.requests, 1);
  reader.dispose();
  const stored = JSON.parse(fs.readFileSync(attribution, "utf8"));
  assert.deepEqual(stored[id(1)].spans.map((s: { email: string }) => s.email), [a, b, a]);
});

test("unidentified profile history moves onto its email as soon as observed; inferred ancient system turns stay revisable", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { history, reader, roots: [cli] } = fixture(t);
  const first = now - 5 * hour;
  history.record("default", a, first);
  reader.recordConversationAccount(id(1), "default", first - hour, "Main");
  reader.recordConversationAccount(id(2), profile, first, "Work");
  database(cli!, id(1), [{ id: "early", at: first - hour }, { id: "system", at: first + hour }]);
  database(cli!, id(2), [{ id: "profile", at: first + hour }]);
  assert.deepEqual((await reader.conversationDetail(id(1))).requests.map(r => r.accountId), [a, a]);
  assert.equal((await reader.conversationDetail(id(2))).requests[0]?.accountId, profile);
  history.record(profile, a, now - hour);
  history.record("default", b, now);
  const summary = await reader.summary({ range: "24h" });
  assert.equal(summary.accounts.find(row => row.accountId === a)?.requests, 2);
  assert.equal(summary.accounts.some(row => row.accountId === profile), false);
  assert.deepEqual((await reader.conversationDetail(id(1))).requests.map(r => r.accountId), [unknown, a]);
});

test("the first turn's delivery tolerance never assigns a later email to the request immediately before a switch", async t => {
  const { history, reader, roots: [cli] } = fixture(t);
  history.record("default", a, now - hour);
  history.record("default", b, now);
  reader.recordConversationAccount(id(1), "default", now, "Main", b);
  database(cli!, id(1), [{ id: "before", at: now - 1 }, { id: "after", at: now }]);
  assert.deepEqual((await reader.conversationDetail(id(1))).requests.map(row => row.accountId), [a, b]);
});

test("a profile email recovered from a different conversation resolves legacy slot-only turns with no account cache", async t => {
  const { reader, attribution, roots: [cli] } = fixture(t);
  json(attribution, { [id(1)]: profile, [id(2)]: { spans: [{ accountId: profile, email: a.toUpperCase(), since: now }], watermark: -1 } });
  database(cli!, id(1), [{ id: "legacy", at: now - hour }]);
  assert.equal((await reader.conversationDetail(id(1))).requests[0]?.accountId, a);
});

test("account service samples the live login at turn/refresh time independently of the quota probe", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { dir, history } = fixture(t);
  const old = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  let current = a;
  const service = new AccountService(history, new ActiveEmailReader(async () => current));
  try {
    await service.syncUsageIdentity();
    current = b;
    t.mock.timers.tick(4000);
    await service.syncUsageIdentity();
    assert.equal(history.emailAt(now), a);
    assert.equal(history.emailAt(now + 4000), b);
    assert.equal(history.emailAt(now - 1), null);
    assert.equal(history.quotaFor(b), null);
  } finally {
    await service.dispose();
    if (old === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = old;
  }
});

test("normal AccountService quota probes bind snapshots to the invocation email across a live switch", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { dir, history } = fixture(t);
  const old = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  let current = a;
  const service = new AccountService(history, new ActiveEmailReader(async () => current));
  try {
    const agy = path.join(dir, "fake-agy.mjs");
    const sample = path.join(dir, "sample.json");
    fs.writeFileSync(agy, `#!${process.execPath}
import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }
const {email, reset} = JSON.parse(fs.readFileSync(new URL("sample.json", import.meta.url)));
fs.appendFileSync(process.argv[process.argv.indexOf("--log-file") + 1], "authenticated successfully as " + email + "\\n");
const buckets = [{id:"gemini-weekly",name:"Weekly",window:"weekly",remaining_fraction:0.5,reset_time:reset}];
console.log(JSON.stringify({status:"SUCCESS",command:{name:"usage",data:{groups:[{name:"Gemini",buckets}]}}}));
`, { mode: 0o700 });
    json(path.join(dir, "config.json"), { agents: { providers: { antigravity: { command: [agy] } } } });
    const firstReset = new Date(now + hour).toISOString(), secondReset = new Date(now + 2 * hour).toISOString();
    json(sample, { email: a.toUpperCase(), reset: firstReset });
    await service.init();
    await service.refreshOne("default", { skipPlan: true });
    assert.equal(history.quotaFor(a)?.quota[0]?.buckets[0]?.resetTime, firstReset);
    t.mock.timers.tick(4000);
    current = b;
    await service.syncUsageIdentity();
    assert.equal(history.quotaFor(b), null);
    json(sample, { email: b, reset: secondReset });
    await service.refreshOne("default", { skipPlan: true });
    assert.equal(service.store.readonlyData().systemEmail, b);
    assert.equal(history.quotaFor(a)?.quota[0]?.buckets[0]?.resetTime, firstReset);
    assert.equal(history.quotaFor(b)?.quota[0]?.buckets[0]?.resetTime, secondReset);
  } finally {
    await service.dispose();
    if (old === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = old;
  }
});

type SizedCall = { id: string; at: number; model?: string; seconds?: number; input: number; cached?: number; output: number };
function sizedDatabase(root: string, conversation: string, calls: SizedCall[]) {
  const file = path.join(root, "conversations", conversation + ".db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)");
  for (const [i, call] of calls.entries()) {
    const model = call.model ?? "Gemini 4 Carbon";
    const usage = Buffer.concat([
      field(2, call.input),
      field(3, call.output),
      field(5, call.cached ?? 0),
      field(7, call.id),
    ]);
    const gen = field(1, Buffer.concat([field(4, usage), field(12, field(1, call.seconds ?? 0)), field(21, model)]));
    const timestamp = Buffer.concat([field(1, Math.floor(call.at / 1000)), field(2, (call.at % 1000) * 1e6)]);
    const step = Buffer.concat([field(1, timestamp), field(9, field(7, call.id))]);
    db.prepare("INSERT INTO gen_metadata VALUES(?,?)").run(i, gen);
    db.prepare("INSERT INTO steps VALUES(?,?)").run(i, step);
  }
  db.close();
}

test("weekly capacity estimate: merges CLI and IDE origins, deduplicates shared calls, and aligns slope to checkedAt", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli, ide], history, reader } = fixture(t);
  const cycleStart = now - 6 * hour;
  const observedAt = now - 30 * 60_000;
  // On 2026-12-06, Gemini 4 Carbon is $4/1M input and $20/1M output => (250k * 4 + 50k * 20) / 1e6 = $2.00 per call, 300k tokens.
  history.record("default", a, cycleStart - hour, snapshot([quotaGroup("Gemini", cycleStart, 0.9)], observedAt));

  // 2 CLI calls ($4) + 2 IDE calls ($4) before observedAt, plus 1 duplicate shared responseId and 1 post-observedAt CLI call ($2).
  const shared = { id: "shared-call", at: cycleStart + hour, input: 250_000, output: 50_000 };
  sizedDatabase(cli!, id(101), [
    shared,
    { id: "cli-2", at: cycleStart + 2 * hour, input: 250_000, output: 50_000 },
    { id: "after-probe", at: observedAt + 5 * 60_000, input: 250_000, output: 50_000 },
  ]);
  sizedDatabase(ide!, id(101), [
    shared,
    { id: "ide-1", at: cycleStart + 3 * hour, input: 250_000, output: 50_000 },
    { id: "ide-2", at: cycleStart + 4 * hour, input: 250_000, output: 50_000 },
  ]);

  const stats = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a }));
  assert.equal(stats.weeklyEstimates.length, 1);
  const est = stats.weeklyEstimates[0]!;
  assert.equal(est.pool, "gemini");
  assert.equal(est.source, "current");
  assert.equal(est.confidence, "low");
  assert.equal(est.observedAt, observedAt);
  assert.equal(est.remainingFraction, 0.9);
  assert.equal(est.sampledRequests, 4);
  assert.ok(Math.abs(est.sampledCostUsd - 8) < 1e-6);
  assert.ok(Math.abs(est.sampledFractionDelta - 0.1) < 1e-6);
  // $8 across 10% => $80 total limit, $72 remaining; post-probe $2 call must NOT inflate the slope.
  assert.ok(Math.abs((est.estimatedLimitUsd ?? 0) - 80) < 1e-6);
  assert.ok(Math.abs((est.remainingUsd ?? 0) - 72) < 1e-6);
  assert.equal(est.estimatedLimitTokens, 12_000_000);
  assert.equal(est.remainingTokens, 10_800_000);
  // Live origins include the post-probe CLI call (3 CLI calls = $6, 2 IDE calls = $4).
  assert.deepEqual(est.origins.cli, { requests: 3, tokens: 900_000, costUsd: 6 });
  assert.deepEqual(est.origins.ide, { requests: 2, tokens: 600_000, costUsd: 4 });
  assert.deepEqual(stats.accountWeeklyEstimates[a], stats.weeklyEstimates);
});

test("weekly capacity estimate: telescopes pre-auth hold and refund oscillations inside active macro-runs", () => {
  const cycleStart = now - 2 * hour;
  const resetAt = cycleStart + week;
  const points = [
    { at: cycleStart + 10 * 60_000, remainingFraction: 0.85 }, // hold drops 15%
    { at: cycleStart + 12 * 60_000, remainingFraction: 0.92 }, // refund +7%
    { at: cycleStart + 14 * 60_000, remainingFraction: 0.80 }, // hold drops 12%
    { at: cycleStart + 16 * 60_000, remainingFraction: 0.88 }, // refund +8%
    { at: cycleStart + 18 * 60_000, remainingFraction: 0.85 }, // net drop = 15% (1.00 -> 0.85)
  ];
  const calls = [
    { at: cycleStart + 9 * 60_000, generationSeconds: 60, modelText: "Gemini 4 Carbon", input: 500_000, cached: 0, output: 100_000, cost: 4, origin: "cli" as const },
    { at: cycleStart + 13 * 60_000, generationSeconds: 60, modelText: "Gemini 4 Carbon", input: 500_000, cached: 0, output: 100_000, cost: 4, origin: "ide" as const },
    { at: cycleStart + 17 * 60_000, generationSeconds: 30, modelText: "Gemini 4 Carbon", input: 500_000, cached: 0, output: 100_000, cost: 4, origin: "cli" as const },
  ];
  const estimates = estimateWeeklyPools(
    a,
    snapshot([quotaGroup("Gemini", cycleStart, 0.85)], cycleStart + 18 * 60_000),
    [{ email: a, bucketId: "gemini-weekly", window: "weekly", resetAt, plan: "Test plan", points }],
    calls,
    now,
  );
  assert.equal(estimates.length, 1);
  const est = estimates[0]!;
  assert.equal(est.source, "current");
  assert.equal(est.excludedExternalFraction, 0);
  // Telescoped net drop is exactly 0.15 (not 0.15 + 0.12 + 0.03 = 0.30).
  assert.ok(Math.abs(est.sampledFractionDelta - 0.15) < 1e-6);
  assert.ok(Math.abs((est.estimatedLimitUsd ?? 0) - 80) < 1e-6);
  assert.ok(Math.abs((est.remainingUsd ?? 0) - 68) < 1e-6);
});

test("weekly capacity estimate: excludes silent cross-device external drops before local usage", () => {
  const cycleStart = now - 6 * hour;
  const resetAt = cycleStart + week;
  // First 2h silent on this machine while another device consumes 20%; next 2h local machine consumes 10% for $12.
  const points = [
    { at: cycleStart + 2 * hour, remainingFraction: 0.80 },
    { at: cycleStart + 4 * hour, remainingFraction: 0.70 },
  ];
  const calls = [
    { at: cycleStart + 2.5 * hour, generationSeconds: 10, modelText: "Gemini 4 Carbon", input: 500_000, cached: 0, output: 100_000, cost: 4, origin: "cli" as const },
    { at: cycleStart + 3 * hour, generationSeconds: 10, modelText: "Gemini 4 Carbon", input: 500_000, cached: 0, output: 100_000, cost: 4, origin: "cli" as const },
    { at: cycleStart + 3.5 * hour, generationSeconds: 10, modelText: "Gemini 4 Carbon", input: 500_000, cached: 0, output: 100_000, cost: 4, origin: "ide" as const },
  ];
  const estimates = estimateWeeklyPools(
    a,
    snapshot([quotaGroup("Gemini", cycleStart, 0.70)], cycleStart + 4 * hour),
    [{ email: a, bucketId: "gemini-weekly", window: "weekly", resetAt, plan: "Test plan", points }],
    calls,
    now,
  );
  const est = estimates[0]!;
  assert.equal(est.source, "current");
  assert.ok(Math.abs(est.excludedExternalFraction - 0.20) < 1e-6);
  assert.ok(Math.abs(est.sampledFractionDelta - 0.10) < 1e-6);
  // $12 / 0.10 = $120 (not $12 / 0.30 = $40).
  assert.ok(Math.abs((est.estimatedLimitUsd ?? 0) - 120) < 1e-6);
  assert.ok(Math.abs((est.remainingUsd ?? 0) - 84) < 1e-6);
});

test("weekly capacity estimate: filter invariance, historical fallback with current pricing, plan isolation and unpriced block", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli, ide], history, reader } = fixture(t);
  const prevStart = now - 9 * 24 * hour; // 2026-11-27 (before 2026-12-01 rate increase for Gemini 4 Carbon)
  const currStart = now - 2 * hour;

  // Record a historical cycle (8 calls across 10% drop) on Google AI Pro.
  history.record("default", a, prevStart - hour, {
    quota: [quotaGroup("Gemini", prevStart, 0.90)],
    checkedAt: prevStart + 4 * hour,
    plan: "Google AI Pro",
  });
  const histCalls: SizedCall[] = Array.from({ length: 8 }, (_, idx) => ({
    id: `hist-${idx}`,
    at: prevStart + (idx + 1) * 20 * 60_000,
    input: 250_000,
    output: 50_000,
  }));
  sizedDatabase(cli!, id(201), histCalls);

  // Current cycle just reset (0.998 remaining => 0.2% drop, below 1% threshold), with 1 live subagent call on IDE.
  history.record("default", a, currStart, {
    quota: [quotaGroup("Gemini", currStart, 0.998)],
    checkedAt: now - 5 * 60_000,
    plan: "Google AI Pro",
  });
  sizedDatabase(ide!, id(202), [
    { id: "live-1", at: currStart + 30 * 60_000, input: 100_000, output: 10_000 },
  ]);
  titles(ide!, [[id(202), "Child worker", id(201)]]);

  const weeklyAll = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a }));
  const weeklySub = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a, scope: "subagent" }));
  const weeklyModel = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a, model: "Claude Opus 5.5" }));
  const range24h = usageStatsRpc.output.parse(await reader.summary({ range: "24h", accountId: a }));

  assert.deepEqual(weeklySub.weeklyEstimates, weeklyAll.weeklyEstimates);
  assert.deepEqual(weeklyModel.weeklyEstimates, weeklyAll.weeklyEstimates);
  assert.deepEqual(range24h.accountWeeklyEstimates[a], weeklyAll.accountWeeklyEstimates[a]);
  assert.deepEqual(range24h.weeklyEstimates, []);

  const est = weeklyAll.weeklyEstimates[0]!;
  assert.equal(est.source, "historical");
  assert.equal(est.confidence, "medium");
  // Each historical call is $2 at current 2026-12-06 rates ($1 at Nov 27 rates); 8 * $2 / 0.10 = $160.
  assert.ok(Math.abs((est.estimatedLimitUsd ?? 0) - 160) < 1e-6);
  assert.ok(Math.abs((est.remainingUsd ?? 0) - 160 * 0.998) < 1e-6);
  // Live mix ratio: 110k tokens / $0.60 => $160 * (110_000 / 0.6) = 29_333_333 tokens.
  assert.equal(est.estimatedLimitTokens, Math.round(160 * (110_000 / 0.6)));

  // Plan upgrade (Pro -> Ultra) must NOT reuse Pro historical capacity.
  history.record("default", a, now - 60_000, {
    quota: [quotaGroup("Gemini", currStart, 0.998)],
    checkedAt: now - 60_000,
    plan: "Google AI Ultra",
  });
  const upgraded = await reader.summary({ range: "weekly", accountId: a });
  assert.equal(upgraded.weeklyEstimates[0]?.source, "none");
  assert.equal(upgraded.weeklyEstimates[0]?.confidence, "insufficient");
  assert.equal(upgraded.weeklyEstimates[0]?.estimatedLimitUsd, null);

  // Unpriced calls exceeding 20% in current cycle block estimation and suppress historical fallback.
  const blocked = estimateWeeklyPools(
    a,
    { quota: [quotaGroup("Gemini", currStart, 0.90)], checkedAt: now - 10_000, plan: "Google AI Pro" },
    [
      { email: a, bucketId: "gemini-weekly", window: "weekly", resetAt: prevStart + week, plan: "Google AI Pro", points: [{ at: prevStart + 4 * hour, remainingFraction: 0.90 }] },
      { email: a, bucketId: "gemini-weekly", window: "weekly", resetAt: currStart + week, plan: "Google AI Pro", points: [{ at: now - 10_000, remainingFraction: 0.90 }] },
    ],
    [
      ...histCalls.map(c => ({ at: c.at, generationSeconds: 0, modelText: "Gemini 4 Carbon", input: c.input, cached: 0, output: c.output, cost: 2, origin: "cli" as const })),
      { at: currStart + 10 * 60_000, generationSeconds: 0, modelText: "Gemini 4 Carbon", input: 100_000, cached: 0, output: 10_000, cost: 0.6, origin: "cli" as const },
      { at: currStart + 20 * 60_000, generationSeconds: 0, modelText: "Gemini Mystery Unpriced", input: 100_000, cached: 0, output: 10_000, cost: null, origin: "cli" as const },
      { at: currStart + 30 * 60_000, generationSeconds: 0, modelText: "Gemini Mystery Unpriced", input: 100_000, cached: 0, output: 10_000, cost: null, origin: "cli" as const },
    ],
    now,
  );
  assert.equal(blocked[0]?.blockedByUnpriced, true);
  assert.equal(blocked[0]?.source, "none");
  assert.equal(blocked[0]?.estimatedLimitUsd, null);
});

test("AccountHistory: persists compacted checkpoints across restarts and merges read-only Powertools checkpoints without writing", t => {
  const { external: [cliExt], history, file } = fixture(t);
  const resetAt = now + 2 * hour;
  const samplesFile = path.join(cliExt!, "quota-samples.json");
  const accountsFile = path.join(cliExt!, "accounts.json");

  // External read-only merge must not create local account-timeline.json.
  json(accountsFile, {
    accounts: [{
      id: "ext-a",
      email: a,
      syncedAtMs: now - 2 * hour,
      tier: { name: "Google AI Pro" },
      groups: [
        { displayName: "Gemini", buckets: [{ bucketId: "gemini-weekly", remainingFraction: 0.90, resetTimeMs: resetAt }] },
      ],
    }],
  });
  json(samplesFile, [
    {
      id: `${a}::gemini-weekly`,
      active: true,
      lastAt: now - 10 * 60_000,
      resetTimeMs: resetAt,
      checkpoints: [
        { atMs: now - hour, fraction: 0.85 },
        { atMs: now - 10 * 60_000, fraction: 0.72 },
      ],
    },
    {
      id: `${a}::gemini-weekly`,
      active: false,
      lastAt: now - 8 * 24 * hour,
      resetTimeMs: now - 7 * 24 * hour,
      checkpoints: [
        { atMs: now - 8 * 24 * hour, fraction: 0.50 },
      ],
    },
  ]);

  history.refresh();
  assert.equal(fs.existsSync(file), false);
  const extQuota = history.quotaFor(a);
  assert.equal(extQuota?.checkedAt, now - 2 * hour);
  assert.equal(extQuota?.quota[0]?.buckets[0]?.remainingFraction, 0.72);
  const extCycles = history.weeklyCyclesFor(a);
  assert.equal(extCycles.length, 2);
  assert.deepEqual(
    extCycles.find(c => c.resetAt === resetAt)?.points,
    [
      { at: now - 2 * hour, remainingFraction: 0.90 },
      { at: now - hour, remainingFraction: 0.85 },
      { at: now - 10 * 60_000, remainingFraction: 0.72 },
    ],
  );

  // Local record: flat plateau advances in place, out-of-order point inserts cleanly, local wins on timestamp tie, and survives restart.
  const t0 = now - 50 * 60_000;
  history.record("default", a, t0, { quota: [quotaGroup("Gemini", resetAt - week, 0.80)], checkedAt: t0, plan: "Google AI Pro" });
  history.record("default", a, t0 + 20 * 60_000, { quota: [quotaGroup("Gemini", resetAt - week, 0.80)], checkedAt: t0 + 20 * 60_000, plan: "Google AI Pro" });
  history.record("default", a, t0 + 35 * 60_000, { quota: [quotaGroup("Gemini", resetAt - week, 0.80)], checkedAt: t0 + 35 * 60_000, plan: "Google AI Pro" });
  // Local observation at the exact same timestamp as external checkpoint (now - 10m) overrides external fraction.
  history.record("default", a, now - 10 * 60_000, { quota: [quotaGroup("Gemini", resetAt - week, 0.75)], checkedAt: now - 10 * 60_000, plan: "Google AI Pro" });
  // Out-of-order insert before t0.
  history.record("default", a, t0 - 10 * 60_000, { quota: [quotaGroup("Gemini", resetAt - week, 0.88)], checkedAt: t0 - 10 * 60_000, plan: "Google AI Pro" });

  // Verify local-only persisted cycle compacts the 3-point plateau to 2 points and survives restart.
  const reloaded = new AccountHistory(file, []);
  reloaded.refresh();
  const localCycle = reloaded.weeklyCyclesFor(a).find(c => c.resetAt === resetAt);
  assert.deepEqual(localCycle?.points, [
    { at: t0 - 10 * 60_000, remainingFraction: 0.88 },
    { at: t0, remainingFraction: 0.80 },
    { at: t0 + 35 * 60_000, remainingFraction: 0.80 },
    { at: now - 10 * 60_000, remainingFraction: 0.75 },
  ]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // Merged view with external sources prefers local fraction (0.75) over external (0.72) on the shared timestamp.
  const mergedPoints = history.weeklyCyclesFor(a).find(c => c.resetAt === resetAt)?.points ?? [];
  assert.equal(mergedPoints.find(p => p.at === now - 10 * 60_000)?.remainingFraction, 0.75);
});

test("weekly capacity estimate: synthetic quotaFor checkedAt never injects newer sample fractions at older timestamps", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli], external: [cliExt], history, reader } = fixture(t);
  const cycleStart = now - 6 * hour;
  const resetAt = cycleStart + week;
  const t1 = cycleStart + hour;
  const t2 = cycleStart + 3 * hour;
  const t3 = cycleStart + 5 * hour;

  // accounts.json synced at t1 only carries an untouched 3p pool, so quotaFor(a).checkedAt stays at t1
  // while its synthesized gemini-weekly bucket receives t3's remainingFraction (0.72) from quota-samples.json.
  json(path.join(cliExt!, "accounts.json"), {
    accounts: [{
      id: "ext-a",
      email: a,
      syncedAtMs: t1,
      tier: { name: "Google AI Pro" },
      groups: [
        { displayName: "Claude and GPT", buckets: [{ bucketId: "3p-weekly", remainingFraction: 1, description: "", resetTimeMs: resetAt }] },
      ],
    }],
  });
  json(path.join(cliExt!, "quota-samples.json"), [{
    id: `${a}::gemini-weekly`,
    active: true,
    lastAt: t3,
    resetTimeMs: resetAt,
    checkpoints: [
      { atMs: t2, fraction: 0.90 },
      { atMs: t3, fraction: 0.72 },
    ],
  }]);

  // Local calls occur strictly between t2 and t3 (3 * $6 = $18 across 18% drop => $100 weekly limit).
  // Each call: 750k input ($3) + 150k output ($3) = $6 on Gemini 4 Carbon (2026-12-06 rates).
  sizedDatabase(cli!, id(301), [
    { id: "syn-1", at: t2 + 20 * 60_000, input: 750_000, output: 150_000 },
    { id: "syn-2", at: t2 + 60 * 60_000, input: 750_000, output: 150_000 },
    { id: "syn-3", at: t2 + 100 * 60_000, input: 750_000, output: 150_000 },
  ]);

  history.refresh();
  assert.equal(history.quotaFor(a)?.checkedAt, t1);

  const stats = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a }));
  const gemini = stats.weeklyEstimates.find(e => e.pool === "gemini");
  assert.ok(gemini);
  assert.equal(gemini.observedAt, t3);
  assert.equal(gemini.remainingFraction, 0.72);
  // If t3's 0.72 were erroneously inserted at t1, [cycleStart, t1] would exclude 0.28 instead of the true 0.10 external gap.
  assert.ok(Math.abs(gemini.excludedExternalFraction - 0.10) < 1e-6);
  assert.ok(Math.abs(gemini.sampledFractionDelta - 0.18) < 1e-6);
  assert.ok(Math.abs((gemini.estimatedLimitUsd ?? 0) - 100) < 1e-6);
  assert.ok(Math.abs((gemini.remainingUsd ?? 0) - 72) < 1e-6);
});

test("AccountHistory: 5h buckets never evict recent weekly cycles needed for 21-day historical fallback", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli], history, reader, file } = fixture(t);
  const oldResetAt = now - 10 * 24 * hour;
  const oldStart = oldResetAt - week;
  const currStart = now - 2 * hour;

  // Record a qualifying weekly cycle that ended 10 days ago (within the 21-day lookback).
  history.record("default", a, oldStart - hour, {
    quota: [quotaGroup("Gemini", oldStart, 0.90)],
    checkedAt: oldStart + 4 * hour,
    plan: "Google AI Pro",
  });
  sizedDatabase(cli!, id(401), Array.from({ length: 8 }, (_, idx) => ({
    id: `old-hist-${idx}`,
    at: oldStart + (idx + 1) * 20 * 60_000,
    input: 250_000,
    output: 50_000,
  })));

  // Record >130 distinct 5h bucket resets falling in (oldResetAt, now], which would evict oldResetAt if 5h shared CYCLE_MAX_RECORDS.
  for (let i = 1; i <= 135; i += 1) {
    const reset5h = oldResetAt + i * hour;
    const checked5h = reset5h - 30 * 60_000;
    const shortGroup: QuotaGroup = {
      name: "Gemini",
      buckets: [{
        id: "gemini-5h",
        name: "5h",
        window: "5h",
        disabled: false,
        remainingFraction: 0.6,
        resetTime: new Date(reset5h).toISOString(),
      }],
    };
    history.record("default", a, checked5h, { quota: [shortGroup], checkedAt: checked5h, plan: "Google AI Pro" });
  }

  // Current weekly cycle just started (<1% drop), triggering historical fallback.
  history.record("default", a, now - 5 * 60_000, {
    quota: [quotaGroup("Gemini", currStart, 0.998)],
    checkedAt: now - 5 * 60_000,
    plan: "Google AI Pro",
  });

  // Verify both in-memory and reloaded history retain the 10-day-old weekly cycle and never stored 5h cycles.
  assert.ok(history.weeklyCyclesFor(a).some(c => c.resetAt === oldResetAt));
  const reloaded = new AccountHistory(file, []);
  reloaded.refresh();
  assert.ok(reloaded.weeklyCyclesFor(a).some(c => c.resetAt === oldResetAt));
  const persisted = JSON.parse(fs.readFileSync(file, "utf8")) as { cycles: Array<{ window: string }> };
  assert.ok(persisted.cycles.every(c => c.window === "weekly"));

  const stats = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a }));
  const gemini = stats.weeklyEstimates.find(e => e.pool === "gemini");
  assert.ok(gemini);
  assert.equal(gemini.source, "historical");
  assert.equal(gemini.confidence, "medium");
  assert.ok(Math.abs((gemini.estimatedLimitUsd ?? 0) - 160) < 1e-6);
});

test("weekly capacity estimate: historical fallback live token/USD ratio excludes unpriced calls", () => {
  const prevStart = now - 9 * 24 * hour;
  const prevResetAt = prevStart + week;
  const currStart = now - 2 * hour;
  const currResetAt = currStart + week;
  const observedAt = now - 20 * 60_000;

  // Historical cycle: 8 priced calls ($2 each = $16) across 10% drop => $160 limit.
  const histCalls = Array.from({ length: 8 }, (_, idx) => ({
    at: prevStart + (idx + 1) * 20 * 60_000,
    generationSeconds: 0,
    modelText: "Gemini 4 Carbon",
    input: 250_000,
    cached: 0,
    output: 50_000,
    cost: 2,
    origin: "cli" as const,
  }));

  // Current cycle: 1 priced call (110k tokens, $0.60) plus a huge unpriced call (6M tokens, cost: null) after observedAt.
  const currCalls = [
    {
      at: currStart + 30 * 60_000,
      generationSeconds: 0,
      modelText: "Gemini 4 Carbon",
      input: 100_000,
      cached: 0,
      output: 10_000,
      cost: 0.6,
      origin: "cli" as const,
    },
    {
      at: observedAt + 5 * 60_000,
      generationSeconds: 0,
      modelText: "Gemini Mystery Unpriced",
      input: 5_000_000,
      cached: 0,
      output: 1_000_000,
      cost: null,
      origin: "cli" as const,
    },
  ];

  const estimates = estimateWeeklyPools(
    a,
    { quota: [quotaGroup("Gemini", currStart, 0.998)], checkedAt: observedAt, plan: "Google AI Pro" },
    [
      { email: a, bucketId: "gemini-weekly", window: "weekly", resetAt: prevResetAt, plan: "Google AI Pro", points: [{ at: prevStart + 4 * hour, remainingFraction: 0.90 }] },
      { email: a, bucketId: "gemini-weekly", window: "weekly", resetAt: currResetAt, plan: "Google AI Pro", points: [{ at: observedAt, remainingFraction: 0.998 }] },
    ],
    [...histCalls, ...currCalls],
    now,
  );

  const gemini = estimates[0]!;
  assert.equal(gemini.source, "historical");
  assert.ok(Math.abs((gemini.estimatedLimitUsd ?? 0) - 160) < 1e-6);
  // Live origins still display all requests and total tokens (including unpriced).
  assert.deepEqual(gemini.origins.cli, { requests: 2, tokens: 6_110_000, costUsd: 0.6 });
  // Token limit conversion must strictly use priced mix (110_000 / 0.6), NOT (6_110_000 / 0.6).
  assert.equal(gemini.estimatedLimitTokens, Math.round(160 * (110_000 / 0.6)));
  assert.equal(gemini.remainingTokens, Math.round(160 * (110_000 / 0.6) * 0.998));
});

function appendCall(db: DatabaseSync, idx: number, call: Call) {
  const model = call.model ?? "Gemini Carbon";
  const usage = Buffer.concat([field(2, 10), field(3, 5), field(5, 3), field(7, call.id)]);
  const gen = field(1, Buffer.concat([field(4, usage), field(12, field(1, call.seconds ?? 0)), field(21, model)]));
  const timestamp = Buffer.concat([field(1, Math.floor(call.at / 1000)), field(2, (call.at % 1000) * 1e6)]);
  const step = Buffer.concat([field(1, timestamp), field(9, field(7, call.id))]);
  db.prepare("INSERT INTO gen_metadata VALUES(?,?)").run(idx, gen);
  db.prepare("INSERT INTO steps VALUES(?,?)").run(idx, step);
}

test("WAL snapshot retries boundedly on concurrent writes or checkpoint ENOENT, and keeps cached stats silently when persistently busy", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli], reader } = fixture(t);
  const db = database(cli!, id(501), [{ id: "wal-initial", at: now - hour }], true);
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
  });

  const errors: unknown[][] = [];
  const warns: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });

  const realCopyFile = fsp.copyFile.bind(fsp);
  let injectedAppend = false;
  let walCopies = 0;
  let nextIdx = 1;
  const copyMock = t.mock.method(fsp, "copyFile", async (src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
    await realCopyFile(src, dest, mode);
    if (String(src).endsWith("-wal")) {
      walCopies += 1;
      if (!injectedAppend) {
        injectedAppend = true;
        // Mutate the live WAL right inside the first snapshot window to force a bounded retry.
        appendCall(db, nextIdx++, { id: "wal-concurrent", at: now - 30 * 60_000 });
      }
    }
  });

  const first = await reader.summary({ range: "24h" });
  assert.equal(first.totals.requests, 2);
  assert.equal(walCopies, 2);
  assert.deepEqual(errors, []);
  assert.deepEqual(warns, []);

  // Force persistent WAL writes across all 5 attempts; openUsageDatabase rejects with WalSnapshotBusyError.
  copyMock.mock.mockImplementation(async (src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
    await realCopyFile(src, dest, mode);
    if (String(src).endsWith("-wal")) {
      appendCall(db, nextIdx++, { id: `wal-busy-${nextIdx}`, at: now - 10 * 60_000 });
    }
  });
  const sqliteMod = await import("node:sqlite");
  const dbFile = path.join(cli!, "conversations", `${id(501)}.db`);
  await assert.rejects(() => openUsageDatabase(sqliteMod, dbFile), WalSnapshotBusyError);

  // With a primed cache, persistent WAL contention returns the previous cache silently (no error/warn).
  t.mock.timers.tick(6000);
  const cachedFallback = await reader.summary({ range: "24h" });
  assert.equal(cachedFallback.totals.requests, 2);
  assert.deepEqual(errors, []);
  assert.deepEqual(warns, []);

  // Without a prior cache, persistent WAL contention emits a single-line warning rather than console.error.
  const freshReader = new UsageStatsReader(() => path.join(cli!, "unused.json"), { roots: [cli!] });
  t.after(() => freshReader.dispose());
  const coldResult = await freshReader.summary({ range: "24h" });
  assert.equal(coldResult.totals.requests, 0);
  assert.deepEqual(errors, []);
  assert.equal(warns.length, 1);

  // Checkpoint deleting -wal mid-copy raises ENOENT; retry falls through to immutable=1 and succeeds.
  const db2 = database(cli!, id(502), [{ id: "wal-checkpoint-1", at: now - 20 * 60_000 }], true);
  let closedOnCopy = false;
  copyMock.mock.mockImplementation(async (src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
    if (!closedOnCopy && String(src).endsWith(`${id(502)}.db-wal`)) {
      closedOnCopy = true;
      db2.close();
    }
    await realCopyFile(src, dest, mode);
  });
  const reopened = await openUsageDatabase(sqliteMod, path.join(cli!, "conversations", `${id(502)}.db`));
  try {
    const row = reopened.db.prepare("SELECT COUNT(*) AS count FROM gen_metadata").get() as { count: number };
    assert.equal(row.count, 1);
    assert.equal(closedOnCopy, true);
  } finally {
    reopened.close();
  }
  assert.deepEqual(errors, []);
});

test("weekly capacity estimate: never falls back to external quota-samples.json historical cycles with unknown plan (plan: null)", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli], external: [cliExt], history, reader } = fixture(t);
  const prevStart = now - 9 * 24 * hour;
  const prevResetAt = prevStart + week;
  const currStart = now - 2 * hour;
  const currResetAt = currStart + week;
  const observedAt = now - 5 * 60_000;

  // External Powertools historical cycle has no plan metadata (plan: null) with 10% drop across 8 priced calls.
  json(path.join(cliExt!, "quota-samples.json"), [
    {
      id: `${a}::gemini-weekly`,
      active: false,
      lastAt: prevStart + 4 * hour,
      resetTimeMs: prevResetAt,
      checkpoints: [{ atMs: prevStart + 4 * hour, fraction: 0.90 }],
    },
  ]);
  const histCalls: SizedCall[] = Array.from({ length: 8 }, (_, idx) => ({
    id: `ext-hist-${idx}`,
    at: prevStart + (idx + 1) * 20 * 60_000,
    input: 250_000,
    output: 50_000,
  }));
  sizedDatabase(cli!, id(601), histCalls);

  // Current account is on Google AI Ultra and has only consumed 0.2% in the new cycle.
  history.record("default", a, observedAt, {
    quota: [quotaGroup("Gemini", currStart, 0.998)],
    checkedAt: observedAt,
    plan: "Google AI Ultra",
  });
  history.refresh();

  // Direct pure-function verification.
  const direct = estimateWeeklyPools(
    a,
    { quota: [quotaGroup("Gemini", currStart, 0.998)], checkedAt: observedAt, plan: "Google AI Ultra" },
    [
      { email: a, bucketId: "gemini-weekly", window: "weekly", resetAt: prevResetAt, plan: null, points: [{ at: prevStart + 4 * hour, remainingFraction: 0.90 }] },
      { email: a, bucketId: "gemini-weekly", window: "weekly", resetAt: currResetAt, plan: "Google AI Ultra", points: [{ at: observedAt, remainingFraction: 0.998 }] },
    ],
    histCalls.map(c => ({ at: c.at, generationSeconds: 0, modelText: "Gemini 4 Carbon", input: c.input, cached: 0, output: c.output, cost: 2, origin: "cli" as const })),
    now,
  );
  assert.equal(direct[0]?.source, "none");
  assert.equal(direct[0]?.confidence, "insufficient");
  assert.equal(direct[0]?.estimatedLimitUsd, null);

  // End-to-end UsageStatsReader verification with external quota-samples.json loaded via AccountHistory.
  const stats = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a }));
  const gemini = stats.weeklyEstimates.find(e => e.pool === "gemini");
  assert.ok(gemini);
  assert.equal(gemini.source, "none");
  assert.equal(gemini.confidence, "insufficient");
  assert.equal(gemini.estimatedLimitUsd, null);
});

test("weekly capacity estimate: synthesized quota snapshot never stamps an older cycle's plan onto a planless expired external cycle", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { roots: [cli], external: [cliExt], history, reader } = fixture(t);
  const oldResetAt = now - 12 * 24 * hour;
  const oldStart = oldResetAt - week;
  const oldCheckedAt = now - 16 * 24 * hour;
  const extResetAt = now - 2 * 24 * hour;
  const extCheckedAt = now - 3 * 24 * hour;

  // Local snapshot from an earlier cycle carries Google AI Pro.
  history.record("default", a, oldCheckedAt, {
    quota: [quotaGroup("Gemini", oldStart, 0.80)],
    checkedAt: oldCheckedAt,
    plan: "Google AI Pro",
  });

  // External quota-samples.json records a newer, now-expired cycle with no plan metadata (plan: null).
  json(path.join(cliExt!, "quota-samples.json"), [
    {
      id: `${a}::gemini-weekly`,
      active: true,
      lastAt: extCheckedAt,
      resetTimeMs: extResetAt,
      checkpoints: [{ atMs: extCheckedAt, fraction: 0.90 }],
    },
  ]);

  // 8 priced Gemini calls inside the external cycle window [extResetAt - week, extCheckedAt].
  sizedDatabase(cli!, id(602), Array.from({ length: 8 }, (_, idx) => ({
    id: `ext-expired-${idx}`,
    at: extCheckedAt - (8 - idx) * 20 * 60_000,
    input: 250_000,
    output: 50_000,
  })));

  history.refresh();
  const stats = usageStatsRpc.output.parse(await reader.summary({ range: "weekly", accountId: a }));
  const gemini = stats.weeklyEstimates.find(e => e.pool === "gemini");
  assert.ok(gemini);
  assert.equal(gemini.status, "expired");
  assert.equal(gemini.source, "none");
  assert.equal(gemini.confidence, "insufficient");
  assert.equal(gemini.estimatedLimitUsd, null);
});

test("shortDate formatting and calendar locale key parity", () => {
  const sample = new Date(2026, 11, 7, 12, 0, 0);
  const enDate = shortDate(sample, "en");
  const zhDate = shortDate(sample, "zh-CN");
  assert.match(enDate, /Dec\s+7,\s+2026/);
  assert.match(zhDate, /2026年12月7日/);

  const en = JSON.parse(fs.readFileSync(path.resolve("client/locales/en.json"), "utf8")) as { stats: { calendar: Record<string, string> } };
  const zh = JSON.parse(fs.readFileSync(path.resolve("client/locales/zh-CN.json"), "utf8")) as { stats: { calendar: Record<string, string> } };
  assert.deepEqual(Object.keys(en.stats.calendar).sort(), Object.keys(zh.stats.calendar).sort());
  assert.equal("totalYear" in en.stats.calendar, false);
  assert.equal("totalWeeks_one" in en.stats.calendar, false);
  assert.equal("totalWeeks_other" in en.stats.calendar, false);
});

test("server/agyRecords: skips non-checkpoint step_payload while decoding checkpoints and tool durations", () => {
  const encodeVarint = (value: number): Buffer => {
    const bytes: number[] = [];
    let v = Math.floor(value);
    do {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      bytes.push(b);
    } while (v > 0);
    return Buffer.from(bytes);
  };
  const encodeFieldVarint = (field: number, value: number): Buffer =>
    Buffer.concat([encodeVarint(field * 8), encodeVarint(value)]);
  const encodeFieldBytes = (field: number, payload: Buffer): Buffer =>
    Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(payload.length), payload]);
  const encodeTimestamp = (seconds: number): Buffer => encodeFieldVarint(1, seconds);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-records-audit-"));
  const dbPath = path.join(tmpDir, "conv.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        metadata BLOB,
        step_payload BLOB
      );
    `);

    const toolMeta = Buffer.concat([
      encodeFieldBytes(1, encodeTimestamp(1000)),
      encodeFieldBytes(8, encodeTimestamp(1012)),
    ]);
    // Large dummy payload on a GENERIC tool step: must be projected as NULL in SQL.
    const bigToolPayload = Buffer.alloc(128 * 1024, 0x41);
    db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      0,
      STEP_TYPE_GENERIC,
      5,
      toolMeta,
      bigToolPayload,
    );

    const ckptMeta = Buffer.concat([
      encodeFieldBytes(1, encodeTimestamp(2000)),
      encodeFieldBytes(
        9,
        Buffer.concat([
          encodeFieldVarint(2, 1500),
          encodeFieldVarint(3, 300),
          encodeFieldVarint(5, 8000),
          encodeFieldBytes(7, Buffer.from("req-ckpt-1", "utf8")),
          encodeFieldVarint(9, 100),
        ]),
      ),
    ]);
    const ckptPayload = encodeFieldBytes(
      30,
      encodeFieldBytes(5, Buffer.from("Compacted conversation summary", "utf8")),
    );
    db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      1,
      STEP_TYPE_CHECKPOINT,
      5,
      ckptMeta,
      ckptPayload,
    );

    const result = readStepRecordsIncremental(db);
    assert.equal(result.rebuilt, true);
    assert.equal(result.cache.toolSteps.get(0)?.durationSeconds, 12);
    const ckpt = result.cache.checkpoints.get(1);
    assert.ok(ckpt, "checkpoint record should be decoded");
    assert.equal(ckpt.isCompaction, true);
    assert.equal(ckpt.hasUsage, true);
    assert.equal(ckpt.input, 1500);
    assert.equal(ckpt.output, 300);
    assert.equal(ckpt.cached, 8000);
    assert.equal(ckpt.thinking, 100);
    assert.equal(ckpt.requestId, "req-ckpt-1");
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
