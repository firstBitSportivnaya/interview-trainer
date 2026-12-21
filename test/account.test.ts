import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { ModelFailure, type ModelPort } from "../src/model.ts";
import {
  openTrainer,
  STORE_VERSION,
  type EntranceActor,
  type SpeechEvent,
} from "../src/trainer.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "trainer-account-"));
  directories.push(directory);
  return directory;
}

function startEntrance(directory = tempDirectory(), model?: ModelPort) {
  const trainer = openTrainer(directory, model, undefined, { entrance: true });
  opened.push(trainer);
  return trainer;
}

after(() => {
  for (const trainer of opened) {
    try {
      trainer.close();
    } catch {
      // Уже закрыто тестом.
    }
  }
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function take(events: AsyncIterable<SpeechEvent>): Promise<SpeechEvent[]> {
  const list: SpeechEvent[] = [];
  for await (const event of events) {
    list.push(event);
  }
  return list;
}

const keyDraft = {
  protocol: "anthropic" as const,
  baseAddress: "https://api.anthropic.com",
  modelName: "claude-sonnet",
  secret: "sk-ant-api03-secret-ENTR",
};

function actorOf(login: string, role: EntranceActor["role"], executorId: string): EntranceActor {
  return { login, role, executorId };
}

function base(directory = tempDirectory(), model?: ModelPort) {
  const trainer = startEntrance(directory, model);
  const first = trainer.createFirstAdministrator({ login: "admin", password: "adminpass1" });
  assert.ok(first.ok);
  const admin = actorOf("admin", "администратор", "владелец");
  assert.equal(first.account.executorId, admin.executorId);
  assert.equal(first.account.role, "администратор");
  assert.equal(first.account.state, "действует");
  assert.deepEqual(trainer.saveKey({ ...keyDraft, actor: admin }), { ok: true });
  const keyId = trainer.listKeys(admin)[0]?.id;
  assert.ok(keyId);
  const leaderAccount = trainer.createAccount({
    actor: admin,
    login: "lead",
    password: "leadpass1",
    role: "руководитель",
  });
  assert.ok(leaderAccount.ok);
  const executorAccount = trainer.createAccount({
    actor: admin,
    login: "work",
    password: "workpass1",
    role: "исполнитель",
  });
  assert.ok(executorAccount.ok);
  const leader = actorOf("lead", "руководитель", leaderAccount.account.executorId);
  const executor = actorOf("work", "исполнитель", executorAccount.account.executorId);
  assert.notEqual(leader.executorId, "владелец");
  assert.notEqual(executor.executorId, "владелец");
  assert.notEqual(leader.executorId, executor.executorId);
  const savedCase = trainer.saveCase({ customerName: "Север", title: "Склад", actor: leader });
  assert.ok(savedCase.ok);
  const caseId = savedCase.caseRecord.id;
  const approved = trainer.approveDossier({
    caseId,
    material: "Склад принимает паллеты.",
    serviceLayer: "МАРКЕР-СЛУЖЕБНОГО-СЛОЯ",
    crib: "Спросить про сроки.",
    actor: leader,
  });
  assert.ok(approved.ok);
  const dossierId = approved.dossier.id;
  return {
    trainer,
    directory,
    admin,
    leader,
    executor,
    leaderAccount: leaderAccount.account,
    executorAccount: executorAccount.account,
    keyId,
    caseId,
    dossierId,
  };
}

test("схема 11 хранит учётные записи и входы, пароль и знак лежат сверками", () => {
  const directory = tempDirectory();
  const trainer = startEntrance(directory);
  assert.equal(STORE_VERSION, 11);
  const first = trainer.createFirstAdministrator({ login: "admin", password: "adminpass1" });
  assert.ok(first.ok);
  assert.equal(first.account.executorId, "владелец");
  assert.deepEqual(trainer.createFirstAdministrator({ login: "second", password: "secondpass" }), {
    ok: false,
    reason: "forbidden",
  });
  assert.deepEqual(trainer.listAccounts(), []);
  const admin = actorOf("admin", "администратор", "владелец");

  const short = trainer.createAccount({
    actor: admin,
    login: "lead",
    password: "short",
    role: "руководитель",
  });
  assert.deepEqual(short, { ok: false, reason: "password" });
  assert.equal(trainer.listAccounts(admin).length, 1);

  const created = trainer.createAccount({
    actor: admin,
    login: "lead",
    password: "leadpass1",
    role: "руководитель",
  });
  assert.ok(created.ok);
  assert.notEqual(created.account.executorId, "владелец");

  const wrongPassword = trainer.openEntrance({ login: "admin", password: "wrongpass1" });
  const unknownLogin = trainer.openEntrance({ login: "nobody", password: "adminpass1" });
  assert.deepEqual(wrongPassword, { ok: false, reason: "refused" });
  assert.deepEqual(unknownLogin, wrongPassword);
  assert.equal(JSON.stringify(wrongPassword).includes("adminpass1"), false);
  assert.equal(JSON.stringify(unknownLogin).includes("scrypt"), false);

  const opened = trainer.openEntrance({ login: "  admin  ", password: "adminpass1" });
  assert.ok(opened.ok);
  assert.deepEqual(opened.actor, admin);
  assert.equal(opened.token.length, 64);
  assert.equal(JSON.stringify(opened).includes("scrypt"), false);
  assert.deepEqual(trainer.openEntrance({ login: "Admin", password: "adminpass1" }), {
    ok: false,
    reason: "refused",
  });
  assert.deepEqual(trainer.resumeEntrance(opened.token), admin);
  assert.deepEqual(trainer.resumeEntrance("чужой-знак"), undefined);
  assert.equal(trainer.endEntrance(opened.token), true);
  assert.equal(trainer.resumeEntrance(opened.token), undefined);
  assert.equal(trainer.endEntrance(opened.token), false);

  const database = new DatabaseSync(join(directory, "store.sqlite"), { readOnly: true });
  try {
    const accountRow = database
      .prepare("SELECT login, role, state, secret_verifier, executor_id FROM accounts WHERE login = 'admin'")
      .get() as Record<string, string>;
    assert.equal(accountRow.role, "администратор");
    assert.equal(accountRow.state, "действует");
    assert.equal(accountRow.executor_id, "владелец");
    assert.equal(accountRow.secret_verifier.startsWith("scrypt$"), true);
    assert.equal(accountRow.secret_verifier.includes("adminpass1"), false);
    const entranceRows = database.prepare("SELECT account_login, token_verifier, ended FROM entrances").all() as Array<
      Record<string, string | null>
    >;
    assert.equal(entranceRows.length, 1);
    assert.equal(
      entranceRows[0]?.token_verifier,
      createHash("sha256").update(opened.token).digest("hex"),
    );
    assert.equal(entranceRows[0]?.token_verifier === opened.token, false);
    assert.notEqual(entranceRows[0]?.ended, null);
  } finally {
    database.close();
  }
  const pageJson = JSON.stringify(trainer.listAccounts(admin));
  assert.equal(pageJson.includes("scrypt"), false);
  assert.equal(pageJson.includes("secret"), false);
  assert.equal(pageJson.includes("adminpass1"), false);
});

test("миграция 11 добавляет таблицы поверх версии 10 и не трогает ключи", () => {
  const directory = tempDirectory();
  const trainer = startEntrance(directory);
  const admin = actorOf("admin", "администратор", "владелец");
  assert.ok(trainer.createFirstAdministrator({ login: "admin", password: "adminpass1" }).ok);
  assert.ok(trainer.saveKey({ ...keyDraft, actor: admin }).ok);
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database.exec("DROP TABLE entrances; DROP TABLE accounts; PRAGMA user_version = 10;");
  database.close();

  const migrated = startEntrance(directory);
  assert.equal(migrated.hasActingAdministrator(), false);
  assert.ok(migrated.createFirstAdministrator({ login: "admin", password: "adminpass2" }).ok);
  const check = new DatabaseSync(join(directory, "store.sqlite"), { readOnly: true });
  try {
    const version = (check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    assert.equal(version, STORE_VERSION);
    const tables = check
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('accounts', 'entrances') ORDER BY name")
      .all() as Array<{ name: string }>;
    assert.deepEqual(
      tables.map((row) => row.name),
      ["accounts", "entrances"],
    );
    const keys = check.prepare("SELECT count(*) AS total FROM keys").get() as { total: number };
    assert.equal(keys.total, 1);
  } finally {
    check.close();
  }
});

test("администратор ведёт людей, последнего администратора не отключить, отключённый не входит", () => {
  const prepared = base();
  const { trainer, admin, leader, executor, keyId, caseId } = prepared;

  const openedAdmin = trainer.openEntrance({ login: "admin", password: "adminpass1" });
  assert.ok(openedAdmin.ok);
  assert.deepEqual(trainer.changeRole({ actor: admin, login: "admin", role: "исполнитель" }), { ok: false, reason: "lastAdmin" });
  assert.deepEqual(trainer.disableAccount({ actor: admin, login: "admin" }), {
    ok: false,
    reason: "lastAdmin",
  });
  assert.ok(trainer.resumeEntrance(openedAdmin.token));

  const secondAdminAccount = trainer.createAccount({
    actor: admin,
    login: "admin2",
    password: "admin2pass",
    role: "администратор",
  });
  assert.ok(secondAdminAccount.ok);
  assert.notEqual(secondAdminAccount.account.executorId, "владелец");
  const secondAdmin = actorOf("admin2", "администратор", secondAdminAccount.account.executorId);
  assert.deepEqual(trainer.disableAccount({ actor: admin, login: "admin" }), { ok: true });
  assert.equal(trainer.resumeEntrance(openedAdmin.token), undefined);
  assert.deepEqual(trainer.openEntrance({ login: "admin", password: "adminpass1" }), {
    ok: false,
    reason: "refused",
  });
  assert.ok(trainer.listAccounts(secondAdmin).some((item) => item.login === "admin" && item.state === "отключена"));

  const roleSession = trainer.openRoleSession({
    role: "аналитик",
    executorId: executor.executorId,
    keyId,
    actor: executor,
  });
  assert.ok(roleSession.ok);
  assert.deepEqual(trainer.changeRole({ actor: secondAdmin, login: "work", role: "руководитель" }), { ok: true });
  assert.deepEqual(trainer.changeRole({ actor: secondAdmin, login: "work", role: "исполнитель" }), { ok: true });
  assert.equal(trainer.readSession(roleSession.session.id, executor)?.id, roleSession.session.id);
  const openedExecutor = trainer.openEntrance({ login: "work", password: "workpass1" });
  assert.ok(openedExecutor.ok);
  assert.deepEqual(trainer.disableAccount({ actor: secondAdmin, login: "work" }), { ok: true });
  assert.equal(trainer.resumeEntrance(openedExecutor.token), undefined);
  assert.deepEqual(trainer.openEntrance({ login: "work", password: "workpass1" }), {
    ok: false,
    reason: "refused",
  });
  assert.deepEqual(trainer.enableAccount({ actor: secondAdmin, login: "work" }), { ok: true });
  assert.equal(trainer.listAccounts(secondAdmin).find((item) => item.login === "work")?.state, "действует");
  assert.ok(trainer.openEntrance({ login: "work", password: "workpass1" }).ok);
  assert.deepEqual(trainer.disableAccount({ actor: secondAdmin, login: "work" }), { ok: true });

  const database = new DatabaseSync(join(prepared.directory, "store.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT status FROM sessions WHERE id = ?").get(roleSession.session.id) as
      | { status: string }
      | undefined;
    assert.equal(row?.status, "open");
  } finally {
    database.close();
  }

  assert.ok(trainer.changePassword({ actor: secondAdmin, login: "lead", password: "newleadpass" }).ok);
  assert.deepEqual(trainer.openEntrance({ login: "lead", password: "leadpass1" }), {
    ok: false,
    reason: "refused",
  });
  assert.ok(trainer.openEntrance({ login: "lead", password: "newleadpass" }).ok);
  assert.deepEqual(
    trainer.changePassword({ actor: secondAdmin, login: "lead", password: "short" }),
    { ok: false, reason: "password" },
  );
  assert.ok(trainer.openEntrance({ login: "lead", password: "newleadpass" }).ok);

  assert.deepEqual(trainer.createAccount({ actor: leader, login: "x", password: "password1", role: "исполнитель" }), {
    ok: false,
    reason: "forbidden",
  });
  assert.deepEqual(trainer.changePassword({ actor: leader, login: "lead", password: "password2" }), { ok: true });
  assert.ok(trainer.openEntrance({ login: "lead", password: "password2" }).ok);
  assert.deepEqual(trainer.changePassword({ actor: leader, login: "work", password: "password2" }), { ok: false, reason: "forbidden" });
  assert.deepEqual(trainer.disableAccount({ actor: leader, login: "work" }), {
    ok: false,
    reason: "forbidden",
  });
  assert.equal(
    trainer.listKeys(leader).every((key) => key.secretPreview === "••••"),
    true,
  );
  assert.equal(JSON.stringify(trainer.listKeys(leader)).includes("ENTR"), false);
  assert.equal(JSON.stringify(trainer.listKeys(secondAdmin)).includes(keyDraft.secret), false);
  assert.equal(trainer.listKeys(secondAdmin)[0]?.secretPreview, "••••ENTR");
  assert.equal(caseId.length > 0, true);
});

test("все три роли открывают сессию по роли со своим идентификатором и не подменяют его формой", () => {
  const prepared = base();
  const { trainer, admin, leader, executor, leaderAccount, executorAccount, keyId } = prepared;
  const secondAdminAccount = trainer.createAccount({
    actor: admin,
    login: "admin2",
    password: "admin2pass",
    role: "администратор",
  });
  assert.ok(secondAdminAccount.ok);
  const secondAdmin = actorOf("admin2", "администратор", secondAdminAccount.account.executorId);
  assert.notEqual(leaderAccount.executorId, "владелец");
  assert.notEqual(executorAccount.executorId, "владелец");
  assert.notEqual(secondAdmin.executorId, "владелец");

  for (const [actor, expected] of [
    [admin, "владелец"],
    [secondAdmin, secondAdminAccount.account.executorId],
    [leader, leaderAccount.executorId],
    [executor, executorAccount.executorId],
  ] as const) {
    const opened = trainer.openRoleSession({
      role: "аналитик",
      executorId: "чужой-идентификатор",
      keyId,
      actor,
    });
    assert.ok(opened.ok);
    assert.equal(opened.session.executorId, expected);
  }
});

test("исполнитель открывает сессию проекта только по назначению, администратор и руководитель без него", () => {
  const prepared = base();
  const { trainer, admin, leader, executor, keyId, caseId, dossierId } = prepared;
  const draft = { caseId, dossierId, side: "заказчик", character: "заказчик", role: "аналитик", keyId };

  assert.deepEqual(
    trainer.openSession({ ...draft, executorId: executor.executorId, actor: executor }),
    { ok: false, reason: "assignment" },
  );
  const adminSession = trainer.openSession({ ...draft, executorId: executor.executorId, actor: admin });
  assert.ok(adminSession.ok);
  assert.equal(adminSession.session.executorId, "владелец");
  const leaderSession = trainer.openSession({ ...draft, executorId: executor.executorId, actor: leader });
  assert.ok(leaderSession.ok);
  assert.equal(leaderSession.session.executorId, leader.executorId);

  assert.deepEqual(
    trainer.assignExecutor({ executorId: executor.executorId, caseId, actor: leader }),
    { ok: true },
  );
  assert.deepEqual(
    trainer.assignExecutor({ executorId: "нет-такого", caseId, actor: leader }),
    { ok: false, reason: "missing" },
  );
  assert.deepEqual(
    trainer.assignExecutor({ executorId: executor.executorId, caseId, actor: admin }),
    { ok: true },
  );
  assert.deepEqual(
    trainer.assignExecutor({ executorId: executor.executorId, caseId, actor: executor }),
    { ok: false, reason: "forbidden" },
  );

  const executorSession = trainer.openSession({
    ...draft,
    executorId: admin.executorId,
    actor: executor,
  });
  assert.ok(executorSession.ok);
  assert.equal(executorSession.session.executorId, executor.executorId);
  assert.deepEqual(
    trainer.openSession({ ...draft, executorId: executor.executorId, actor: executor }),
    { ok: false, reason: "open" },
  );
  assert.equal(
    trainer.openSession({ ...draft, role: "разработчик", executorId: executor.executorId, actor: executor }).ok,
    true,
  );

  assert.deepEqual(
    trainer.revokeAssignment({ executorId: executor.executorId, caseId, actor: leader }),
    { ok: true },
  );
  assert.equal(trainer.readSession(executorSession.session.id, executor)?.status, "open");
  assert.equal(trainer.readSession(executorSession.session.id, leader), undefined);
  assert.equal(trainer.readTranscript(executorSession.session.id, leader), undefined);
  assert.equal(trainer.readReview(executorSession.session.id, leader), undefined);
  assert.deepEqual(
    trainer.openSession({ ...draft, role: "технический архитектор", executorId: executor.executorId, actor: executor }),
    { ok: false, reason: "assignment" },
  );
  assert.equal(trainer.readApprovedDossier(caseId, executor), undefined);
  assert.equal(
    trainer.openSession({ ...draft, role: "функциональный архитектор", executorId: leader.executorId, actor: leader }).ok,
    true,
  );
});

test("после перевода первого администратора в исполнители назначение на владельца открывает проект", () => {
  const prepared = base();
  const { trainer, admin, keyId, caseId, dossierId } = prepared;
  const draft = { caseId, dossierId, side: "заказчик", character: "заказчик", role: "аналитик", keyId };
  assert.deepEqual(
    trainer.assignExecutor({ executorId: "владелец", caseId, actor: admin }),
    { ok: false, reason: "missing" },
  );
  const secondAdminAccount = trainer.createAccount({
    actor: admin,
    login: "admin2",
    password: "admin2pass",
    role: "администратор",
  });
  assert.ok(secondAdminAccount.ok);
  const secondAdmin = actorOf("admin2", "администратор", secondAdminAccount.account.executorId);
  assert.deepEqual(trainer.changeRole({ actor: secondAdmin, login: "admin", role: "исполнитель" }), { ok: true });
  const demoted = actorOf("admin", "исполнитель", "владелец");
  assert.deepEqual(
    trainer.openSession({ ...draft, executorId: "владелец", actor: demoted }),
    { ok: false, reason: "assignment" },
  );
  assert.deepEqual(trainer.assignExecutor({ executorId: "владелец", caseId, actor: secondAdmin }), { ok: true });
  assert.deepEqual(trainer.listAssignments(caseId, secondAdmin), [{ executorId: "владелец", caseId }]);
  const opened = trainer.openSession({ ...draft, executorId: "владелец", actor: demoted });
  assert.ok(opened.ok);
  assert.equal(opened.session.executorId, "владелец");
});

test("исполнитель не меняет досье, проект и ключи, а служебный слой ему не отдаётся", async () => {
  const prepared = base();
  const { trainer, admin, leader, executor, keyId, caseId, dossierId } = prepared;
  assert.ok(trainer.assignExecutor({ executorId: executor.executorId, caseId, actor: leader }).ok);

  const approvedForExecutor = trainer.readApprovedDossier(caseId, executor);
  assert.ok(approvedForExecutor);
  assert.equal(approvedForExecutor.material, "Склад принимает паллеты.");
  assert.equal(approvedForExecutor.serviceLayer, "");
  assert.equal(trainer.readDossier(dossierId, executor)?.serviceLayer, "");
  assert.equal(trainer.listDossiers(caseId, executor)[0]?.serviceLayer, "");
  assert.equal(trainer.readApprovedDossier(caseId, leader)?.serviceLayer, "МАРКЕР-СЛУЖЕБНОГО-СЛОЯ");
  assert.equal(trainer.readApprovedDossier(caseId, admin)?.serviceLayer, "МАРКЕР-СЛУЖЕБНОГО-СЛОЯ");

  assert.deepEqual(
    trainer.approveDossier({
      caseId,
      material: "ЧУЖОЕ ДОСЬЕ",
      serviceLayer: "",
      crib: "",
      actor: executor,
    }),
    { ok: false, reason: "forbidden" },
  );
  assert.equal(trainer.readApprovedDossier(caseId, leader)?.material, "Склад принимает паллеты.");
  assert.deepEqual(
    trainer.saveCase({ customerName: "Юг", title: "Касса", actor: executor }),
    { ok: false, reason: "forbidden" },
  );
  assert.ok(trainer.saveCase({ customerName: "Юг", title: "Касса", actor: admin }).ok);
  assert.deepEqual(
    trainer.addSourceFile({
      caseId,
      name: "план.txt",
      layer: "material",
      extractedText: "Текст",
      actor: executor,
    }),
    { ok: false, reason: "forbidden" },
  );
  assert.deepEqual(trainer.saveKey({ ...keyDraft, actor: leader }), { ok: false, reason: "forbidden" });
  assert.deepEqual(trainer.saveKey({ ...keyDraft, actor: executor }), { ok: false, reason: "forbidden" });
  assert.deepEqual(trainer.deleteKey({ keyId, actor: executor }), { ok: false, reason: "forbidden" });
  assert.deepEqual(trainer.setPortfolioSent(caseId, true, executor), { ok: false, reason: "forbidden" });
  assert.deepEqual(
    await trainer.draftDossier({ caseId, keyId, material: "", serviceLayer: "", crib: "", actor: executor }),
    { ok: false, reason: "forbidden" },
  );

  const materialFile = trainer.addSourceFile({
    caseId,
    name: "материал.txt",
    layer: "material",
    extractedText: "МАТЕРИАЛ-ФАЙЛА",
    actor: leader,
  });
  assert.ok(materialFile.ok);
  const serviceFile = trainer.addSourceFile({
    caseId,
    name: "служебный.txt",
    layer: "serviceLayer",
    extractedText: "СЛУЖЕБНЫЙ-ФАЙЛ",
    actor: leader,
  });
  assert.ok(serviceFile.ok);
  const executorFiles = trainer.readSourceFiles(caseId, executor);
  assert.equal(executorFiles.some((file) => file.name === "служебный.txt"), false);
  assert.equal(executorFiles.some((file) => file.name === "материал.txt"), true);
  assert.equal(trainer.readSourceFiles(caseId, leader).some((file) => file.name === "служебный.txt"), true);
  assert.equal(executorFiles.some((file) => file.extractedText.includes("СЛУЖЕБНЫЙ-ФАЙЛ")), false);
});

test("чужие стенограмма, ход подготовки и профиль закрыты, свой профиль и подготовка открыты", async () => {
  const prepared = base();
  const { trainer, leader, executor, keyId, caseId, dossierId } = prepared;
  assert.ok(trainer.assignExecutor({ executorId: executor.executorId, caseId, actor: leader }).ok);
  assert.deepEqual(
    trainer.saveProfile({
      resume: "Резюме исполнителя",
      portfolio: "Портфолио исполнителя",
      cases: "Кейс исполнителя",
      executorId: leader.executorId,
      actor: executor,
    }),
    { ok: true },
  );
  assert.equal(trainer.readProfile(undefined, executor)?.resume, "Резюме исполнителя");
  assert.equal(trainer.readProfile(leader.executorId, executor), undefined);
  assert.equal(trainer.readProfile(executor.executorId, leader), undefined);
  assert.equal(trainer.readProfile(undefined, leader)?.resume, "");

  const opened = trainer.openSession({
    caseId,
    dossierId,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: executor.executorId,
    keyId,
    actor: executor,
  });
  assert.ok(opened.ok);
  const ownTranscript = trainer.readTranscript(opened.session.id, executor);
  assert.deepEqual(ownTranscript, []);
  assert.equal(trainer.readTranscript(opened.session.id, leader), undefined);
  assert.equal(trainer.readSession(opened.session.id, leader), undefined);
  assert.equal(trainer.readReview(opened.session.id, leader), undefined);
  assert.deepEqual(await trainer.finishSession(opened.session.id, leader), {
    ok: false,
    reason: "forbidden",
  });
  const foreignReply = await take(trainer.reply(opened.session.id, "Чужая реплика", undefined, leader));
  assert.equal(foreignReply[0]?.kind, "failure");
  assert.deepEqual(trainer.readTranscript(opened.session.id, executor), []);

  const written = trainer.writePreparation({
    caseId,
    role: "аналитик",
    executorId: leader.executorId,
    note: "МАРКЕР-ПОДГОТОВКИ",
    actor: executor,
  });
  assert.ok(written.ok);
  assert.equal(written.preparation.executorId, executor.executorId);
  assert.ok(trainer.writeRolePreparation({ role: "аналитик", note: "Заметка", actor: executor }).ok);
  assert.equal(trainer.readPreparation(caseId, "аналитик", executor.executorId, executor)?.notes[0], "МАРКЕР-ПОДГОТОВКИ");
  assert.equal(trainer.readPreparation(caseId, "аналитик", executor.executorId, leader), undefined);
  assert.deepEqual(trainer.readPreparationEntries(caseId, "аналитик", executor.executorId, leader), []);
  assert.deepEqual(trainer.readPreparationEntries(caseId, "аналитик", executor.executorId, executor), []);
  assert.equal(trainer.readRolePreparation("аналитик", "", "", executor.executorId, leader), undefined);
  assert.equal(trainer.readRolePreparation("аналитик", "", "", executor.executorId, executor)?.notes[0], "Заметка");
  assert.deepEqual(trainer.readRolePreparationEntries("аналитик", "", "", executor.executorId, leader), []);
  assert.equal(trainer.readPreparationEntry("нет-такой", executor), undefined);
});

test("остановка сохраняет учётную запись, вход и сессию, а оборванная речь персонажа не дописывается", async () => {
  const model: ModelPort = {
    async *complete(call) {
      if (call.messages[0]?.text.includes("Моя реплика")) {
        throw new ModelFailure("model", "busy");
      }
      yield "Речь персонажа";
    },
  };
  const directory = tempDirectory();
  const prepared = base(directory, model);
  const { trainer, admin, leader, executor, keyId, caseId, dossierId } = prepared;
  assert.ok(trainer.assignExecutor({ executorId: executor.executorId, caseId, actor: leader }).ok);
  const session = trainer.openSession({
    caseId,
    dossierId,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: executor.executorId,
    keyId,
    actor: executor,
  });
  assert.ok(session.ok);
  const logged = trainer.openEntrance({ login: "work", password: "workpass1" });
  assert.ok(logged.ok);
  const events = await take(trainer.reply(session.session.id, "Моя реплика", undefined, executor));
  assert.equal(events[0]?.kind, "failure");
  const before = trainer.readTranscript(session.session.id, executor);
  assert.equal(before?.length, 1);
  assert.equal(before?.[0]?.speaker, "исполнитель");
  assert.equal(before?.[0]?.text, "Моя реплика");

  assert.throws(
    () => openTrainer(directory, model, undefined, { entrance: true }),
    /уже открыто/,
  );
  trainer.close();

  const restarted = startEntrance(directory, model);
  assert.deepEqual(restarted.resumeEntrance(logged.token), executor);
  assert.equal(restarted.readSession(session.session.id, executor)?.status, "open");
  const afterRestart = restarted.readTranscript(session.session.id, executor);
  assert.deepEqual(afterRestart, before);
  assert.ok(restarted.openEntrance({ login: "admin", password: "adminpass1" }).ok);
  assert.ok(restarted.listAccounts(admin).some((item) => item.login === "lead"));
  restarted.close();
  const reopened = openTrainer(directory, model, undefined, { entrance: true });
  opened.push(reopened);
  assert.ok(reopened.resumeEntrance(logged.token));
});

test("обычное открытие не пускает режим входа в то же хранилище", () => {
  const directory = tempDirectory();
  const ordinary = openTrainer(directory);
  const shared = openTrainer(directory);
  opened.push(ordinary, shared);
  assert.throws(() => openTrainer(directory, undefined, undefined, { entrance: true }), /уже открыто/);
  shared.close();
  ordinary.close();
  const entrance = openTrainer(directory, undefined, undefined, { entrance: true });
  opened.push(entrance);
  assert.equal(entrance.inEntranceMode(), true);
});

test("файл блокировки занимает живой чужой процесс и забирается у мёртвого", async () => {
  const directory = tempDirectory();
  const trainer = startEntrance(directory);
  trainer.close();
  const lockFile = join(directory, "store.sqlite.lock");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  try {
    writeFileSync(lockFile, String(child.pid));
    assert.throws(
      () => openTrainer(directory, undefined, undefined, { entrance: true }),
      /уже открыто/,
    );
  } finally {
    child.kill();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });
  }
  writeFileSync(lockFile, String(child.pid));
  const stolen = startEntrance(directory);
  assert.equal(stolen.hasActingAdministrator(), false);
  stolen.close();
});

test("пустой файл блокировки не забирается", () => {
  const directory = tempDirectory();
  const trainer = startEntrance(directory);
  trainer.close();
  writeFileSync(join(directory, "store.sqlite.lock"), "");
  assert.throws(
    () => openTrainer(directory, undefined, undefined, { entrance: true }),
    /уже открыто/,
  );
  assert.throws(
    () => openTrainer(directory, undefined, undefined, { entrance: true }),
    /уже открыто/,
  );
});

test("смена пароля сразу делает прежний неверным, а короткий пароль не записывается", () => {
  const prepared = base();
  const { trainer, admin, leader } = prepared;
  assert.deepEqual(
    trainer.changePassword({ actor: admin, login: "lead", password: "short" }),
    { ok: false, reason: "password" },
  );
  assert.deepEqual(
    trainer.changePassword({ actor: admin, login: "lead", password: "😀😀😀😀" }),
    { ok: false, reason: "password" },
  );
  assert.ok(trainer.changePassword({ actor: admin, login: "lead", password: "12345678" }).ok);
  assert.ok(trainer.openEntrance({ login: "lead", password: "12345678" }).ok);
  assert.ok(trainer.changePassword({ actor: admin, login: "lead", password: "leadpass1" }).ok);
  assert.ok(trainer.openEntrance({ login: "lead", password: "leadpass1" }).ok);
  assert.ok(trainer.changePassword({ actor: admin, login: "lead", password: "leadpass2" }).ok);
  assert.deepEqual(trainer.openEntrance({ login: "lead", password: "leadpass1" }), {
    ok: false,
    reason: "refused",
  });
  assert.ok(trainer.openEntrance({ login: "lead", password: "leadpass2" }).ok);
  assert.equal(leader.executorId.length > 0, true);
});
