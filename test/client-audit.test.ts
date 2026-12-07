import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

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
