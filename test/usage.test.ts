import assert from "node:assert/strict";
import fs from "node:fs";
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
import { UsageStatsReader } from "../server/stats";
import { resolveWeeklyQuotaWindow, weeklyBillingTime } from "../server/weeklyQuota";
import { buildConversationCsv, quotaDateTime } from "../client/format";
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
