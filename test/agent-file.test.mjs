import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const AGENT_FILE = resolve(process.cwd(), ".tirion/agents/exorcist.md");
const NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

function parseAgentFile(content) {
  const lines = content.split(/\r?\n/);
  assert.equal(lines[0], "---", "agent file must start with ---");

  const closingIndex = lines.indexOf("---", 1);
  assert.notEqual(closingIndex, -1, "agent file must have a closing --- line");

  const fields = new Map();
  for (const line of lines.slice(1, closingIndex)) {
    if (line.trim() === "") continue;
    const colonIndex = line.indexOf(":");
    assert.notEqual(colonIndex, -1, `invalid frontmatter line: ${line}`);
    const key = line.slice(0, colonIndex).trim();
    const value = line.slice(colonIndex + 1).trim();
    fields.set(key, value);
  }

  const name = fields.get("name");
  assert.equal(name, "exorcist");
  assert.match(name, NAME_PATTERN);

  const description = fields.get("description") ?? "";
  assert.ok(description.length > 0, "description must not be empty");

  const rawCapabilities = fields.get("capabilities") ?? "";
  assert.ok(
    rawCapabilities.startsWith("[") && rawCapabilities.endsWith("]"),
    "capabilities must be a bracketed list",
  );
  const capabilities = rawCapabilities
    .slice(1, -1)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  assert.deepEqual(
    [...capabilities].sort(),
    ["edit", "shell"],
    "capabilities must contain only edit and shell, and both",
  );

  const body = lines.slice(closingIndex + 1).join("\n").trim();
  assert.ok(body.length > 0, "body after frontmatter must not be empty");

  return { name, description, capabilities, body };
}

test("exorcist agent file has valid frontmatter and body", () => {
  const content = readFileSync(AGENT_FILE, "utf8");
  const parsed = parseAgentFile(content);
  assert.equal(parsed.name, "exorcist");
});

test("rejects plain text agent file without frontmatter", () => {
  const legacyContent =
    "You are the Graveyard Shift exorcist. Read the requested zombie patch and write exactly one new test file that fails when the zombie patch is applied and passes on HEAD.";
  assert.throws(() => parseAgentFile(legacyContent));
});
