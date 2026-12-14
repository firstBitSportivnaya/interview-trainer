import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { EMBEDDING_DIMENSION } from "../src/embeddings.ts";
import { type ModelCall, ModelFailure, type ModelPort } from "../src/model.ts";
import { type EmbeddingPort, openTrainer, type SpeechEvent } from "../src/trainer.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

const REVIEW =
  "Прозвучало служебное: маржа подрядчика. Речь разошлась с досье: склад закрыт. Речь разошлась с текстом файла проекта: вес паллеты. Не прозвучал вопрос шпаргалки проекта: Спросить про сроки.";

const keyDraft = {
  protocol: "anthropic" as const,
  baseAddress: "https://api.anthropic.com",
  modelName: "claude-sonnet",
  secret: "sk-ant-api03-secret-WXYZ",
};

const otherKey = {
  protocol: "openai-compatible" as const,
  baseAddress: "https://api.openai.com/v1",
  modelName: "other-model",
  secret: "sk-other-secret-ABCD",
};

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "trainer-review-"));
  directories.push(directory);
  return directory;
}

function start(model?: ModelPort, directory = tempDirectory(), embeddings?: EmbeddingPort) {
  const trainer = openTrainer(directory, model, embeddings);
  opened.push(trainer);
  return trainer;
}

function vectorAt(position: number): number[] {
  return Array.from({ length: EMBEDDING_DIMENSION }, (_, index) => Number(index === position));
}

const reviewEmbeddings: EmbeddingPort = {
  async embed(text, role) {
    const match = role === "query" ? text.includes("маржа двенадцать") : text.includes("ФАЙЛ-ВЕС-ПАЛЛЕТЫ");
    return vectorAt(match ? 0 : role === "query" ? 2 : 1);
  },
};

async function take(events: AsyncIterable<SpeechEvent>): Promise<SpeechEvent[]> {
  const list: SpeechEvent[] = [];
  for await (const event of events) {
    list.push(event);
  }
  return list;
}

/** Записанная модель: полный разбор только если во входе есть все источники сессии. */
function recorded(calls: ModelCall[]): ModelPort {
  return {
    async *complete(call) {
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
      });
      const text = call.messages[0]?.text ?? "";
      if (!text.includes("Разбери законченную сессию")) {
        yield "Склад принимает паллеты.";
        return;
      }
      const ready =
        text.includes("Числовой оценки не ставь.") &&
        text.includes("Маржа подрядчика 12%.") &&
        text.includes("маржа двенадцать") &&
        text.includes("Склад принимает паллеты.") &&
        text.includes("Склад закрыт") &&
        text.includes("Спросить про сроки.") &&
        text.includes("ФАЙЛ-ВЕС-ПАЛЛЕТЫ") &&
        !text.includes("ФАЙЛ-ШПАРГАЛКИ") &&
        !text.includes("НЕСВЯЗАННЫЙ-АБЗАЦ") &&
        !text.includes("ПОЗДНИЙ-ФАЙЛ") &&
        !text.includes("ПОЗДНЯЯ-ШПАРГАЛКА") &&
        !text.includes("НОВОЕ-ДОСЬЕ") &&
        !text.includes("НЕ-ПИСАТЬ-В-РАЗБОР");
      yield ready ? REVIEW : "разбор неполный";
    },
  };
}

after(() => {
  for (const trainer of opened) {
    trainer.close();
  }
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function prepare(trainer: ReturnType<typeof openTrainer>) {
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  assert.deepEqual(trainer.saveKey(otherKey), { ok: true });
  const keys = trainer.listKeys();
  const keyId = keys[0]?.id;
  const otherId = keys[1]?.id;
  assert.ok(keyId && otherId);
  const savedCase = trainer.saveCase({
    customerName: "Север",
    title: "Внедрение склада",
    characters: ["Анна"],
  });
  assert.ok(savedCase.ok);
  assert.ok(
    trainer.addSourceFile({
      caseId: savedCase.caseRecord.id,
      name: "протокол.xlsx",
      layer: "material",
      extractedText: "ФАЙЛ-ВЕС-ПАЛЛЕТЫ\n\nНЕСВЯЗАННЫЙ-АБЗАЦ",
    }).ok,
  );
  assert.ok(
    trainer.addSourceFile({
      caseId: savedCase.caseRecord.id,
      name: "вопросы.txt",
      layer: "crib",
      extractedText: "ФАЙЛ-ШПАРГАЛКИ",
    }).ok,
  );
  const approved = trainer.approveDossier({
    caseId: savedCase.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  return { keyId, caseId: savedCase.caseRecord.id, dossierId: approved.dossier.id };
}

test("разбор идёт ключом сессии и не пишет ход подготовки", async () => {
  const calls: ModelCall[] = [];
  const directory = tempDirectory();
  const trainer = start(recorded(calls), directory, reviewEmbeddings);
  const prepared = prepare(trainer);
  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "НЕ-ПИСАТЬ-В-РАЗБОР",
    }).ok,
  );
  const notes = trainer.readPreparation(prepared.caseId, "аналитик", "владелец");
  const openedSession = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(openedSession.ok);
  const sessionId = openedSession.session.id;

  await take(trainer.reply(sessionId, "У нас маржа двенадцать."));
  await take(trainer.reply(sessionId, "Склад закрыт."));
  const transcript = trainer.readTranscript(sessionId);
  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "позже.txt",
      layer: "material",
      extractedText: "ПОЗДНИЙ-ФАЙЛ",
    }).ok,
  );
  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "позже-шпаргалка.txt",
      layer: "crib",
      extractedText: "ПОЗДНЯЯ-ШПАРГАЛКА",
    }).ok,
  );
  assert.ok(
    trainer.approveDossier({
      caseId: prepared.caseId,
      material: "НОВОЕ-ДОСЬЕ",
      serviceLayer: "НОВОЕ-ДОСЬЕ",
      crib: "НОВОЕ-ДОСЬЕ",
    }).ok,
  );

  const finished = await trainer.finishSession(sessionId);
  assert.ok(finished.ok);
  assert.equal(finished.session.status, "finished");
  assert.equal(finished.review.text, REVIEW);
  assert.equal("score" in finished, false);
  assert.equal("score" in finished.review, false);
  assert.deepEqual(trainer.readReview(sessionId), { text: REVIEW });
  assert.deepEqual(trainer.readTranscript(sessionId), transcript);
  assert.deepEqual(trainer.readPreparation(prepared.caseId, "аналитик", "владелец"), notes);
  assert.equal(trainer.listOpenSessions().some((session) => session.id === sessionId), false);

  const reviewCall = calls.find((call) => call.messages[0]?.text.includes("Разбери законченную сессию"));
  assert.ok(reviewCall);
  assert.equal(reviewCall.secret, keyDraft.secret);
  assert.equal(reviewCall.modelName, keyDraft.modelName);
  assert.equal(reviewCall.protocol, keyDraft.protocol);
  assert.notEqual(reviewCall.secret, otherKey.secret);
  assert.equal(calls.filter((call) => call.messages[0]?.text.includes("Разбери законченную сессию")).length, 1);

  const callCount = calls.length;
  assert.deepEqual(await take(trainer.reply(sessionId, "Ещё вопрос")), []);
  assert.deepEqual(await take(trainer.openingQuestion(sessionId)), []);
  assert.equal(calls.length, callCount);
  assert.deepEqual(trainer.readTranscript(sessionId), transcript);

  const again = await trainer.finishSession(sessionId);
  assert.deepEqual(again, { ok: false, reason: "finished" });
  assert.equal(calls.length, callCount);
  assert.deepEqual(await trainer.finishSession("нет-такой-сессии"), { ok: false, reason: "missing" });
  assert.equal(trainer.readReview("нет-такой-сессии"), undefined);

  const latest = trainer.readApprovedDossier(prepared.caseId);
  assert.ok(latest);
  const next = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: latest.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(next.ok);

  trainer.close();
  const restarted = start(recorded([]), directory);
  assert.equal(restarted.readSession(sessionId)?.status, "finished");
  assert.deepEqual(restarted.readReview(sessionId), { text: REVIEW });
  assert.deepEqual(restarted.readTranscript(sessionId), transcript);
  assert.deepEqual(restarted.readPreparation(prepared.caseId, "аналитик", "владелец"), notes);
});

test("сбой разбора оставляет стенограмму и не пишет ход подготовки", async () => {
  const trainer = start({
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (text.includes("Разбери законченную сессию")) {
        throw new ModelFailure("model");
      }
      yield "Склад принимает паллеты.";
    },
  });
  const prepared = prepare(trainer);
  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "НЕ-ПИСАТЬ-В-РАЗБОР",
    }).ok,
  );
  const notes = trainer.readPreparation(prepared.caseId, "аналитик", "владелец");
  const openedSession = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(openedSession.ok);
  await take(trainer.reply(openedSession.session.id, "У нас маржа двенадцать."));
  const transcript = trainer.readTranscript(openedSession.session.id);

  const failed = await trainer.finishSession(openedSession.session.id);
  assert.deepEqual(failed, { ok: false, reason: "model" });
  assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
  assert.equal(trainer.readReview(openedSession.session.id), undefined);
  assert.deepEqual(trainer.readTranscript(openedSession.session.id), transcript);
  assert.deepEqual(trainer.readPreparation(prepared.caseId, "аналитик", "владелец"), notes);
  assert.equal(trainer.listOpenSessions().some((session) => session.id === openedSession.session.id), true);
});

test("пустой разбор сессию не заканчивает", async () => {
  const trainer = start({
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (text.includes("Разбери законченную сессию")) {
        yield "   ";
        return;
      }
      yield "Склад принимает паллеты.";
    },
  });
  const prepared = prepare(trainer);
  const openedSession = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(openedSession.ok);
  const failed = await trainer.finishSession(openedSession.session.id);
  assert.deepEqual(failed, { ok: false, reason: "model", detail: "empty" });
  assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
  assert.equal(trainer.readReview(openedSession.session.id), undefined);
  assert.equal(JSON.stringify(failed).includes("Склад принимает паллеты."), false);
});

test("отказ разбора называет класс сбоя и не отдаёт текст поставщика", async () => {
  const trainer = start({
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (text.includes("Разбери законченную сессию")) {
        throw new ModelFailure("model", "proxy");
      }
      yield "речь";
    },
  });
  const prepared = prepare(trainer);
  const openedSession = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(openedSession.ok);
  const failed = await trainer.finishSession(openedSession.session.id);
  assert.deepEqual(failed, { ok: false, reason: "model", detail: "proxy" });
  assert.equal(JSON.stringify(failed).includes("sk-ant"), false);
  assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
  assert.equal(trainer.readReview(openedSession.session.id), undefined);
});

test("повторный срыв разбора держит сессию, а записанный разбор отпускает тройку", async () => {
  let reviews = 0;
  const trainer = start({
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (text.includes("Разбери законченную сессию")) {
        reviews += 1;
        if (reviews < 3) {
          throw new ModelFailure("model");
        }
        yield REVIEW;
        return;
      }
      yield "Склад принимает паллеты.";
    },
  });
  const prepared = prepare(trainer);
  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "НЕ-ПИСАТЬ-В-РАЗБОР",
    }).ok,
  );
  const notes = trainer.readPreparation(prepared.caseId, "аналитик", "владелец");
  const openedSession = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(openedSession.ok);
  const sessionId = openedSession.session.id;
  const sameTrio = {
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик" as const,
    character: "Анна",
    role: "аналитик" as const,
    executorId: "владелец",
    keyId: prepared.keyId,
  };

  const first = await trainer.finishSession(sessionId);
  assert.deepEqual(first, { ok: false, reason: "model" });
  const second = await trainer.finishSession(sessionId);
  assert.deepEqual(second, { ok: false, reason: "model" });
  assert.equal(trainer.readSession(sessionId)?.status, "open");
  assert.equal(trainer.readReview(sessionId), undefined);
  assert.equal("closeSession" in trainer, false);
  assert.equal("abandonSession" in trainer, false);
  assert.deepEqual(trainer.readPreparation(prepared.caseId, "аналитик", "владелец"), notes);
  assert.deepEqual(trainer.openSession(sameTrio), { ok: false, reason: "open" });
  assert.equal(trainer.listOpenSessions().filter((session) => session.caseId === prepared.caseId).length, 1);

  const finished = await trainer.finishSession(sessionId);
  assert.ok(finished.ok);
  assert.equal(finished.session.status, "finished");
  assert.equal(finished.review.text, REVIEW);
  assert.equal(trainer.readReview(sessionId)?.text, REVIEW);
  assert.equal(trainer.listOpenSessions().some((session) => session.id === sessionId), false);

  const next = trainer.openSession(sameTrio);
  assert.ok(next.ok);
  assert.notEqual(next.session.id, sessionId);
  assert.equal(reviews, 3);
});

test("прежняя таблица сессий принимает законченную сессию", async () => {
  const directory = tempDirectory();
  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    case_id TEXT NOT NULL,
    dossier_id TEXT NOT NULL,
    side TEXT NOT NULL,
    character_name TEXT NOT NULL,
    role TEXT NOT NULL,
    executor_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status = 'open')
  )`);
  database.close();

  const calls: ModelCall[] = [];
  const trainer = start(recorded(calls), directory, reviewEmbeddings);
  const prepared = prepare(trainer);
  const openedSession = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(openedSession.ok);
  await take(trainer.reply(openedSession.session.id, "У нас маржа двенадцать."));
  await take(trainer.reply(openedSession.session.id, "Склад закрыт."));
  const finished = await trainer.finishSession(openedSession.session.id);
  assert.ok(finished.ok);
  assert.equal(finished.review.text, REVIEW);
});

test("части идут по порядку, получают свои реплики и сохраняют один разбор", async () => {
  const firstLine = "НАЧАЛО-ПЕРВОЙ " + "а".repeat(2800);
  const secondLine = "НАЧАЛО-ВТОРОЙ " + "б".repeat(2800);
  const firstFragment = "ФРАГМЕНТ-ПРИЁМКИ";
  const secondFragment = "ФРАГМЕНТ-ОТГРУЗКИ";
  const coveredQuestion = "Спросить о сроках.";
  const missedQuestion = "Спросить о приёмке.";
  const gap = "Уточнить сроки.";
  const initialFacts = {
    gaps: [gap], covered: [], watch: ["Исходный сигнал."], divergence: [], line: "", proposals: [],
  };
  const reviewCalls: string[] = [];
  let seeded = false;
  let failure = true;
  const proposal = { layer: "material", text: "Принимают коробки." };
  const trainer = start({
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (!text.startsWith("Разбери законченную сессию")) {
        yield "Принято.";
        return;
      }
      if (!seeded) {
        yield `Первый разбор.\nХОД\n${JSON.stringify(initialFacts)}`;
        return;
      }
      reviewCalls.push(text);
      const firstPart = text.includes("Часть 1 из 2.");
      if (!firstPart && failure) {
        yield "Оборванный текст.";
        throw new ModelFailure("model", "proxy");
      }
      const facts = {
        gaps: firstPart ? ["Новый пробел."] : [],
        covered: firstPart ? [] : [gapId],
        watch: ["Повторяющийся сигнал."],
        divergence: firstPart ? ["Первое расхождение."] : ["Второе расхождение."],
        line: firstPart ? "Уточнять порядок." : "Уточнять срок.",
        proposals: [proposal],
        unasked: firstPart ? [coveredQuestion, missedQuestion] : [missedQuestion],
      };
      yield `${firstPart ? "Разбор первой части." : "Разбор второй части."}\nХОД\n${JSON.stringify(facts)}`;
    },
  }, tempDirectory(), {
    async embed(text, role) {
      const first = role === "query" ? text.includes("НАЧАЛО-ПЕРВОЙ") : text.includes(firstFragment);
      const second = role === "query" ? text.includes("НАЧАЛО-ВТОРОЙ") : text.includes(secondFragment);
      return vectorAt(first ? 0 : second ? 1 : role === "query" ? 2 : 3);
    },
  });
  const prepared = prepare(trainer);
  assert.ok(trainer.addSourceFile({
    caseId: prepared.caseId,
    name: "приёмка.txt",
    layer: "material",
    extractedText: firstFragment + "\n\nНЕСВЯЗАННОЕ",
  }).ok);
  assert.ok(trainer.addSourceFile({
    caseId: prepared.caseId,
    name: "отгрузка.txt",
    layer: "serviceLayer",
    extractedText: secondFragment,
  }).ok);
  const approved = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Материал снимка.",
    serviceLayer: "Служебный слой снимка.",
    crib: `${coveredQuestion}\n${missedQuestion}`,
  });
  assert.ok(approved.ok);
  const input = {
    ...prepared,
    dossierId: approved.dossier.id,
    side: "заказчик" as const,
    character: "Анна",
    role: "аналитик" as const,
    executorId: "владелец",
  };
  const previous = trainer.openSession(input);
  assert.ok(previous.ok);
  assert.ok((await trainer.finishSession(previous.session.id)).ok);
  seeded = true;
  const before = trainer.readPreparationEntries(input.caseId, input.role, input.executorId);
  const gapId = before.find((entry) => entry.kind === "gap")?.id;
  assert.ok(gapId);

  const opened = trainer.openSession(input);
  assert.ok(opened.ok);
  const sessionId = opened.session.id;
  await take(trainer.reply(sessionId, firstLine));
  await take(trainer.reply(sessionId, secondLine));
  const transcript = trainer.readTranscript(sessionId);
  const failed = await trainer.finishSession(sessionId);
  assert.deepEqual(failed, { ok: false, reason: "model", detail: "proxy" });
  assert.equal(reviewCalls.length, 2);
  assert.equal(trainer.readSession(sessionId)?.status, "open");
  assert.equal(trainer.readReview(sessionId), undefined);
  assert.deepEqual(trainer.readTranscript(sessionId), transcript);
  assert.deepEqual(trainer.readPreparationEntries(input.caseId, input.role, input.executorId), before);

  failure = false;
  const result = await trainer.finishSession(sessionId);
  assert.ok(result.ok);
  assert.equal(reviewCalls.length, 4);
  assert.deepEqual(reviewCalls.slice(2), reviewCalls.slice(0, 2));
  for (const prompt of reviewCalls.slice(2)) {
    assert.ok(prompt.includes("Материал снимка."));
    assert.ok(prompt.includes("Служебный слой снимка."));
    assert.ok(prompt.includes(`${gapId}: ${gap}`));
    assert.ok(prompt.includes("Исходный сигнал."));
    assert.ok(!prompt.includes("НЕСВЯЗАННОЕ"));
    assert.ok(!prompt.includes("Новый пробел."));
  }
  assert.ok(reviewCalls[2]?.includes(firstLine));
  assert.ok(!reviewCalls[2]?.includes(secondLine));
  assert.ok(reviewCalls[3]?.includes(secondLine));
  assert.ok(!reviewCalls[3]?.includes(firstLine));
  assert.ok(reviewCalls[2]?.includes(firstFragment));
  assert.ok(!reviewCalls[2]?.includes(secondFragment));
  assert.ok(reviewCalls[3]?.includes(secondFragment));
  assert.ok(!reviewCalls[3]?.includes(firstFragment));
  assert.equal(result.review.text, [
    "Разбор первой части.",
    "Разбор второй части.",
    `Не прозвучали вопросы шпаргалки проекта:\n- ${missedQuestion}`,
  ].join("\n\n"));
  assert.deepEqual(result.review.facts, {
    gaps: ["Новый пробел."],
    covered: [gapId],
    watch: ["Повторяющийся сигнал."],
    divergence: ["Первое расхождение.", "Второе расхождение."],
    line: "Уточнять порядок.\nУточнять срок.",
    proposals: [proposal],
  });
  assert.deepEqual(trainer.readReview(sessionId), result.review);
  assert.equal(trainer.readSession(sessionId)?.status, "finished");
  assert.deepEqual(trainer.readTranscript(sessionId), transcript);
  const after = trainer.readPreparationEntries(input.caseId, input.role, input.executorId);
  assert.equal(after.find((entry) => entry.id === gapId)?.status, "closed");
  assert.equal(after.filter((entry) => entry.kind === "proposal" && entry.text === proposal.text).length, 1);
  assert.equal(trainer.readApprovedDossier(input.caseId)?.material, "Материал снимка.");
});

test("одна длинная реплика проходит по частям без потери текста", async () => {
  const segments: string[] = [];
  const trainer = start({
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (!text.startsWith("Разбери законченную сессию")) {
        yield "Короткий ответ.";
        return;
      }
      const history = text.split("\nСтенограмма:\n")[1] ?? "";
      assert.ok(history.length <= 4096);
      const line = history.match(/^исполнитель: ([^\n]+)/mu)?.[1];
      if (line) {
        assert.doesNotMatch(line, /[\uD800-\uDFFF]/u);
        segments.push(line);
      }
      yield "Часть разобрана.";
    },
  });
  const prepared = prepare(trainer);
  const opened = trainer.openSession({
    ...prepared,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
  });
  assert.ok(opened.ok);
  const line = "🚪".repeat(3500);
  await take(trainer.reply(opened.session.id, line));
  assert.ok((await trainer.finishSession(opened.session.id)).ok);
  assert.equal(segments.length, 2);
  assert.equal(segments.join(""), line);
});
