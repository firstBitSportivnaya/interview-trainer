import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import type { ModelPort } from "../src/model.ts";
import { openTrainer, STORE_VERSION } from "../src/trainer.ts";
import { renderCase } from "../src/web-pages.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "file-list-reads-"));
  directories.push(directory);
  return directory;
}

function start(directory = tempDirectory(), model?: ModelPort) {
  const trainer = openTrainer(directory, model);
  opened.push(trainer);
  return { trainer, directory };
}

function startCase() {
  const { trainer, directory } = start();
  const saved = trainer.saveCase({ customerName: "Север", title: "Склад" });
  assert.ok(saved.ok);
  return { trainer, directory, caseId: saved.caseRecord.id };
}

function addFiles(
  trainer: ReturnType<typeof openTrainer>,
  caseId: string,
  count: number,
  startIndex = 0,
): void {
  for (let index = startIndex; index < startIndex + count; index += 1) {
    const layer = index % 3 === 0 ? "material" : index % 3 === 1 ? "serviceLayer" : "crib";
    const added = trainer.addSourceFile({
      caseId,
      name: `файл-${index}.txt`,
      layer,
      extractedText: `Текст ${index}`,
      places: [{ slide: 1 }, { slide: 2 }],
    });
    assert.ok(added.ok);
  }
}

const originalPrepare = DatabaseSync.prototype.prepare;

function measured<T>(action: () => T): { sql: string[]; value: T } {
  const sql: string[] = [];
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, statement: string) {
    sql.push(String(statement).replace(/\s+/g, " ").trim());
    return originalPrepare.call(this, statement);
  } as typeof DatabaseSync.prototype.prepare;
  try {
    return { sql, value: action() };
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }
}

function countMatching(statements: readonly string[], marker: string): number {
  return statements.filter((statement) => statement.includes(marker)).length;
}

function version(directory: string): number {
  const database = new DatabaseSync(join(directory, "store.sqlite"));
  try {
    const row = database.prepare("PRAGMA user_version").get() as { user_version: number };
    return row.user_version;
  } finally {
    database.close();
  }
}

after(() => {
  for (const trainer of opened) {
    trainer.close();
  }
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("перечень на 1 и 100 файлах стоит одинаково и не читает текст и места", () => {
  const { trainer } = start();
  const first = trainer.saveCase({ customerName: "Север", title: "Один файл" });
  const second = trainer.saveCase({ customerName: "Север", title: "Сто файлов" });
  assert.ok(first.ok);
  assert.ok(second.ok);
  const oneCase = first.caseRecord.id;
  const hundredCase = second.caseRecord.id;
  addFiles(trainer, oneCase, 1);
  addFiles(trainer, hundredCase, 100);

  const listOne = measured(() => trainer.listSourceFiles(oneCase));
  const listHundred = measured(() => trainer.listSourceFiles(hundredCase));
  assert.equal(listOne.value.length, 1);
  assert.equal(listHundred.value.length, 100);
  assert.equal(listOne.sql.length, listHundred.sql.length);
  for (const statement of [...listOne.sql, ...listHundred.sql]) {
    assert.equal(statement.includes("extracted_text"), false);
    assert.equal(statement.includes("source_places"), false);
  }

  const oneItem = trainer.listCases().find((item) => item.id === oneCase);
  const hundredItem = trainer.listCases().find((item) => item.id === hundredCase);
  assert.ok(oneItem);
  assert.ok(hundredItem);
  const pageOne = measured(() => renderCase(trainer, oneItem));
  const pageHundred = measured(() => renderCase(trainer, hundredItem));
  const filesOne = countMatching(pageOne.sql, "source_files");
  const filesHundred = countMatching(pageHundred.sql, "source_files");
  assert.equal(filesOne, 1);
  assert.equal(filesHundred, 1);
  for (const statement of [...pageOne.sql, ...pageHundred.sql]) {
    if (statement.includes("source_files")) {
      assert.equal(statement.includes("extracted_text"), false);
    }
  }
  assert.equal(countMatching(pageOne.sql, "source_places"), 0);
  assert.equal(countMatching(pageHundred.sql, "source_places"), 0);
});

test("повтор того же имени берёт число знаков из нового текста", () => {
  const { trainer, caseId } = startCase();
  const name = "эмодзи.txt";
  assert.ok(
    trainer.addSourceFile({ caseId, name, layer: "material", extractedText: "A\u{1F600}" }).ok,
  );
  const item = trainer.listCases().find((row) => row.id === caseId);
  assert.ok(item);
  assert.equal(trainer.listSourceFiles(caseId)[0]?.textUnits, 3);
  assert.equal(renderCase(trainer, item).includes(`${name} — Материал проекта, 3 знаков`), true);
  const next = "abcd";
  assert.ok(trainer.addSourceFile({ caseId, name, layer: "material", extractedText: next }).ok);
  assert.equal(trainer.listSourceFiles(caseId).length, 1);
  assert.equal(trainer.listSourceFiles(caseId)[0]?.textUnits, next.length);
  assert.equal(
    renderCase(trainer, item).includes(`${name} — Материал проекта, ${next.length} знаков`),
    true,
  );
});

test("черновик получает полный текст символа вне базовой плоскости", async () => {
  const prompts: string[] = [];
  const { trainer } = start(tempDirectory(), {
    async *complete(call) {
      prompts.push(call.messages.map((message) => message.text).join("\n"));
      yield JSON.stringify({ material: "Факт", serviceLayer: "", crib: "" });
    },
  });
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-V9MG",
    }).ok,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Склад" });
  assert.ok(saved.ok);
  const text = "A\u{1F600}";
  assert.ok(
    trainer.addSourceFile({
      caseId: saved.caseRecord.id,
      name: "эмодзи.txt",
      layer: "material",
      extractedText: text,
    }).ok,
  );
  const drafted = await trainer.draftDossier({
    caseId: saved.caseRecord.id,
    keyId,
    material: "",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(drafted.ok);
  assert.equal(prompts.some((prompt) => prompt.includes(text)), true);
});

test("файл с символом вне базовой плоскости показывает прежнее число знаков", () => {
  const { trainer, caseId } = startCase();
  const text = "A\u{1F600}";
  assert.ok(trainer.addSourceFile({ caseId, name: "эмодзи.txt", layer: "material", extractedText: text }).ok);
  const item = trainer.listCases().find((row) => row.id === caseId);
  assert.ok(item);
  const html = renderCase(trainer, item);
  assert.equal(html.includes("эмодзи.txt — Материал проекта, 3 знаков"), true);
  assert.equal(html.includes("Файлы 3 знаков."), true);
  assert.equal(trainer.listSourceFiles(caseId)[0]?.textUnits, 3);
});

test("пустой проект показывает прежнюю фразу списка файлов", () => {
  const { trainer, caseId } = startCase();
  const item = trainer.listCases().find((row) => row.id === caseId);
  assert.ok(item);
  const html = renderCase(trainer, item);
  assert.equal(html.includes("Файлов проекта пока нет."), true);
});

test("неизвестный проект даёт пустой перечень и не читает файлы", () => {
  const { trainer } = startCase();
  const result = measured(() => trainer.listSourceFiles("нет-такого-проекта"));
  assert.deepEqual(result.value, []);
  assert.equal(result.sql.some((statement) => statement.includes("source_files")), false);
});

test("полное чтение по-прежнему отдаёт текст и места слайдов", () => {
  const { trainer, caseId } = startCase();
  const text = "A\u{1F600} полный текст";
  assert.ok(
    trainer.addSourceFile({
      caseId,
      name: "полный.txt",
      layer: "material",
      extractedText: text,
      places: [{ slide: 1 }, { slide: 2 }],
    }).ok,
  );
  const full = trainer.readSourceFiles(caseId);
  assert.equal(full.length, 1);
  assert.equal(full[0]?.extractedText, text);
  assert.deepEqual(full[0]?.places, [{ slide: 1 }, { slide: 2 }]);
});

test("шаг 10 заполняет text_units длиной строки и сохраняет текст", () => {
  const { trainer, directory, caseId } = startCase();
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-V9MG",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const approved = trainer.approveDossier({
    caseId,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(approved.ok);
  const text = "A\u{1F600}";
  assert.ok(
    trainer.addSourceFile({
      caseId,
      name: "эмодзи.txt",
      layer: "material",
      extractedText: text,
    }).ok,
  );
  const session = trainer.openSession({
    caseId,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(session.ok);
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  try {
    database.exec("ALTER TABLE source_files DROP COLUMN text_units; PRAGMA user_version = 9;");
  } finally {
    database.close();
  }

  const { trainer: migrated } = start(directory);
  assert.equal(version(directory), STORE_VERSION);
  assert.equal(STORE_VERSION, 10);
  assert.equal(text.length, 3);
  assert.equal(migrated.listSourceFiles(caseId)[0]?.textUnits, 3);
  const full = migrated.readSourceFiles(caseId);
  assert.equal(full[0]?.extractedText, text);
  assert.equal(migrated.readCase(caseId)?.title, "Склад");
  assert.equal(migrated.readApprovedDossier(caseId)?.id, approved.dossier.id);
  assert.equal(migrated.readSession(session.session.id)?.status, "open");
  assert.equal(migrated.listKeys()[0]?.id, keyId);
});
