import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { openTrainer, STORE_VERSION } from "../src/trainer.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "trainer-role-"));
  directories.push(directory);
  return directory;
}

function start(directory = tempDirectory()) {
  const trainer = openTrainer(directory);
  opened.push(trainer);
  return trainer;
}

after(() => {
  for (const trainer of opened) {
    trainer.close();
  }
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const keyDraft = {
  protocol: "anthropic" as const,
  baseAddress: "https://api.anthropic.com",
  modelName: "claude-sonnet",
  secret: "sk-ant-api03-secret-WXYZ",
};

function saveKey(trainer: ReturnType<typeof openTrainer>): string {
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  return keyId;
}

/** Проект с досье. Сессию проекта тест открывает сам, когда она нужна. */
function prepareProject(trainer: ReturnType<typeof openTrainer>) {
  const keyId = saveKey(trainer);
  const savedCase = trainer.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(savedCase.ok);
  const approved = trainer.approveDossier({
    caseId: savedCase.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  return {
    keyId,
    caseId: savedCase.caseRecord.id,
    dossierId: approved.dossier.id,
  };
}

function openProjectSession(
  trainer: ReturnType<typeof openTrainer>,
  prepared: ReturnType<typeof prepareProject>,
  role = "аналитик",
): string {
  const openedSession = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "заказчик",
    role,
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(openedSession.ok);
  return openedSession.session.id;
}

test("текст роли сохраняется между запусками, а роль вне каталога не принимается", () => {
  const directory = tempDirectory();
  const trainer = start(directory);

  assert.deepEqual(
    trainer.saveRoleText({ role: "функциональный архитектор", text: "Ведёт границы системы." }),
    { ok: true },
  );
  assert.equal(trainer.readRoleText("функциональный архитектор"), "Ведёт границы системы.");
  assert.deepEqual(trainer.saveRoleText({ role: "повар", text: "Чужой текст" }), {
    ok: false,
    reason: "role",
  });
  assert.deepEqual(trainer.saveRoleText({ role: "аналитик", text: "Текст", executorId: "Мария" }), {
    ok: false,
    reason: "forbidden",
  });
  assert.equal(trainer.readRoleText("повар"), "");
  trainer.close();

  const restarted = start(directory);
  assert.equal(restarted.readRoleText("функциональный архитектор"), "Ведёт границы системы.");
  assert.equal(restarted.readRoleText("аналитик"), "");
});

test("сессия по роли открывается без проекта и досье", () => {
  const trainer = start();
  const keyId = saveKey(trainer);

  const opened = trainer.openRoleSession({
    role: "функциональный архитектор",
    configuration: "ERP",
    knowledgeArea: "закупки",
    mustAsk: ["Спросите про сроки", " "],
    executorId: "владелец",
    keyId,
  });
  assert.ok(opened.ok);
  const session = opened.session;
  assert.equal(session.kind, "role");
  assert.equal(session.caseId, "");
  assert.equal(session.dossierId, "");
  assert.equal(session.side, "");
  assert.equal(session.character, "интервьюер по роли");
  assert.equal(session.role, "функциональный архитектор");
  assert.equal(session.configuration, "ERP");
  assert.equal(session.knowledgeArea, "закупки");
  assert.deepEqual(session.mustAsk, ["Спросите про сроки"]);
  assert.deepEqual(trainer.readSession(session.id), session);

  const empty = trainer.openRoleSession({ role: "аналитик", executorId: "владелец", keyId });
  assert.ok(empty.ok);
  assert.equal(empty.session.configuration, "");
  assert.equal(empty.session.knowledgeArea, "");
  assert.deepEqual(empty.session.mustAsk, []);

  assert.deepEqual(
    trainer.openRoleSession({ role: "повар", executorId: "владелец", keyId }),
    { ok: false, reason: "role" },
  );
  assert.deepEqual(
    trainer.openRoleSession({ role: "аналитик", executorId: "владелец", keyId: "нет-ключа" }),
    { ok: false, reason: "missing" },
  );
  assert.deepEqual(
    trainer.openRoleSession({ role: "", executorId: "владелец", keyId }),
    { ok: false, reason: "incomplete" },
  );
  assert.deepEqual(
    trainer.openRoleSession({ role: "аналитик", executorId: "", keyId }),
    { ok: false, reason: "incomplete" },
  );
});

test("ход подготовки по роли отделён уточнением и ходом проекта", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const keyId = saveKey(trainer);
  const savedCase = trainer.saveCase({ customerName: "Север", title: "Склад" });
  assert.ok(savedCase.ok);
  assert.ok(
    trainer.writePreparation({
      caseId: savedCase.caseRecord.id,
      role: "функциональный архитектор",
      executorId: "владелец",
      note: "ПРОЕКТ",
    }).ok,
  );

  const purchases = trainer.openRoleSession({
    role: "функциональный архитектор",
    configuration: "ERP",
    knowledgeArea: "закупки",
    executorId: "владелец",
    keyId,
  });
  assert.ok(purchases.ok);
  const production = trainer.openRoleSession({
    role: "функциональный архитектор",
    configuration: "ERP",
    knowledgeArea: "производство",
    executorId: "владелец",
    keyId,
  });
  assert.ok(production.ok);

  const written = trainer.writeRolePreparation({
    role: "функциональный архитектор",
    configuration: "ERP",
    knowledgeArea: "закупки",
    executorId: "владелец",
    note: "Спросить про сроки.",
  });
  assert.ok(written.ok);
  assert.deepEqual(written.preparation, {
    role: "функциональный архитектор",
    executorId: "владелец",
    configuration: "ERP",
    knowledgeArea: "закупки",
    notes: ["Спросить про сроки."],
  });

  assert.deepEqual(
    trainer.readRolePreparation("функциональный архитектор", "ERP", "закупки", "владелец")?.notes,
    ["Спросить про сроки."],
  );
  assert.equal(trainer.readRolePreparation("функциональный архитектор", "ERP", "производство", "владелец"), undefined);
  assert.deepEqual(trainer.readPreparation(savedCase.caseRecord.id, "функциональный архитектор", "владелец")?.notes, [
    "ПРОЕКТ",
  ]);
  assert.deepEqual(trainer.writeRolePreparation({ role: "повар", note: "Текст" }), {
    ok: false,
    reason: "role",
  });
  assert.deepEqual(trainer.writeRolePreparation({ role: "аналитик", note: " " }), {
    ok: false,
    reason: "incomplete",
  });

  trainer.close();
  const restarted = start(directory);
  assert.deepEqual(
    restarted.readRolePreparation("функциональный архитектор", "ERP", "закупки", "владелец")?.notes,
    ["Спросить про сроки."],
  );
});

test("сессия по роли не занимает ограничение открытой сессии проекта", () => {
  const trainer = start();
  const prepared = prepareProject(trainer);

  const roleSession = trainer.openRoleSession({
    role: "аналитик",
    configuration: "1С",
    knowledgeArea: "склад",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(roleSession.ok);
  openProjectSession(trainer, prepared, "аналитик");

  const afterProject = trainer.openRoleSession({
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(afterProject.ok);

  const open = trainer.listOpenSessions();
  assert.equal(open.length, 3);
  assert.equal(open.filter((session) => session.kind === "role").length, 2);
  assert.equal(open.filter((session) => session.kind === "project").length, 1);
});

test("хранилище прежней формы получает сессию по роли и сохраняет сессии проекта", () => {
  const directory = tempDirectory();
  const seeded = start(directory);
  const prepared = prepareProject(seeded);
  const projectSessionId = openProjectSession(seeded, prepared);
  seeded.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database
    .prepare("UPDATE sessions SET status = 'finished', review = ? WHERE id = ?")
    .run("Разбор прежней формы", projectSessionId);
  database.exec(`
    CREATE TABLE sessions_v6 (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      dossier_id TEXT NOT NULL REFERENCES dossiers(id),
      side TEXT NOT NULL CHECK (side IN ('заказчик', 'внутренняя команда')),
      character_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('руководитель проекта', 'аналитик', 'функциональный архитектор', 'технический архитектор', 'разработчик')),
      executor_id TEXT NOT NULL,
      key_id TEXT NOT NULL REFERENCES keys(id),
      status TEXT NOT NULL CHECK (status IN ('open', 'finished')),
      review TEXT,
      created_at TEXT NOT NULL DEFAULT '',
      review_facts TEXT NOT NULL DEFAULT ''
    ) STRICT;
    INSERT INTO sessions_v6 (
      id, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, review, created_at, review_facts
    )
    SELECT id, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, review, created_at, review_facts
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v6 RENAME TO sessions;
    CREATE UNIQUE INDEX sessions_one_open
      ON sessions(case_id, role, executor_id)
      WHERE status = 'open';
    DROP TABLE role_texts;
    DROP TABLE role_preparation_notes;
    PRAGMA user_version = 6;
  `);
  database.close();

  const trainer = start(directory);
  const session = trainer.readSession(projectSessionId);
  assert.equal(session?.kind, "project");
  assert.equal(session?.status, "finished");
  assert.equal(session?.caseId, prepared.caseId);
  assert.equal(session?.dossierId, prepared.dossierId);
  assert.equal(session?.configuration, "");
  assert.equal(session?.knowledgeArea, "");
  assert.deepEqual(session?.mustAsk, []);
  assert.equal(trainer.readReview(projectSessionId)?.text, "Разбор прежней формы");
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.id, prepared.dossierId);

  assert.deepEqual(trainer.saveRoleText({ role: "аналитик", text: "Текст роли" }), { ok: true });
  assert.equal(trainer.readRoleText("аналитик"), "Текст роли");
  const roleSession = trainer.openRoleSession({
    role: "аналитик",
    configuration: "1С",
    knowledgeArea: "склад",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(roleSession.ok);
  assert.equal(roleSession.session.kind, "role");
  assert.equal(STORE_VERSION, 11);

  const version = new DatabaseSync(join(directory, "store.sqlite"));
  const stored = version.prepare("PRAGMA user_version").get() as { user_version: number };
  version.close();
  assert.equal(stored.user_version, STORE_VERSION);
});
