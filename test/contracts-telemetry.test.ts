import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_HIDDEN_UI,
  agentTelemetrySchema,
  contextUsageSchema,
  conversationRequestRowSchema,
  hiddenUiSchema,
  usageTotalsSchema,
} from "../shared/contracts";
import {
  invalidRequestRow,
  invalidTelemetry,
  sampleContextUsage,
  sampleContextUsageCompacted,
  sampleModelTotals,
  sampleRequestRows,
  sampleTelemetry,
  sampleTelemetryEmpty,
} from "./fixtures/telemetry";

test("telemetry fixtures satisfy the frozen contracts", () => {
  assert.ok(agentTelemetrySchema.safeParse(sampleTelemetry).success);
  assert.ok(agentTelemetrySchema.safeParse(sampleTelemetryEmpty).success);
  assert.ok(contextUsageSchema.safeParse(sampleContextUsage).success);
  assert.ok(contextUsageSchema.safeParse(sampleContextUsageCompacted).success);
  assert.ok(usageTotalsSchema.safeParse(sampleModelTotals).success);
  for (const row of sampleRequestRows) assert.ok(conversationRequestRowSchema.safeParse(row).success, JSON.stringify(row));
  assert.ok(hiddenUiSchema.safeParse(DEFAULT_HIDDEN_UI).success);
});

test("negative telemetry fixtures are rejected", () => {
  assert.equal(agentTelemetrySchema.safeParse(invalidTelemetry).success, false);
  assert.equal(conversationRequestRowSchema.safeParse(invalidRequestRow).success, false);
});
