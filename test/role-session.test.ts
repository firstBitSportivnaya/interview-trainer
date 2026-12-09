import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import type { ModelPort } from "../src/model.ts";
import { openTrainer } from "../src/trainer.ts";
import { startWeb } from "../src/web.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "trainer-role-session-"));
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

const REVIEW =
  'Разбор по роли без числовой оценки.\n\nХОД\n{"gaps":["Не назвал сроки"],"covered":[],"watch":["Спросить про риски"],"divergence":[],"line":"Держать темп","proposals":[]}';

/** Записанная модель: первый вопрос, ответ и разбор различаются по заданию. */
function scripted(calls: string[], review: () => string = () => REVIEW): ModelPort {
  return {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      calls.push(text);
      if (text.includes("Разбери законченную сессию по роли")) {
        yield review();
        return;
      }
      if (text.includes("Реплика исполнителя:")) {
        yield "Как вы проверяли сроки?";
        return;
      }
      yield "Расскажите о вашем опыте.";
    },
  };
}

async function take(events: AsyncIterable<{ kind: string; text?: string }>): Promise<{ kind: string; text?: string }[]> {
  const list: { kind: string; text?: string }[] = [];
  for await (const event of events) {
    list.push(event);
  }
  return list;
}

const keyDraft = {
  protocol: "anthropic" as const,
  baseAddress: "https://api.anthropic.com",
  modelName: "claude-sonnet",
  secret: "sk-ant-api03-secret-WXYZ",
};

function prepare(trainer: ReturnType<typeof openTrainer>) {
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  trainer.saveProfile({
    resume: "РЕЗЮМЕ-МАРКЕР",
    portfolio: "ПОРТФОЛИО-МАРКЕР",
    cases: "КЕЙС-МАРКЕР",
  });
  assert.deepEqual(
    trainer.saveRoleText({ role: "функциональный архитектор", text: "ТЕКСТ-РОЛИ-МАРКЕР" }),
    { ok: true },
  );
  const savedCase = trainer.saveCase({ customerName: "Север", title: "Склад" });
  assert.ok(savedCase.ok);
  const approved = trainer.approveDossier({
    caseId: savedCase.caseRecord.id,
    material: "МАТЕРИАЛ-ПРОЕКТА-МАРКЕР",
    serviceLayer: "СЛУЖЕБНЫЙ-МАРКЕР",
    crib: "ШПАРГАЛКА-МАРКЕР",
  });
  assert.ok(approved.ok);
  assert.ok(
    trainer.addSourceFile({
      caseId: savedCase.caseRecord.id,
      name: "план.txt",
      layer: "material",
      extractedText: "ФАЙЛ-МАРКЕР",
    }).ok,
  );
  const openedSession = trainer.openRoleSession({
    role: "функциональный архитектор",
    configuration: "ERP-МАРКЕР",
    knowledgeArea: "ЗАКУПКИ-МАРКЕР",
    mustAsk: ["ВОПРОС-МАРКЕР"],
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);
  return {
    keyId,
    caseId: savedCase.caseRecord.id,
    dossierId: approved.dossier.id,
    sessionId: openedSession.session.id,
  };
}

test("первый вопрос и ответ интервьюера идут по профилю, тексту роли и уточнению", async () => {
  const calls: string[] = [];
  const trainer = start(tempDirectory(), scripted(calls));
  const prepared = prepare(trainer);

  assert.deepEqual(await take(trainer.openingQuestion(prepared.sessionId)), [
    { kind: "speech", text: "Расскажите о вашем опыте." },
  ]);
  assert.deepEqual(await take(trainer.reply(prepared.sessionId, "Мой ответ")), [
    { kind: "speech", text: "Как вы проверяли сроки?" },
  ]);

  assert.equal(calls.length, 2);
  for (const marker of [
    "РЕЗЮМЕ-МАРКЕР",
    "ПОРТФОЛИО-МАРКЕР",
    "КЕЙС-МАРКЕР",
    "ТЕКСТ-РОЛИ-МАРКЕР",
    "ERP-МАРКЕР",
    "ЗАКУПКИ-МАРКЕР",
    "ВОПРОС-МАРКЕР",
    "интервьюер по роли",
  ]) {
    assert.equal(calls[0]?.includes(marker), true, marker);
  }
  for (const marker of [
    "МАТЕРИАЛ-ПРОЕКТА-МАРКЕР",
    "СЛУЖЕБНЫЙ-МАРКЕР",
    "ШПАРГАЛКА-МАРКЕР",
    "ФАЙЛ-МАРКЕР",
  ]) {
    assert.equal(calls[0]?.includes(marker), false, marker);
    assert.equal(calls[1]?.includes(marker), false, marker);
  }
  assert.equal(calls[1]?.includes("Реплика исполнителя:\nМой ответ"), true);

  const lines = trainer.readTranscript(prepared.sessionId) ?? [];
  assert.deepEqual(
    lines.map((line) => [line.speaker, line.kind, line.text]),
    [
      ["персонаж", "вопрос", "Расскажите о вашем опыте."],
      ["исполнитель", "реплика", "Мой ответ"],
      ["персонаж", "ответ", "Как вы проверяли сроки?"],
    ],
  );
});

test("разбор сессии по роли пишет ход подготовки и переживает сбой", async () => {
  let failReview = true;
  let reviewText = REVIEW;
  const calls: string[] = [];
  const trainer = start(
    tempDirectory(),
    scripted(calls, () => {
      if (failReview) {
        failReview = false;
        return "";
      }
      return reviewText;
    }),
  );
  const prepared = prepare(trainer);
  await take(trainer.reply(prepared.sessionId, "Мой ответ"));

  const failed = await trainer.finishSession(prepared.sessionId);
  assert.deepEqual(failed, { ok: false, reason: "model", detail: "empty" });
  assert.equal(trainer.readSession(prepared.sessionId)?.status, "open");
  assert.equal((trainer.readTranscript(prepared.sessionId) ?? []).length, 2);

  const finished = await trainer.finishSession(prepared.sessionId);
  assert.ok(finished.ok);
  assert.equal(finished.session.status, "finished");
  assert.equal(finished.review.text, "Разбор по роли без числовой оценки.");
  assert.deepEqual(finished.review.facts?.proposals, []);
  assert.deepEqual(
    trainer.readRolePreparationEntries("функциональный архитектор", "ERP-МАРКЕР", "ЗАКУПКИ-МАРКЕР", "владелец").map(
      (entry) => [entry.kind, entry.text, entry.status],
    ),
    [
      ["gap", "Не назвал сроки", "open"],
      ["watch", "Спросить про риски", "open"],
      ["line", "Держать темп", "open"],
    ],
  );

  assert.deepEqual(await take(trainer.reply(prepared.sessionId, "Поздняя реплика")), []);

  const second = trainer.openRoleSession({
    role: "функциональный архитектор",
    configuration: "ERP-МАРКЕР",
    knowledgeArea: "ЗАКУПКИ-МАРКЕР",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(second.ok);
  await take(trainer.openingQuestion(second.session.id));
  assert.equal(calls.at(-1)?.includes("Не назвал сроки"), true);
  assert.equal(calls.at(-1)?.includes("Держать темп"), true);

  const gap = trainer
    .readRolePreparationEntries("функциональный архитектор", "ERP-МАРКЕР", "ЗАКУПКИ-МАРКЕР", "владелец")
    .find((entry) => entry.kind === "gap");
  assert.ok(gap);
  reviewText = `Разбор второй сессии.\n\nХОД\n{"gaps":[],"covered":["${gap.id}"],"watch":[],"divergence":[],"line":"","proposals":[]}`;
  const closed = await trainer.finishSession(second.session.id);
  assert.ok(closed.ok);
  assert.equal(
    trainer
      .readRolePreparationEntries("функциональный архитектор", "ERP-МАРКЕР", "ЗАКУПКИ-МАРКЕР", "владелец")
      .find((entry) => entry.id === gap.id)?.status,
    "closed",
  );
});

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test("веб ведёт сессию по роли отдельно от проекта", async () => {
  const calls: string[] = [];
  const trainer = start(tempDirectory(), scripted(calls));
  const prepared = prepare(trainer);
  const project = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(project.ok);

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

    const rolesPage = await (await fetch(`${base}/roles`)).text();
    for (const role of ["руководитель проекта", "аналитик", "функциональный архитектор", "технический архитектор", "разработчик"]) {
      assert.equal(rolesPage.includes(role), true, role);
    }
    assert.equal(rolesPage.includes("Текст роли"), true);
    assert.equal(rolesPage.includes("Открыть сессию по роли"), true);

    const savedText = await post("/roles", { role: "аналитик", text: "Текст аналитика" });
    assert.equal(savedText.headers.get("location"), "/roles?roleSaved=1");
    const savedPage = await (await fetch(`${base}/roles?roleSaved=1`)).text();
    assert.equal(savedPage.includes("Текст роли сохранён."), true);
    assert.equal(savedPage.includes("Текст аналитика"), true);
    await post("/roles", { role: "аналитик", text: "Текст аналитика после правки" });
    const editedPage = await (await fetch(`${base}/roles`)).text();
    assert.equal(editedPage.includes("Текст аналитика после правки"), true);

    const opened = await post("/sessions/role", {
      role: "аналитик",
      configuration: "1С",
      knowledgeArea: "склад",
      mustAsk: "Спросите про сроки\nСпросите про риски",
      keyId: prepared.keyId,
    });
    const location = opened.headers.get("location") ?? "";
    assert.match(location, /^\/sessions\/[0-9a-f-]+$/);
    const sessionId = location.split("/").pop();
    assert.ok(sessionId);

    const page = await (await fetch(`${base}${location}`)).text();
    assert.equal(page.includes("Сессия по роли"), true);
    assert.equal(page.includes("Интервьюер по роли"), true);
    assert.equal(page.includes("Конфигурация: 1С"), true);
    assert.equal(page.includes("Область знаний: склад"), true);
    assert.equal(page.includes("Спросите про сроки"), true);
    assert.equal(page.includes("Материал проекта"), false);
    assert.equal(page.includes("Сторона:"), false);

    const opening = await fetch(`${base}/sessions/${sessionId}/opening`, {
      method: "POST",
      headers: { accept: "text/event-stream" },
    });
    const openingBody = await opening.text();
    assert.equal(openingBody.includes("Расскажите о вашем опыте."), true);
    const afterOpening = await (await fetch(`${base}${location}`)).text();
    assert.equal(afterOpening.includes("Интервьюер по роли"), true);
    assert.equal(afterOpening.includes('<span class="who">Интервьюер по роли</span>'), true);

    const finished = await post(`/sessions/${sessionId}/finish`, {});
    assert.equal(finished.status, 303);
    const reviewPage = await (await fetch(`${base}${location}`)).text();
    assert.equal(reviewPage.includes("Разбор по роли без числовой оценки."), true);
    assert.equal(reviewPage.includes("Не назвал сроки"), true);

    const sessionsPage = await (await fetch(`${base}/sessions`)).text();
    assert.equal(sessionsPage.includes("Сессии по роли"), true);
    assert.equal(sessionsPage.includes("Сессии по проектам"), true);
  } finally {
    await close(server);
  }
});
