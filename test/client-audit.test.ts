import { findSvgIconProblem } from "@getpaseo/plugin";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { CONSOLE_THEMES, resolveConsoleTheme } from "../client/consoleThemes";
import { CONSOLE_THEME_IDS, DEFAULT_CONSOLE_THEME, routingExclusionReasonSchema } from "../shared/contracts";

test("client platform audit: no intrinsic JSX, DOM event props or browser globals", () => {
  const client = path.resolve("client");
  const violations: string[] = [];
  const globals = new Set(["window", "document", "localStorage", "navigator"]);
  const sources = fs.readdirSync(client, { recursive: true, encoding: "utf8" })
    .filter(name => /\.tsx?$/.test(name)).map(name => path.join(client, name));
  const program = ts.createProgram(sources, { noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve });
  const checker = program.getTypeChecker();
  for (const source of sources) {
    const entry = path.relative(client, source);
    const file = program.getSourceFile(source)!;
    function visit(node: ts.Node) {
      let invalid = false;
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        invalid = /^[a-z]/.test(node.tagName.getText(file));
      } else if (ts.isIdentifier(node)) {
        // A provider bucket's "window" field is ordinary data, as are i18n keys and SVG icon strings.
        const property = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
        const field = ts.isPropertyAssignment(node.parent) && node.parent.name === node;
        const local = checker.getSymbolAtLocation(node)?.declarations?.some(d => d.getSourceFile() === file);
        invalid = globals.has(node.text) && !property && !field && !local;
        if (property && ts.isPropertyAccessExpression(node.parent) && node.parent.expression.getText(file) === "globalThis") {
          invalid = globals.has(node.text);
        }
        if (node.text === "className" || node.text === "onClick") invalid = true;
      }
      if (invalid) violations.push(`${entry}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1} ${node.getText(file)}`);
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  assert.deepEqual(violations, []);
});

function parseClient(name: string) {
  const file = path.resolve("client", name);
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

test("popover contract: no value import of ScrollView/FlatList from react-native", () => {
  const client = path.resolve("client");
  const violations: string[] = [];
  const names = fs.readdirSync(client, { recursive: true, encoding: "utf8" }).filter(name => /\.tsx?$/.test(name));
  for (const name of names) {
    const file = parseClient(name);
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      if (statement.moduleSpecifier.text !== "react-native") continue;
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
      for (const element of clause.namedBindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (!element.isTypeOnly && (imported === "ScrollView" || imported === "FlatList")) violations.push(`${name} ${imported}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("popover contract: sidebar popover geometry constants", () => {
  const file = parseClient("sidebar.tsx");
  const values = new Map<string, number>();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isNumericLiteral(declaration.initializer)) {
        values.set(declaration.name.text, Number(declaration.initializer.text));
      }
    }
  }
  assert.equal(values.get("POPOVER_CHROME_X"), 2);
  assert.equal(values.get("POPOVER_MIN_INNER"), 278);
  assert.equal(values.get("POPOVER_MAX_INNER"), 418);
  assert.equal(values.get("POPOVER_FALLBACK_INNER"), 334);
});

test("popover contract: popovers own padding and scrolling", () => {
  const targets: Array<[string, string]> = [
    ["sidebar.tsx", "QuotaOverview"],
    ["subagents.tsx", "SubagentsPopover"],
    ["tools.tsx", "TasksPopover"],
    ["context.tsx", "ContextPopover"],
  ];
  const legacy = [/maxHeight:\s*320/, /maxHeight:\s*300/, /maxHeight:\s*layout\.compact\s*\?\s*360/];
  for (const [name, fn] of targets) {
    const file = parseClient(name);
    let body: ts.Node | undefined;
    (function find(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) && node.name?.text === fn) body = node;
      else ts.forEachChild(node, find);
    })(file);
    assert.ok(body, `${name} ${fn} not found`);
    const text = body.getText(file);
    assert.match(text, /padding:\s*space\.md/, `${name} ${fn} must own padding`);
    assert.match(text, /<ScrollView\b/, `${name} ${fn} must render ScrollView`);
    for (const pattern of legacy) assert.doesNotMatch(text, pattern, `${name} ${fn} keeps legacy maxHeight`);
    const ui = file.statements.some(s =>
      ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === "@getpaseo/plugin/client/ui"
      && !!s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)
      && s.importClause.namedBindings.elements.some(e => e.name.text === "ScrollView"));
    assert.ok(ui, `${name} must import ScrollView from @getpaseo/plugin/client/ui`);
  }
});

test("manifest requirements match the plugin registry schema", () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve("paseo-plugin.json"), "utf8"));
  // getpaseo/plugins validate.ts rejects any key under requirements other than "paseo".
  assert.deepEqual(manifest.requirements, { paseo: ">=0.19.0" });
});

function localeKeys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => localeKeys(child, prefix ? `${prefix}.${key}` : key));
}

test("locales: en and zh-CN define the same top-level and nested keys", () => {
  const en = localeKeys(JSON.parse(fs.readFileSync(path.resolve("client/locales/en.json"), "utf8")));
  const zh = localeKeys(JSON.parse(fs.readFileSync(path.resolve("client/locales/zh-CN.json"), "utf8")));
  assert.deepEqual(en.filter(key => !zh.includes(key)), [], "keys only in en.json");
  assert.deepEqual(zh.filter(key => !en.includes(key)), [], "keys only in zh-CN.json");
  for (const id of CONSOLE_THEME_IDS) {
    assert.ok(en.includes(`console.themes.${id}.name`), `missing name for ${id}`);
  }
});

test("console canvas: AccountsScreen and orchestrator never import the host's Settings components", () => {
  // The host's settings controls follow Paseo's theme, so on a console of the opposite brightness they
  // would paint light cards or light-on-light text.
  const banned = new Set(["SettingsCard", "SettingsRow", "SettingsSelect", "SettingsSwitch"]);
  for (const name of ["AccountsScreen.tsx", "orchestrator.tsx"]) {
    const file = parseClient(name);
    const imported: string[] = [];
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      if (!statement.moduleSpecifier.text.startsWith("@getpaseo/plugin")) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        const symbol = (element.propertyName ?? element.name).text;
        if (banned.has(symbol)) imported.push(symbol);
      }
    }
    assert.deepEqual(imported, [], `${name} imports host settings components`);
  }
});

const LIGHT_HOST = {
  surface0: "#FAFAFA",
  surface1: "#FFFFFF",
  surface2: "#F1F1F1",
  border: "#E4E4E7",
  foreground: "#18181B",
  foregroundMuted: "#71717A",
  accent: "#0EA5E9",
  accentForeground: "#FFFFFF",
  statusSuccess: "#16A34A",
  statusWarning: "#CA8A04",
  statusDanger: "#DC2626",
} as const;

test("console themes: five restrained palettes with only the professional design tokens", () => {
  const colorKeys = [
    "accent",
    "accentForeground",
    "border",
    "foreground",
    "foregroundMuted",
    "statusDanger",
    "statusSuccess",
    "statusWarning",
    "surface0",
    "surface1",
    "surface2",
  ];
  const tokenKeys = ["borderStrong", "cardShadow", "colors", "heatmapScale", "id", "isDark", "seriesPalette", "subtleSurface"];
  assert.deepEqual([...CONSOLE_THEME_IDS], ["host", "obsidian", "slate", "graphite-teal", "daylight"]);
  // Follow Paseo is the default and leads the picker.
  assert.equal(DEFAULT_CONSOLE_THEME, "host");
  for (const id of CONSOLE_THEME_IDS) {
    const theme = resolveConsoleTheme(id, LIGHT_HOST);
    assert.equal(theme.id, id);
    assert.deepEqual(Object.keys(theme).sort(), tokenKeys, `${id} tokens`);
    assert.deepEqual(Object.keys(theme.colors).sort(), colorKeys, `${id} colors`);
    assert.equal(theme.heatmapScale.length, 5);
    assert.ok(theme.seriesPalette.length >= 6);
    // Dark canvases get no shadow at all: depth comes from surface steps and hairlines.
    if (theme.isDark) assert.equal(theme.cardShadow, null, `${id} shadow`);
  }
  for (const id of ["obsidian", "slate", "graphite-teal"] as const) assert.equal(CONSOLE_THEMES[id].isDark, true);
  assert.equal(CONSOLE_THEMES.daylight.isDark, false);
  assert.deepEqual(CONSOLE_THEMES.daylight.cardShadow, { color: "#0F172A", opacity: 0.04, radius: 10, offsetY: 2 });
  assert.equal(CONSOLE_THEMES.obsidian.colors.accent, "#6366F1");
  assert.equal(CONSOLE_THEMES["graphite-teal"].colors.accent, "#10B981");
});

test("console themes: Follow Paseo paints with the host palette and tracks its brightness", () => {
  const light = resolveConsoleTheme("host", LIGHT_HOST);
  assert.equal(light.isDark, false);
  assert.equal(light.colors, LIGHT_HOST);
  assert.equal(light.heatmapScale[4], LIGHT_HOST.accent);
  assert.equal(light.seriesPalette[0], LIGHT_HOST.accent);
  assert.deepEqual(light.cardShadow, CONSOLE_THEMES.daylight.cardShadow);
  // Same palette values, same object: memoized children do not re-render on every host render.
  assert.equal(resolveConsoleTheme("host", { ...LIGHT_HOST }), light);

  const darkHost = { ...LIGHT_HOST, surface0: "rgb(12, 12, 14)", surface1: "#141416", foreground: "#F4F4F5" };
  const dark = resolveConsoleTheme("host", darkHost);
  assert.equal(dark.isDark, true);
  assert.equal(dark.cardShadow, null);
  assert.equal(dark.colors, darkHost);
  assert.equal(dark.heatmapScale[1], "rgba(14, 165, 233, 0.28)");
  // Static themes ignore the host palette entirely.
  assert.equal(resolveConsoleTheme("daylight", darkHost), CONSOLE_THEMES.daylight);

  // Paseo's default dark palette has a deep accent: the heatmap climbs past it to lighter shades of its hue.
  const paseoDark = {
    ...darkHost,
    surface0: "#181B1A",
    surface1: "#1E2120",
    surface2: "#272A29",
    border: "#252B2A",
    foreground: "#fafafa",
    foregroundMuted: "#A1A5A4",
    accent: "#20744A",
  };
  const deep = resolveConsoleTheme("host", paseoDark);
  assert.equal(deep.isDark, true);
  assert.deepEqual(deep.heatmapScale, [
    "rgba(250, 250, 250, 0.06)",
    "rgba(32, 116, 74, 0.4)",
    "#20744A",
    "#30AD6E",
    "#5AD296",
  ]);
});

test("console canvas: no decorative glow primitives or hero theme switcher survive", () => {
  const ui = fs.readFileSync(path.resolve("client/ui.tsx"), "utf8");
  for (const name of ["GlowLine", "HudCorners", "TechCard", "TechBar", "TechSectionHeader", "labelType"]) {
    assert.doesNotMatch(ui, new RegExp(`export function ${name}\\b`), `ui.tsx still exports ${name}`);
  }
  for (const name of ["AccountsScreen.tsx", "AccountCard.tsx", "stats.tsx", "heatmap.tsx", "orchestrator.tsx", "ui.tsx"]) {
    const text = fs.readFileSync(path.resolve("client", name), "utf8");
    assert.doesNotMatch(text, /glowColor|metricColors|telemetryTag|emblem|textShadow/, `${name} keeps decorative theme tokens`);
  }
  // The theme picker lives only in the settings card, as its last row.
  const screen = fs.readFileSync(path.resolve("client/AccountsScreen.tsx"), "utf8");
  assert.doesNotMatch(screen, /ThemeSwitcher|ConsoleHero/);
  const settings = screen.slice(screen.indexOf("<ConsoleSettingsCard"), screen.indexOf("</ConsoleSettingsCard>"));
  const lastRow = settings.slice(settings.lastIndexOf("<ConsoleSettingsRow"));
  assert.match(lastRow, /label=\{t\("console\.theme"\)\}/);
  assert.equal(screen.split('t("console.theme")').length - 1, 2, "console theme appears only in the settings row");
});

test("locales: every routing exclusion reason has en and zh-CN copy", () => {
  const en = localeKeys(JSON.parse(fs.readFileSync(path.resolve("client/locales/en.json"), "utf8")));
  const zh = localeKeys(JSON.parse(fs.readFileSync(path.resolve("client/locales/zh-CN.json"), "utf8")));
  for (const reason of routingExclusionReasonSchema.options) {
    assert.ok(en.includes(`routing.reason.${reason}`), `en.json missing routing.reason.${reason}`);
    assert.ok(zh.includes(`routing.reason.${reason}`), `zh-CN.json missing routing.reason.${reason}`);
  }
});

test("orchestrator UI: no Paseo agent pill, slash command, or per-account override survives", () => {
  const removed = [
    "AccountOrchestratorDialog",
    "renderOrchestratorPill",
    "orchestratorOverride",
    "slashOrchestrator",
    "badgeCustomOrchestrator",
  ];
  const clientDir = path.resolve("client");
  const files = [
    path.resolve("index.client.tsx"),
    ...fs
      .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.(tsx?|json)$/.test(name))
      .map((name) => path.join(clientDir, name)),
  ];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const symbol of removed) {
      assert.doesNotMatch(text, new RegExp(`\\b${symbol}\\b`), `${path.relative(process.cwd(), file)} still contains ${symbol}`);
    }
  }
});

function findFunction(file: ts.SourceFile, name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  (function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else ts.forEachChild(node, visit);
  })(file);
  assert.ok(found, `${file.fileName} ${name} not found`);
  return found;
}

test("sidebar hiddenUi: QuotaSidebarItem returns null before loaded and only after all hooks", () => {
  const file = parseClient("sidebar.tsx");
  const body = findFunction(file, "QuotaSidebarItem");
  const text = body.getText(file);
  const earlyReturn = text.indexOf("if (!data || data.hiddenUi.sidebarUsage) return null;");
  assert.ok(earlyReturn > 0, "QuotaSidebarItem must wait for data and guard on hiddenUi.sidebarUsage");
  for (const hook of ["useTranslation", "useAccounts", "useState", "useEffect"]) {
    const lastHook = text.lastIndexOf(hook);
    assert.ok(lastHook >= 0 && lastHook < earlyReturn, `${hook} must appear before hiddenUi.sidebarUsage return`);
  }
});

test("hiddenUi cold start: bottom toolbar items wait for accounts state after all hooks", () => {
  const agentsText = fs.readFileSync(path.resolve("client/agents.ts"), "utf8");
  assert.doesNotMatch(agentsText, /\brenderAccountPill\b|\brenderContextPill\b/);

  for (const [relPath, fnName, flag] of [
    ["bottom/AccountItem.tsx", "AgentAccountItem", "account"],
    ["bottom/ContextItem.tsx", "AgentContextItem", "context"],
    ["bottom/SpeedItem.tsx", "AgentSpeedItem", "speed"],
  ] as const) {
    const file = parseClient(relPath);
    const body = findFunction(file, fnName);
    const text = body.getText(file);
    const guardStmt = body.body?.statements.find((statement): statement is ts.IfStatement =>
      ts.isIfStatement(statement) && /!data\b/.test(statement.expression.getText(file)),
    );
    assert.ok(guardStmt, `${fnName} must wait for data and guard on hiddenUi.${flag}`);
    const cond = guardStmt.expression.getText(file);
    assert.match(cond, new RegExp(`data\\.hiddenUi\\.${flag}\\b`), `${fnName} must guard on hiddenUi.${flag}`);
    const earlyReturn = guardStmt.getStart(file) - body.getStart(file);
    for (const hook of ["useComposer", "useAccounts", "useTranslation", "useSyncExternalStore", "usePopoverOpen"]) {
      const lastHook = text.lastIndexOf(hook);
      assert.ok(lastHook >= 0 && lastHook < earlyReturn, `${fnName}: ${hook} must appear before hiddenUi.${flag} guard`);
    }
    if (flag === "context") {
      assert.match(cond, /data\.hiddenUi\.nativeContext\b/, "AgentContextItem must also guard on hiddenUi.nativeContext");
    }
  }
});
