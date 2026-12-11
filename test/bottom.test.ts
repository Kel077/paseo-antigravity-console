import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import {
  buildDualChartLayout,
  computeSegment,
  computeSpeedBounds,
} from "../client/bottom/chartGeometry";
import {
  contextCategoryKey,
  getContextStatus,
  normalizeContextBreakdown,
  resolveContextPopoverSnapshot,
} from "../client/bottom/contextLogic";
import { computePopoverRect, isSheetLayout } from "../client/bottom/geometry";
import {
  classifyCacheStatus,
  formatDurationCompact,
  resolveSpeedPopoverSnapshot,
  speedVsAverage,
} from "../client/bottom/speedLogic";
import { focusConversationIdFromParams, openAccountsScreen } from "../client/bottom/navigation";
import { upper } from "../client/format";
import {
  ACCOUNTS_SCREEN_CONVERSATION_PARAM,
  type AgentTelemetry,
  type ContextUsage,
} from "../shared/contracts";
import {
  sampleContextUsage,
  sampleContextUsageCompacted,
  sampleTelemetry,
  sampleTelemetryEmpty,
} from "./fixtures/telemetry";

test("context status: label, tone, compaction state, and near-compaction threshold", () => {
  const normal = getContextStatus(sampleContextUsage, "en-US");
  assert.equal(normal.usedText, "232K");
  assert.equal(normal.pctText, "45%");
  assert.equal(normal.tone, "accent");
  assert.equal(normal.nearCompaction, false);
  assert.equal(normal.compacted, false);

  const atLimitThreshold: ContextUsage = {
    ...sampleContextUsage,
    used: 435_200, // 85% of 512,000
    size: 512_000,
    sizeSource: "limit",
  };
  const near = getContextStatus(atLimitThreshold, "en-US");
  assert.equal(near.tone, "danger");
  assert.equal(near.nearCompaction, true);
  assert.equal(near.pctText, "85%");

  const highWithoutLimit: ContextUsage = {
    ...sampleContextUsage,
    used: 900_000,
    size: 1_000_000,
    sizeSource: "agy",
  };
  const highAgy = getContextStatus(highWithoutLimit, "en-US");
  assert.equal(highAgy.tone, "danger");
  assert.equal(highAgy.nearCompaction, false);

  const warningBand: ContextUsage = {
    ...sampleContextUsage,
    used: 600_000,
    size: 1_000_000,
    sizeSource: "limit",
  };
  assert.equal(getContextStatus(warningBand, "en-US").tone, "warning");
  assert.equal(getContextStatus(warningBand, "en-US").nearCompaction, false);

  const compacted = getContextStatus(sampleContextUsageCompacted, "zh-CN");
  assert.equal(compacted.compacted, true);
  assert.equal(compacted.nearCompaction, false);
  assert.notEqual(compacted.tone, "danger");

  const compactedAtCeiling: ContextUsage = {
    ...sampleContextUsageCompacted,
    used: 512_000,
    size: 512_000,
    sizeSource: "limit",
  };
  const compactedFull = getContextStatus(compactedAtCeiling, "zh-CN");
  assert.equal(compactedFull.compacted, true);
  assert.equal(compactedFull.nearCompaction, false);
  assert.notEqual(compactedFull.tone, "danger");

  const noSize: ContextUsage = {
    ...sampleContextUsage,
    size: null,
    sizeSource: null,
  };
  const unknown = getContextStatus(noSize, "en-US");
  assert.equal(unknown.tone, "neutral");
  assert.equal(unknown.pctText, null);
  assert.equal(unknown.nearCompaction, false);
});

test("context breakdown: extracts acp_system_prompt, drops empty Unspecified, localizes labels", () => {
  const normalized = normalizeContextBreakdown(sampleTelemetry.context.breakdown!);
  assert.equal(normalized.some((item) => item.key === "unspecified"), false);

  const paseo = normalized.find((item) => item.isPaseoInjected);
  assert.ok(paseo);
  assert.equal(paseo.key, "paseoInjected");
  assert.equal(paseo.tokens, 3158);

  // Descending order by tokens
  for (let i = 1; i < normalized.length; i += 1) {
    assert.ok(normalized[i - 1]!.tokens >= normalized[i]!.tokens);
  }

  // Partial deduction leaves remaining Unspecified row
  const partial = normalizeContextBreakdown([
    {
      label: "Unspecified",
      tokens: 5000,
      children: [{ label: "acp_system_prompt", tokens: 3158 }],
    },
  ]);
  assert.equal(partial.length, 2);
  assert.equal(partial[0]!.key, "paseoInjected");
  assert.equal(partial[0]!.tokens, 3158);
  assert.equal(partial[1]!.key, "unspecified");
  assert.equal(partial[1]!.tokens, 1842);

  // Category label mappings + unknown passthrough
  assert.equal(contextCategoryKey("Chat Messages"), "chatMessages");
  assert.equal(contextCategoryKey("Tools"), "tools");
  assert.equal(contextCategoryKey("Mcp Tools"), "mcpTools");
  assert.equal(contextCategoryKey("MCP Tools"), "mcpTools");
  assert.equal(contextCategoryKey("Skills"), "skills");
  assert.equal(contextCategoryKey("Rules"), "rules");
  assert.equal(contextCategoryKey("System Prompt"), "systemPrompt");
  assert.equal(contextCategoryKey("Subagents"), "subagents");
  assert.equal(contextCategoryKey("Plugins"), "plugins");
  assert.equal(contextCategoryKey("Memories"), "memories");
  assert.equal(contextCategoryKey("Memory files"), "memories");
  assert.equal(contextCategoryKey("Unspecified"), "unspecified");
  assert.equal(contextCategoryKey("Custom Unknown"), null);
});

test("speed logic: cache freshness boundaries and speed-vs-average delta", () => {
  const endAt = sampleContextUsage.lastCall!.endAt;

  assert.deepEqual(classifyCacheStatus(endAt, endAt), { tier: "warm", tone: "success", ageSeconds: 0 });
  assert.deepEqual(classifyCacheStatus(endAt, endAt + 179_999), {
    tier: "warm",
    tone: "success",
    ageSeconds: 179.999,
  });
  assert.deepEqual(classifyCacheStatus(endAt, endAt + 180_000), {
    tier: "cooling",
    tone: "warning",
    ageSeconds: 180,
  });
  assert.deepEqual(classifyCacheStatus(endAt, endAt + 299_999), {
    tier: "cooling",
    tone: "warning",
    ageSeconds: 299.999,
  });
  assert.deepEqual(classifyCacheStatus(endAt, endAt + 300_000), {
    tier: "stale",
    tone: "neutral",
    ageSeconds: 300,
  });
  // Clock skew protection
  assert.deepEqual(classifyCacheStatus(endAt, endAt - 5000), {
    tier: "warm",
    tone: "success",
    ageSeconds: 0,
  });

  // Fixture comparison: 114.6 vs 122.2 -> 6% below avg
  assert.deepEqual(
    speedVsAverage(sampleContextUsage.lastCall!.tps, sampleTelemetry.averages.tps),
    { direction: "below", pct: 6, tone: "warning" },
  );
  assert.deepEqual(speedVsAverage(146.64, 122.2), { direction: "above", pct: 20, tone: "success" });
  assert.deepEqual(speedVsAverage(122.2, 122.2), { direction: "even", pct: 0, tone: "neutral" });
  assert.equal(speedVsAverage(null, 122.2), null);
  assert.equal(speedVsAverage(114.6, null), null);
  assert.equal(speedVsAverage(114.6, 0), null);

  assert.equal(formatDurationCompact(72, "zh-CN"), "1分12秒");
  assert.equal(formatDurationCompact(72, "en-US"), "1m 12s");
});

test("chart geometry: segment length, angle, single-point fallback, and dual-axis layout", () => {
  const horiz = computeSegment(0, 10, 100, 10, 2);
  assert.equal(horiz.length, 100);
  assert.equal(horiz.angleDeg, 0);
  assert.equal(horiz.mx, 50);
  assert.equal(horiz.my, 10);
  assert.equal(horiz.left, 0);
  assert.equal(horiz.top, 9);

  const diag = computeSegment(0, 0, 30, 40, 2);
  assert.equal(diag.length, 50);
  assert.ok(Math.abs(diag.angleDeg - (Math.atan2(40, 30) * 180) / Math.PI) < 1e-9);
  assert.equal(diag.mx, 15);
  assert.equal(diag.my, 20);

  // Single sample: only point, zero segments
  const single = buildDualChartLayout(sampleTelemetry.recent.slice(0, 1), 300, 84);
  assert.equal(single.speedPoints.length, 1);
  assert.equal(single.speedSegments.length, 0);
  assert.equal(single.cachePoints.length, 1);
  assert.equal(single.cacheSegments.length, 0);
  assert.equal(single.speedPoints[0]!.x, 150);

  // 20 samples: 19 segments each, 3 grid lines, adaptive bounds
  const multi = buildDualChartLayout(sampleTelemetry.recent, 300, 84);
  assert.equal(multi.gridYs.length, 3);
  assert.equal(multi.speedPoints.length, 20);
  assert.equal(multi.speedSegments.length, 19);
  assert.equal(multi.cachePoints.length, 20);
  assert.equal(multi.cacheSegments.length, 19);

  const bounds = computeSpeedBounds(sampleTelemetry.recent.map((s) => s.tps!));
  assert.ok(bounds.min < 96 && bounds.min >= 0);
  assert.ok(bounds.max > 162);

  const empty = buildDualChartLayout(sampleTelemetryEmpty.recent, 300, 84);
  assert.equal(empty.speedPoints.length, 0);
  assert.equal(empty.speedSegments.length, 0);
  assert.equal(empty.gridYs.length, 3);
});

test("popover geometry: left alignment, right-edge pullback, clamping, and maxHeight", () => {
  // Plenty of space on right -> left-aligned to anchor.x
  const normal = computePopoverRect(
    { x: 240, y: 700, width: 96, height: 28 },
    { width: 1200, height: 800 },
    340,
  );
  assert.equal(normal.left, 240);
  assert.equal(normal.width, 340);
  assert.equal(normal.bottom, 108); // 800 - 700 + 8
  assert.equal(normal.maxHeight, 684); // 700 - 16

  // Overflows right edge -> pulls back right-aligned with anchor
  const rightAligned = computePopoverRect(
    { x: 900, y: 700, width: 90, height: 28 },
    { width: 1000, height: 800 },
    340,
  );
  assert.equal(rightAligned.left, 650); // 900 + 90 - 340
  assert.ok(rightAligned.left + rightAligned.width <= 1000 - 8);

  // Extreme right edge -> clamped inside 8px window margin
  const clampedRight = computePopoverRect(
    { x: 970, y: 700, width: 60, height: 28 },
    { width: 1000, height: 800 },
    340,
  );
  assert.equal(clampedRight.left, 652); // 1000 - 8 - 340

  // Narrow window -> clamps panel width and keeps 8px margins
  const narrow = computePopoverRect(
    { x: 20, y: 500, width: 80, height: 28 },
    { width: 300, height: 600 },
    356,
  );
  assert.equal(narrow.width, 284);
  assert.equal(narrow.left, 8);
  assert.equal(narrow.maxHeight, 484);

  assert.equal(isSheetLayout({ compact: false, platform: "web" }), false);
  assert.equal(isSheetLayout({ compact: true, platform: "web" }), true);
  assert.equal(isSheetLayout({ compact: false, platform: "ios" }), true);
  assert.equal(isSheetLayout({ compact: false, platform: "android" }), true);
});

test("bottom components: no non-null assertions in client/bottom/**/*.tsx", () => {
  const bottomDir = path.resolve("client/bottom");
  const files = fs
    .readdirSync(bottomDir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".tsx"))
    .sort();
  assert.ok(files.length > 0, "expected .tsx files under client/bottom");

  const violations: string[] = [];
  for (const name of files) {
    const filePath = path.join(bottomDir, name);
    const source = ts.createSourceFile(
      filePath,
      fs.readFileSync(filePath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    (function visit(node: ts.Node) {
      if (node.kind === ts.SyntaxKind.NonNullExpression) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${name}:${line + 1} ${node.getText(source)}`);
      }
      ts.forEachChild(node, visit);
    })(source);
  }
  assert.deepEqual(violations, []);
});

test("upper preserves CJK locales (zh, ja, ko) and uppercases other locales", () => {
  assert.equal(upper("首 Token", "zh-CN"), "首 Token");
  assert.equal(upper("Token 构成", "zh"), "Token 构成");
  assert.equal(upper("Token 構成", "zh_TW"), "Token 構成");
  assert.equal(upper("トークン構成", "ja"), "トークン構成");
  assert.equal(upper("最初の Token", "ja-JP"), "最初の Token");
  assert.equal(upper("토큰 구성", "ko"), "토큰 구성");
  assert.equal(upper("첫 Token", "ko-KR"), "첫 Token");
  assert.equal(upper("Token breakdown", "en"), "TOKEN BREAKDOWN");
  assert.equal(upper("Token breakdown", "en-US"), "TOKEN BREAKDOWN");
  assert.equal(upper("Token breakdown"), "TOKEN BREAKDOWN");
});

test("openAccountsScreen passes conversation param only for non-empty conversationId", () => {
  const calls: Array<{ screenId: string; params?: Record<string, string> }> = [];
  const stubClient = {
    openScreen(input: { screenId: string; params?: Record<string, string> }) {
      calls.push(input);
    },
  };

  openAccountsScreen(stubClient, sampleTelemetry.conversationId);
  openAccountsScreen(stubClient);
  openAccountsScreen(stubClient, null);
  openAccountsScreen(stubClient, "");
  openAccountsScreen(stubClient, "   ");

  assert.deepEqual(calls, [
    {
      screenId: "accounts",
      params: { [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: sampleTelemetry.conversationId },
    },
    { screenId: "accounts" },
    { screenId: "accounts" },
    { screenId: "accounts" },
    { screenId: "accounts" },
  ]);

  assert.equal(
    focusConversationIdFromParams({ [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: sampleTelemetry.conversationId }),
    sampleTelemetry.conversationId,
  );
  assert.equal(focusConversationIdFromParams({ [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: "" }), null);
  assert.equal(focusConversationIdFromParams({ [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: "   " }), null);
  assert.equal(focusConversationIdFromParams({}), null);
  assert.equal(focusConversationIdFromParams(undefined), null);
  assert.equal(focusConversationIdFromParams(null), null);
});

test("speed popover snapshot: uses telemetry exclusively when loaded and contextStore when null", () => {
  // ContextStore still holds call N while telemetry already reflects call N+1.
  const callN = sampleContextUsage;
  const nextAt = callN.lastCall!.endAt + 40_000;
  const telemetryCallN1: AgentTelemetry = {
    ...sampleTelemetry,
    updatedAt: new Date(nextAt + 12_000).toISOString(),
    averages: { ...sampleTelemetry.averages, tps: 123.0, cacheHit: 0.91 },
    session: { ...sampleTelemetry.session, requests: 40 },
    recent: [
      ...sampleTelemetry.recent.slice(1),
      {
        at: nextAt,
        model: "gemini-4-neon",
        label: "Gemini 4 Neon (High)",
        input: 1_000,
        cached: 19_000,
        output: 1_704,
        thinking: 900,
        firstTokenSeconds: 1.5,
        generationSeconds: 10.5,
        tps: 142.0,
        cacheHit: 0.95,
      },
    ],
  };

  const fromTelemetry = resolveSpeedPopoverSnapshot(callN, telemetryCallN1);
  assert.equal(fromTelemetry.source, "telemetry");
  assert.equal(fromTelemetry.heroTps, 142.0);
  assert.deepEqual(fromTelemetry.delta, { direction: "above", pct: 15, tone: "success" });
  assert.deepEqual(fromTelemetry.latestBreakdown, {
    output: 1_704,
    firstTokenSeconds: 1.5,
    generationSeconds: 10.5,
  });
  assert.equal(fromTelemetry.lastCallEndAt, nextAt + (1.5 + 10.5) * 1000);
  assert.equal(fromTelemetry.session?.requests, 40);
  assert.equal(fromTelemetry.cacheHit, 0.91);
  assert.equal(fromTelemetry.updatedAt, telemetryCallN1.updatedAt);
  assert.equal(fromTelemetry.conversationId, telemetryCallN1.conversationId);

  // Latest sample with null tps (0s total time) stays null rather than falling back to call N.
  const nullTpsTelemetry: AgentTelemetry = {
    ...telemetryCallN1,
    recent: [
      {
        ...telemetryCallN1.recent[telemetryCallN1.recent.length - 1]!,
        firstTokenSeconds: 0,
        generationSeconds: 0,
        tps: null,
      },
    ],
  };
  const fromNullTps = resolveSpeedPopoverSnapshot(callN, nullTpsTelemetry);
  assert.equal(fromNullTps.source, "telemetry");
  assert.equal(fromNullTps.heroTps, null);
  assert.equal(fromNullTps.delta, null);

  // Before telemetry loads (null), every field comes strictly from contextStore.
  const fromUsage = resolveSpeedPopoverSnapshot(callN, null);
  assert.equal(fromUsage.source, "usage");
  assert.equal(fromUsage.heroTps, callN.lastCall!.tps);
  assert.equal(fromUsage.lastCallEndAt, callN.lastCall!.endAt);
  assert.equal(fromUsage.latestBreakdown, null);
  assert.equal(fromUsage.delta, null);
  assert.equal(fromUsage.recent, null);
  assert.equal(fromUsage.averages, null);
  assert.equal(fromUsage.session?.requests, callN.session!.requests);
  assert.equal(fromUsage.updatedAt, callN.updatedAt);
  assert.equal(fromUsage.conversationId, null);
});

test("context popover snapshot: uses telemetry compactedSinceLastCall at compaction boundaries", () => {
  // Boundary A: contextStore still has compactedSinceLastCall=true while telemetry moved past compaction.
  const postCompactionTelemetry: AgentTelemetry = {
    ...sampleTelemetry,
    updatedAt: "2026-12-10T19:33:00.000Z",
    compactions: { count: 2, lastAt: Date.UTC(2026, 11, 10, 19, 32, 0), lastAfterRequests: 41 },
    context: {
      ...sampleTelemetry.context,
      used: 460_000,
      size: 512_000,
      sizeSource: "limit",
      compactedSinceLastCall: false,
    },
  };
  const snapA = resolveContextPopoverSnapshot(sampleContextUsageCompacted, postCompactionTelemetry);
  assert.equal(snapA.source, "telemetry");
  assert.equal(snapA.compactedSinceLastCall, false);
  assert.equal(snapA.used, 460_000);
  assert.equal(snapA.size, 512_000);
  assert.equal(snapA.sizeSource, "limit");
  assert.equal(snapA.compactionsCount, 2);
  assert.equal(snapA.updatedAt, postCompactionTelemetry.updatedAt);
  const statusA = getContextStatus(snapA, "en-US");
  assert.equal(statusA.nearCompaction, true);
  assert.equal(statusA.compacted, false);

  // Boundary B: contextStore still has near-limit compactedSinceLastCall=false while telemetry saw compaction.
  const nearLimitUsage: ContextUsage = {
    ...sampleContextUsage,
    used: 460_000,
    size: 512_000,
    sizeSource: "limit",
    compactedSinceLastCall: false,
  };
  const justCompactedTelemetry: AgentTelemetry = {
    ...sampleTelemetry,
    context: {
      ...sampleTelemetry.context,
      used: 480_000,
      size: 512_000,
      sizeSource: "limit",
      compactedSinceLastCall: true,
    },
  };
  const snapB = resolveContextPopoverSnapshot(nearLimitUsage, justCompactedTelemetry);
  assert.equal(snapB.source, "telemetry");
  assert.equal(snapB.compactedSinceLastCall, true);
  const statusB = getContextStatus(snapB, "zh-CN");
  assert.equal(statusB.nearCompaction, false);
  assert.equal(statusB.compacted, true);
  assert.equal(statusB.tone, "neutral");

  // When telemetry is null, everything comes strictly from contextStore.
  const snapUsage = resolveContextPopoverSnapshot(sampleContextUsageCompacted, null);
  assert.equal(snapUsage.source, "usage");
  assert.equal(snapUsage.compactedSinceLastCall, true);
  assert.equal(snapUsage.used, sampleContextUsageCompacted.used);
  assert.equal(snapUsage.size, sampleContextUsageCompacted.size);
  assert.equal(snapUsage.sizeSource, sampleContextUsageCompacted.sizeSource);
  assert.equal(snapUsage.updatedAt, sampleContextUsageCompacted.updatedAt);
  assert.equal(snapUsage.conversationId, null);
  assert.deepEqual(snapUsage.fallbackUsage, {
    cached: sampleContextUsageCompacted.cached,
    input: sampleContextUsageCompacted.input,
    output: sampleContextUsageCompacted.output,
  });
});

test("popover components: never mix telemetry and usage fields via nullish fallback", () => {
  for (const name of ["ContextItem.tsx", "SpeedItem.tsx"]) {
    const text = fs.readFileSync(path.resolve("client/bottom", name), "utf8");
    assert.doesNotMatch(text, /\btelemetry\?\.[^\n]*\?\?/, `${name} must not mix telemetry and usage via ??`);
  }
});

test("hover hints: BottomPopover renders overlay outside ScrollView, and ContextItem/sidebar use non-clipped absolute pointerEvents='none' overlays with split hover/pin state", () => {
  const parseTsx = (relPath: string) => {
    const filePath = path.resolve(relPath);
    return ts.createSourceFile(
      filePath,
      fs.readFileSync(filePath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
  };

  const jsxAttr = (attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined =>
    attrs.properties.find(
      (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText() === name,
    );

  const calledIdentifiers = (node: ts.Node): string[] => {
    const names: string[] = [];
    (function walk(current: ts.Node) {
      if (ts.isCallExpression(current) && ts.isIdentifier(current.expression)) {
        names.push(current.expression.text);
      }
      ts.forEachChild(current, walk);
    })(node);
    return names;
  };

  const hasStyleStringProp = (
    styleAttr: ts.JsxAttribute | undefined,
    propName: string,
    expected: string,
  ): boolean => {
    if (!styleAttr?.initializer || !ts.isJsxExpression(styleAttr.initializer)) return false;
    const expr = styleAttr.initializer.expression;
    if (!expr || !ts.isObjectLiteralExpression(expr)) return false;
    return expr.properties.some(
      (prop) =>
        ts.isPropertyAssignment(prop) &&
        prop.name.getText() === propName &&
        ts.isStringLiteral(prop.initializer) &&
        prop.initializer.text === expected,
    );
  };

  const hasPointerEventsNone = (attr: ts.JsxAttribute | undefined): boolean => {
    if (!attr?.initializer) return false;
    if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text === "none";
    if (
      ts.isJsxExpression(attr.initializer) &&
      attr.initializer.expression &&
      ts.isStringLiteral(attr.initializer.expression)
    ) {
      return attr.initializer.expression.text === "none";
    }
    return false;
  };

  const hasJsxAncestor = (node: ts.Node, source: ts.SourceFile, tagName: string): boolean => {
    let current = node.parent;
    while (current) {
      if (ts.isJsxElement(current) && current.openingElement.tagName.getText(source) === tagName) {
        return true;
      }
      current = current.parent;
    }
    return false;
  };

  // 1. BottomPopover renders {overlay} as a sibling outside <ScrollView> inside a relative wrapper.
  {
    const source = parseTsx("client/bottom/BottomPopover.tsx");
    const overlayExprs: ts.JsxExpression[] = [];
    (function visit(node: ts.Node) {
      if (
        ts.isJsxExpression(node) &&
        node.expression &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "overlay"
      ) {
        overlayExprs.push(node);
      }
      ts.forEachChild(node, visit);
    })(source);
    assert.equal(overlayExprs.length, 1, "BottomPopover.tsx must render {overlay} once");
    const overlayNode = overlayExprs[0]!;
    assert.equal(
      hasJsxAncestor(overlayNode, source, "ScrollView"),
      false,
      "BottomPopover.tsx must render {overlay} outside <ScrollView> so it is never clipped",
    );
    const wrapper = overlayNode.parent;
    assert.ok(
      ts.isJsxElement(wrapper) && wrapper.openingElement.tagName.getText(source) === "View",
      "BottomPopover.tsx must wrap <ScrollView> and {overlay} in a <View>",
    );
    assert.ok(
      hasStyleStringProp(jsxAttr(wrapper.openingElement.attributes, "style"), "position", "relative"),
      "BottomPopover.tsx overlay wrapper <View> must have position: 'relative'",
    );
    const hasSiblingScrollView = wrapper.children.some(
      (child) => ts.isJsxElement(child) && child.openingElement.tagName.getText(source) === "ScrollView",
    );
    assert.ok(hasSiblingScrollView, "BottomPopover.tsx {overlay} must be a sibling of <ScrollView>");
  }

  // 2. ContextItem & sidebar hover hints use split hover/pin state and unclipped absolute pointerEvents="none" cards.
  const targets = [
    { relPath: "client/bottom/ContextItem.tsx", messageKey: "bottom.context.paseoInjectedBody", mode: "popoverOverlay" },
    { relPath: "client/sidebar.tsx", messageKey: "quota.paceHint", mode: "scrollSibling" },
  ] as const;

  for (const { relPath, messageKey, mode } of targets) {
    const source = parseTsx(relPath);
    const hoverTriggers: ts.JsxOpeningElement[] = [];
    const hintTextElements: ts.JsxElement[] = [];

    (function visit(node: ts.Node) {
      if (ts.isJsxOpeningElement(node)) {
        const hoverIn = jsxAttr(node.attributes, "onHoverIn");
        const hoverOut = jsxAttr(node.attributes, "onHoverOut");
        if (hoverIn && hoverOut) {
          hoverTriggers.push(node);
        }
      }
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === "Text") {
        const bodyText = node.children.map((child) => child.getText(source)).join("");
        if (bodyText.includes(`"${messageKey}"`) || bodyText.includes(`'${messageKey}'`)) {
          hintTextElements.push(node);
        }
      }
      ts.forEachChild(node, visit);
    })(source);

    assert.equal(hoverTriggers.length, 1, `${relPath}: expected 1 hover hint trigger`);
    const trigger = hoverTriggers[0]!;
    const hoverInHandlers = calledIdentifiers(jsxAttr(trigger.attributes, "onHoverIn")!);
    const hoverOutHandlers = calledIdentifiers(jsxAttr(trigger.attributes, "onHoverOut")!);
    const pressAttr = jsxAttr(trigger.attributes, "onPress");
    assert.ok(pressAttr, `${relPath}: hover hint trigger must support onPress toggle`);
    const pressHandlers = calledIdentifiers(pressAttr);

    assert.equal(hoverInHandlers.length, 1, `${relPath}: onHoverIn must invoke one hover handler`);
    assert.equal(hoverOutHandlers.length, 1, `${relPath}: onHoverOut must invoke one hover handler`);
    assert.equal(
      hoverInHandlers[0],
      hoverOutHandlers[0],
      `${relPath}: onHoverIn/onHoverOut must toggle the same hover state`,
    );
    assert.equal(pressHandlers.length, 1, `${relPath}: onPress must invoke one pin handler`);
    assert.notEqual(
      hoverInHandlers[0],
      pressHandlers[0],
      `${relPath}: hover and press must use separate handlers to prevent layout/hover bounce`,
    );
    assert.ok(
      jsxAttr(trigger.attributes, "accessibilityState"),
      `${relPath}: hover hint trigger must expose accessibilityState`,
    );

    assert.equal(hintTextElements.length, 1, `${relPath}: expected 1 rendered hint Text for ${messageKey}`);
    const hintText = hintTextElements[0]!;
    const card = hintText.parent;
    assert.ok(
      ts.isJsxElement(card) && card.openingElement.tagName.getText(source) === "View",
      `${relPath}: hint Text must be wrapped in a floating View card rather than expanding normal layout flow`,
    );
    assert.ok(
      hasPointerEventsNone(jsxAttr(card.openingElement.attributes, "pointerEvents")),
      `${relPath}: floating hint card must set pointerEvents="none"`,
    );
    assert.ok(
      hasStyleStringProp(jsxAttr(card.openingElement.attributes, "style"), "position", "absolute"),
      `${relPath}: floating hint card must use position: "absolute"`,
    );
    assert.equal(
      hasJsxAncestor(card, source, "ScrollView"),
      false,
      `${relPath}: floating hint card must not be rendered inside <ScrollView>`,
    );

    if (mode === "popoverOverlay") {
      // Must be passed via BottomPopover's `overlay` prop, not inside BottomPopover children (which live in ScrollView).
      let overlayProp: ts.JsxAttribute | undefined;
      let current: ts.Node | undefined = card.parent;
      while (current) {
        if (ts.isJsxAttribute(current) && current.name.getText(source) === "overlay") {
          overlayProp = current;
          break;
        }
        current = current.parent;
      }
      assert.ok(overlayProp, `${relPath}: floating hint card must be rendered via BottomPopover overlay prop`);
    } else {
      // sidebar.tsx: paceHintCard variable must be rendered outside <ScrollView> as its sibling in a relative <View>.
      const cardUsages: ts.JsxExpression[] = [];
      (function findUsages(node: ts.Node) {
        if (
          ts.isJsxExpression(node) &&
          node.expression &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "paceHintCard"
        ) {
          cardUsages.push(node);
        }
        ts.forEachChild(node, findUsages);
      })(source);
      assert.ok(cardUsages.length >= 2, `${relPath}: expected paceHintCard rendered in both sheet and popover branches`);
      for (const usage of cardUsages) {
        assert.equal(
          hasJsxAncestor(usage, source, "ScrollView"),
          false,
          `${relPath}: {paceHintCard} must not be rendered inside <ScrollView>`,
        );
        const parentView = usage.parent;
        assert.ok(
          ts.isJsxElement(parentView) && parentView.openingElement.tagName.getText(source) === "View",
          `${relPath}: {paceHintCard} must be inside a <View> container`,
        );
        assert.ok(
          hasStyleStringProp(jsxAttr(parentView.openingElement.attributes, "style"), "position", "relative"),
          `${relPath}: {paceHintCard} container <View> must have position: 'relative'`,
        );
      }
    }
  }
});
