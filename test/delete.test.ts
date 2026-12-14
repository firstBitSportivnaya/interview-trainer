import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import type { ModelPort } from "../src/model.ts";
import { openTrainer } from "../src/trainer.ts";
import { startWeb } from "../src/web.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "trainer-delete-"));
  directories.push(directory);
  return directory;
}

function start(directory = tempDirectory(), model?: ModelPort) {
  const trainer = openTrainer(directory, model);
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

/** Записанная модель: разбор без числовой оценки и без фактов. */
function reviewModel(): ModelPort {
  return {
    async *complete() {
      yield 'Разбор: сессия прошла.\n\nХОД\n{"gaps":[],"covered":[],"watch":[],"divergence":[],"line":"","proposals":[]}';
    },
  };
}

function prepare(trainer: ReturnType<typeof openTrainer>) {
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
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
    customerId: savedCase.caseRecord.customerId,
    dossierId: approved.dossier.id,
  };
}

function sessionFor(prepared: ReturnType<typeof prepare>, keyId: string, role = "аналитик") {
  return {
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик" as const,
    character: "заказчик",
    role,
    executorId: "владелец",
    keyId,
  };
}

test("заказчик удаляется без проектов и не удаляется с проектом", () => {
  const trainer = start();
  const prepared = prepare(trainer);

  assert.deepEqual(trainer.deleteCustomer({ customerId: prepared.customerId }), {
    ok: false,
    reason: "referenced",
  });
  assert.equal(trainer.listCustomers().length, 1);
  assert.equal(trainer.listCases().length, 1);

  assert.deepEqual(trainer.deleteCase({ caseId: prepared.caseId }), { ok: true });
  assert.deepEqual(trainer.listCases(), []);
  assert.deepEqual(trainer.deleteCustomer({ customerId: prepared.customerId }), { ok: true });
  assert.deepEqual(trainer.listCustomers(), []);

  assert.deepEqual(trainer.deleteCustomer({ customerId: prepared.customerId }), {
    ok: false,
    reason: "missing",
  });
  assert.deepEqual(trainer.deleteCustomer({ customerId: prepared.customerId, executorId: "Мария" }), {
    ok: false,
    reason: "forbidden",
  });
});

test("проект без сессий уходит со связанными записями, а с сессией не удаляется", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const prepared = prepare(trainer);
  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "протокол.txt",
      layer: "material",
      extractedText: "ТЕКСТ-ПРОТОКОЛА",
    }).ok,
  );
  assert.ok(trainer.noteUnreadFile({ caseId: prepared.caseId, name: "скан.pdf" }).ok);
  assert.ok(trainer.assignExecutor({ executorId: "Мария", caseId: prepared.caseId }).ok);
  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Спросить про сроки.",
    }).ok,
  );

  assert.deepEqual(trainer.deleteCase({ caseId: prepared.caseId }), { ok: true });
  assert.equal(trainer.readCase(prepared.caseId), undefined);
  assert.deepEqual(
    readdirSync(directory).filter((name) => name.endsWith(".bak")),
    [],
  );
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  try {
    for (const table of [
      "source_files",
      "source_places",
      "unread_files",
      "dossiers",
      "assignments",
      "preparation_notes",
      "preparation_entries",
      "case_characters",
    ]) {
      const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
      assert.equal(row.count, 0, table);
    }
  } finally {
    database.close();
  }

  const restarted = start(directory);
  const withSession = prepare(restarted);
  const opened = restarted.openSession(sessionFor(withSession, withSession.keyId));
  assert.ok(opened.ok);
  assert.deepEqual(restarted.deleteCase({ caseId: withSession.caseId }), {
    ok: false,
    reason: "sessions",
  });
  assert.ok(restarted.readCase(withSession.caseId));
  assert.ok(restarted.readSession(opened.session.id));
  assert.equal(restarted.readReview(opened.session.id), undefined);
});

test("ключ открытой сессии не удаляется, неиспользованный исчезает, у использованного снимается секрет", async () => {
  const directory = tempDirectory();
  const trainer = start(directory, reviewModel());
  const prepared = prepare(trainer);
  const open = trainer.openSession(sessionFor(prepared, prepared.keyId));
  assert.ok(open.ok);
  assert.deepEqual(trainer.deleteKey({ keyId: prepared.keyId }), { ok: false, reason: "open" });
  assert.deepEqual(trainer.deleteKey({ keyId: prepared.keyId, executorId: "Мария" }), {
    ok: false,
    reason: "forbidden",
  });

  assert.ok(
    trainer.saveKey({ ...keyDraft, modelName: "unused-model", secret: "sk-unused-secret-1234" }).ok,
  );
  const unused = trainer.listKeys().find((key) => key.modelName === "unused-model");
  assert.ok(unused);
  assert.deepEqual(trainer.deleteKey({ keyId: unused.id }), { ok: true, removed: "key" });
  assert.equal(trainer.listKeys().some((key) => key.id === unused.id), false);

  assert.ok(trainer.saveKey({ ...keyDraft, modelName: "used-model", secret: "sk-used-secret-5678" }).ok);
  const used = trainer.listKeys().find((key) => key.modelName === "used-model");
  assert.ok(used);
  const finishedSession = trainer.openSession(sessionFor(prepared, used.id, "разработчик"));
  assert.ok(finishedSession.ok);
  const finished = await trainer.finishSession(finishedSession.session.id);
  assert.ok(finished.ok);

  assert.deepEqual(trainer.deleteKey({ keyId: used.id }), { ok: true, removed: "secret" });
  const removed = trainer.listKeys().find((key) => key.id === used.id);
  assert.equal(removed?.secretRemoved, true);
  assert.equal(removed?.secretPreview, "••••");
  assert.equal(removed?.modelName, "used-model");
  assert.ok(trainer.readReview(finishedSession.session.id));

  assert.deepEqual(trainer.openSession(sessionFor(prepared, used.id, "руководитель проекта")), {
    ok: false,
    reason: "missing",
  });
  assert.deepEqual(trainer.deleteKey({ keyId: "нет-такого-ключа" }), { ok: false, reason: "missing" });

  trainer.close();
  const restarted = start(directory);
  const kept = restarted.listKeys().find((key) => key.id === used.id);
  assert.equal(kept?.secretRemoved, true);
  assert.equal(kept?.modelName, "used-model");
  assert.ok(restarted.readReview(finishedSession.session.id));
  assert.deepEqual(restarted.openSession(sessionFor(prepared, used.id, "руководитель проекта")), {
    ok: false,
    reason: "missing",
  });
});

test("файл удаляется в любой момент, а досье и снимок сессии сохраняют текст", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const prepared = prepare(trainer);
  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "план.txt",
      layer: "material",
      extractedText: "ТЕКСТ-ПЛАНА",
    }).ok,
  );
  const dossier = trainer.readApprovedDossier(prepared.caseId);
  assert.ok(dossier);
  const approved = trainer.approveDossier(dossier);
  assert.ok(approved.ok);
  prepared.dossierId = approved.dossier.id;
  const fileId = trainer.listSourceFiles(prepared.caseId)[0]?.id;
  assert.ok(fileId);
  const opened = trainer.openSession(sessionFor(prepared, prepared.keyId));
  assert.ok(opened.ok);

  assert.deepEqual(trainer.deleteSourceFile({ fileId }), { ok: true });
  assert.deepEqual(trainer.listSourceFiles(prepared.caseId), []);
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.material, "Склад принимает паллеты.");
  assert.ok(trainer.readSession(opened.session.id));
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  try {
    const rows = database
      .prepare("SELECT extracted_text FROM session_files WHERE session_id = ?")
      .all(opened.session.id) as { extracted_text: string }[];
    assert.deepEqual(
      rows.map((row) => row.extracted_text),
      ["ТЕКСТ-ПЛАНА"],
    );
  } finally {
    database.close();
  }

  const restarted = start(directory);
  assert.equal(restarted.readSession(opened.session.id)?.status, "open");
  assert.deepEqual(restarted.deleteSourceFile({ fileId }), { ok: false, reason: "missing" });
  assert.deepEqual(restarted.deleteSourceFile({ fileId, executorId: "Мария" }), {
    ok: false,
    reason: "forbidden",
  });
});

test("версия досье удаляется только старше текущей и не из сессии", () => {
  const trainer = start();
  const prepared = prepare(trainer);
  const opened = trainer.openSession(sessionFor(prepared, prepared.keyId));
  assert.ok(opened.ok);
  const second = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Вторая версия.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(second.ok);
  const third = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Третья версия.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(third.ok);

  assert.deepEqual(trainer.deleteDossier({ dossierId: third.dossier.id }), {
    ok: false,
    reason: "current",
  });
  assert.deepEqual(trainer.deleteDossier({ dossierId: prepared.dossierId }), { ok: false, reason: "used" });
  assert.deepEqual(trainer.deleteDossier({ dossierId: second.dossier.id }), { ok: true });
  assert.equal(trainer.readDossier(second.dossier.id), undefined);
  assert.deepEqual(
    trainer.listDossiers(prepared.caseId).map((dossier) => dossier.id),
    [third.dossier.id, prepared.dossierId],
  );
  assert.deepEqual(trainer.deleteDossier({ dossierId: second.dossier.id }), { ok: false, reason: "missing" });
  assert.deepEqual(trainer.deleteDossier({ dossierId: second.dossier.id, executorId: "Мария" }), {
    ok: false,
    reason: "forbidden",
  });
});

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test("страница называет запись, а без подтверждения ничего не удаляет", async () => {
  const trainer = start();
  const prepared = prepare(trainer);
  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const cases = await (await fetch(`${base}/cases`)).text();
    assert.equal(cases.includes("Удалить заказчика"), true);
    assert.equal(cases.includes("Удалить заказчика «Север»?"), true);

    const page = await (await fetch(`${base}/cases/${prepared.caseId}`)).text();
    assert.equal(page.includes("Удалить проект «Внедрение склада»?"), true);
    assert.equal(page.includes("Удалить версию"), false);

    const refused = await fetch(`${base}/cases/${prepared.caseId}/delete`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(),
    });
    assert.equal(refused.status, 303);
    assert.equal(refused.headers.get("location"), `/cases/${prepared.caseId}?deleteError=confirm`);
    assert.ok(trainer.readCase(prepared.caseId));

    const answered = await (await fetch(`${base}/cases/${prepared.caseId}?deleteError=confirm`)).text();
    assert.equal(answered.includes("Подтвердите удаление."), true);
  } finally {
    await close(server);
  }
});

test("подтверждённое удаление убирает запись и говорит, что осталось", async () => {
  const trainer = start(tempDirectory(), reviewModel());
  const prepared = prepare(trainer);
  assert.ok(trainer.saveKey({ ...keyDraft, modelName: "used-model", secret: "sk-used-secret-5678" }).ok);
  const keys = trainer.listKeys();
  const firstKey = keys[0];
  const secondKey = keys[1];
  assert.ok(firstKey && secondKey);
  const opened = trainer.openSession(sessionFor(prepared, secondKey.id));
  assert.ok(opened.ok);
  const second = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Вторая версия.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(second.ok);
  const third = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Третья версия.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(third.ok);
  const finished = await trainer.finishSession(opened.session.id);
  assert.ok(finished.ok);
  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "план.txt",
      layer: "material",
      extractedText: "ТЕКСТ-ПЛАНА",
    }).ok,
  );
  const fileId = trainer.listSourceFiles(prepared.caseId)[0]?.id;
  assert.ok(fileId);
  const extra = trainer.saveCase({ customerName: "Юг", title: "Пустой проект" });
  assert.ok(extra.ok);

  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const post = (path: string, body: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body),
      });

    const withoutConfirm = await post("/keys/delete", { keyId: firstKey.id });
    assert.equal(withoutConfirm.headers.get("location"), "/keys?deleteError=confirm");
    assert.ok(trainer.listKeys().some((key) => key.id === firstKey.id));

    const deletedKey = await post("/keys/delete", { keyId: firstKey.id, confirm: "1" });
    assert.equal(deletedKey.headers.get("location"), "/keys?deleted=key");
    assert.equal(trainer.listKeys().some((key) => key.id === firstKey.id), false);

    const deletedSecret = await post("/keys/delete", { keyId: secondKey.id, confirm: "1" });
    assert.equal(deletedSecret.headers.get("location"), "/keys?deleted=key-secret");
    assert.equal(trainer.listKeys().find((key) => key.id === secondKey.id)?.secretRemoved, true);
    const keysPage = await (await fetch(`${base}/keys?deleted=key-secret`)).text();
    assert.equal(keysPage.includes("Секрет ключа удалён."), true);
    assert.equal(keysPage.includes("Секрет удалён"), true);

    const projectRefused = await post(`/cases/${prepared.caseId}/delete`, { confirm: "1" });
    assert.equal(projectRefused.headers.get("location"), `/cases/${prepared.caseId}?deleteError=sessions`);
    assert.ok(trainer.readCase(prepared.caseId));

    const deletedFile = await post(`/cases/${prepared.caseId}/file-delete`, { fileId, confirm: "1" });
    assert.equal(deletedFile.headers.get("location"), `/cases/${prepared.caseId}?deleted=file`);
    assert.deepEqual(trainer.listSourceFiles(prepared.caseId), []);

    const usedVersion = await post(`/cases/${prepared.caseId}/dossier-delete`, {
      dossierId: prepared.dossierId,
      confirm: "1",
    });
    assert.equal(usedVersion.headers.get("location"), `/cases/${prepared.caseId}?deleteError=used`);

    const currentVersion = await post(`/cases/${prepared.caseId}/dossier-delete`, {
      dossierId: third.dossier.id,
      confirm: "1",
    });
    assert.equal(currentVersion.headers.get("location"), `/cases/${prepared.caseId}?deleteError=current`);

    const deletedVersion = await post(`/cases/${prepared.caseId}/dossier-delete`, {
      dossierId: second.dossier.id,
      confirm: "1",
    });
    assert.equal(deletedVersion.headers.get("location"), `/cases/${prepared.caseId}?deleted=dossier`);
    assert.equal(trainer.readDossier(second.dossier.id), undefined);

    assert.equal(
      (await post("/customers/delete", { customerId: prepared.customerId, confirm: "1" })).headers.get("location"),
      "/cases?deleteError=referenced",
    );

    const deletedProject = await post(`/cases/${extra.caseRecord.id}/delete`, { confirm: "1" });
    assert.equal(deletedProject.headers.get("location"), "/cases?deleted=project");
    assert.equal(trainer.listCases().some((item) => item.id === extra.caseRecord.id), false);
    const casesPage = await (await fetch(`${base}/cases?deleted=project`)).text();
    assert.equal(casesPage.includes("Проект удалён вместе с файлами"), true);

    const deletedCustomer = await post("/customers/delete", {
      customerId: extra.caseRecord.customerId,
      confirm: "1",
    });
    assert.equal(deletedCustomer.headers.get("location"), "/cases?deleted=customer");
    assert.equal(trainer.listCustomers().some((customer) => customer.id === extra.caseRecord.customerId), false);

    const page = await (await fetch(`${base}/cases/${prepared.caseId}?deleted=file`)).text();
    assert.equal(page.includes("Файл удалён."), true);
  } finally {
    await close(server);
  }
});
