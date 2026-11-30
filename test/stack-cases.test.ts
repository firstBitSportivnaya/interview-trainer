import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const hook = fileURLToPath(new URL("../.cursor/hooks/stack-cases.mjs", import.meta.url));
const rule = fileURLToPath(new URL("../.cursor/rules/learned-cases.mdc", import.meta.url));

const directories: string[] = [];

function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), "stack-cases-"));
  directories.push(directory);
  return directory;
}

after(() => {
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function runHook(directory: string, mode: "failure" | "stop", input: unknown): string {
  const result = spawnSync(process.execPath, [hook, mode], {
    cwd: directory,
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function inbox(directory: string): string[] {
  try {
    return readFileSync(join(directory, ".cursor", "case-inbox.jsonl"), "utf8").split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

const stackFailure = {
  tool_name: "Shell",
  command: "npm test",
  error_message: "ERR_MODULE_NOT_FOUND tmp/core.test.ts",
};

test("повторяемый сбой стека попадает в просьбу дописать пункт", () => {
  const directory = workspace();
  runHook(directory, "failure", stackFailure);
  runHook(directory, "failure", stackFailure);

  const rows = inbox(directory);
  assert.equal(rows.length, 1);

  const output = JSON.parse(runHook(directory, "stop", { status: "completed", loop_count: 0 })) as {
    followup_message?: string;
  };
  const message = output.followup_message ?? "";
  assert.equal(message.includes("ERR_MODULE_NOT_FOUND"), true);
  assert.equal(message.includes(".cursor/rules/learned-cases.mdc"), true);
  assert.equal(message.split("- Shell:").length - 1, 1);
  assert.deepEqual(inbox(directory), []);
});

test("отказ прав и чужая команда список сбоев не пополняют", () => {
  const directory = workspace();
  runHook(directory, "failure", {
    tool_name: "Shell",
    command: "npm test",
    failure_type: "permission_denied",
    error_message: "denied",
  });
  runHook(directory, "failure", { tool_name: "Shell", command: "git status", error_message: "not a repository" });
  runHook(directory, "failure", { tool_name: "Read", command: "npm test", error_message: "no file" });

  assert.deepEqual(inbox(directory), []);
  const output = JSON.parse(runHook(directory, "stop", { status: "completed", loop_count: 0 })) as {
    followup_message?: string;
  };
  assert.equal(output.followup_message, undefined);
});

test("хук не меняет learned-cases.mdc", () => {
  const directory = workspace();
  const rules = join(directory, ".cursor", "rules");
  mkdirSync(rules, { recursive: true });
  const copy = join(rules, "learned-cases.mdc");
  const original = readFileSync(rule, "utf8");
  writeFileSync(copy, original, "utf8");

  runHook(directory, "failure", stackFailure);
  runHook(directory, "stop", { status: "completed", loop_count: 0 });

  assert.equal(readFileSync(copy, "utf8"), original);
  assert.equal(existsSync(copy), true);
});
