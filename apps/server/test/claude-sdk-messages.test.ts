import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import ts from "typescript";
import { claudeMessageInventory } from "../src/agents/claude/sdk-messages.ts";

test("every installed SDK message type and system subtype has a disposition", async () => {
  const declarations = join(dirname(import.meta.resolve("@anthropic-ai/claude-agent-sdk").replace(/^file:\/\//u, "")), "sdk.d.ts");
  const source = ts.createSourceFile(declarations, await Bun.file(declarations).text(), ts.ScriptTarget.Latest, true);
  const aliases = new Map(source.statements.filter(ts.isTypeAliasDeclaration).map((alias) => [alias.name.text, alias.type]));
  const keys = new Set<string>();

  function collect(node: ts.TypeNode): void {
    if (ts.isUnionTypeNode(node)) return node.types.forEach(collect);
    if (ts.isTypeReferenceNode(node)) return collect(aliases.get(node.typeName.getText())!);
    if (!ts.isTypeLiteralNode(node)) throw new Error("The SDK message union changed shape.");
    const members = node.members.filter(ts.isPropertySignature);
    const type = members.find((member) => member.name.getText() === "type")?.type;
    if (!type || !ts.isLiteralTypeNode(type) || !ts.isStringLiteral(type.literal)) throw new Error("Missing SDK message type.");
    if (type.literal.text !== "system") {
      keys.add(type.literal.text);
      return;
    }
    const subtype = members.find((member) => member.name.getText() === "subtype")?.type;
    if (!subtype) throw new Error("Missing system subtype.");
    for (const part of ts.isUnionTypeNode(subtype) ? subtype.types : [subtype]) {
      if (!ts.isLiteralTypeNode(part) || !ts.isStringLiteral(part.literal)) throw new Error("Unknown system subtype shape.");
      keys.add("system/" + part.literal.text);
    }
  }

  collect(aliases.get("SDKMessage")!);
  expect([...keys].sort()).toEqual(Object.keys(claudeMessageInventory).sort());
  for (const { reason } of Object.values(claudeMessageInventory)) expect(reason.length).toBeGreaterThan(0);
});
