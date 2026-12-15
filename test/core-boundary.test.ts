import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(name: string): string {
  return readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
}

test("сборка разбора не открывает хранилище, статус сессии пишется в записях", () => {
  const review = source("trainer-review.ts");
  const finish = source("trainer-finish.ts");
  const records = source("trainer-records.ts");
  const trainer = source("trainer.ts");
  const sql = /\b(SELECT|INSERT|UPDATE|DELETE)\b/;
  for (const text of [review, finish]) {
    assert.equal(text.includes("node:sqlite"), false);
    assert.equal(sql.test(text), false);
    assert.equal(text.includes("trainer-records"), false);
    assert.equal(text.includes("trainer-store"), false);
  }
  const marker = "UPDATE sessions SET status = 'finished'";
  assert.equal(records.includes(marker), true);
  assert.equal(trainer.includes(marker), false);
  assert.equal(review.includes(marker), false);
  assert.equal(finish.includes(marker), false);
  assert.equal(trainer.includes("export function openTrainer"), true);
  assert.equal((trainer.match(/runSessionReview\(/g) ?? []).length, 2);
});
