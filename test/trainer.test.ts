import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { DRAFT_TOKENS, ModelFailure, REPLY_TOKENS, REVIEW_TOKENS, type ModelCall, type ModelPort } from "../src/model.ts";
import {
  CUSTOMER_LINE_TASK,
  customerVoices,
  DRAFT_LIMIT,
  openTrainer,
  type OpenSessionResult,
  type SpeechEvent,
} from "../src/trainer.ts";
import { withoutTime } from "./records.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "trainer-"));
  directories.push(directory);
  return directory;
}

/** Свой вызов DPAPI, отдельно от ядра: ожидаемый секрет берётся из средств ОС, не из реализации. */
function openDpapi(blob: string): string {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$protected = [Convert]::FromBase64String($env:DPAPI_BLOB)
$clear = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($clear))
`;
  const result = spawnSync(
    `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", env: { ...process.env, DPAPI_BLOB: blob } },
  );
  assert.equal(result.status, 0, result.stderr);
  return Buffer.from(result.stdout.trim(), "base64").toString("utf8");
}

/** Ищет секрет в любом файле каталога: и в хранилище, и во временном файле, который SQLite ещё не стёр. */
function storeHasSecret(directory: string, secret: string): boolean {
  const needle = Buffer.from(secret, "utf8");
  return readdirSync(directory).some((name) => {
    const path = join(directory, name);
    return statSync(path).isFile() && readFileSync(path).includes(needle);
  });
}

function start(directory = tempDirectory(), model?: ModelPort) {
  const trainer = openTrainer(directory, model);
  opened.push(trainer);
  return trainer;
}

async function take(events: AsyncIterable<SpeechEvent>): Promise<SpeechEvent[]> {
  const list: SpeechEvent[] = [];
  for await (const event of events) {
    list.push(event);
  }
  return list;
}

function remember(calls: ModelCall[]): ModelPort {
  return {
    async *complete(call) {
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
      });
      yield "Срок ";
      yield "— июнь.";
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

const keyDraft = {
  protocol: "anthropic",
  baseAddress: "https://api.anthropic.com",
  modelName: "claude-sonnet",
  secret: "sk-ant-api03-secret-WXYZ",
};

function prepare(trainer: ReturnType<typeof openTrainer>) {
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);

  const savedCase = trainer.saveCase({
    customerName: "Север",
    title: "Внедрение склада",
  });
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

function openAnalyst(
  trainer: ReturnType<typeof openTrainer>,
  prepared: ReturnType<typeof prepare>,
  executorId = "владелец",
): OpenSessionResult {
  return trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId,
    keyId: prepared.keyId,
  });
}

test("владелец сохраняет ключ, и список не показывает секрет целиком", () => {
  const trainer = start();
  const secret = "sk-ant-api03-secret-WXYZ";

  trainer.saveKey({
    protocol: "anthropic",
    baseAddress: "https://api.anthropic.com",
    modelName: "claude-sonnet",
    secret,
  });

  const keys = trainer.listKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0]?.protocol, "anthropic");
  assert.equal(keys[0]?.baseAddress, "https://api.anthropic.com");
  assert.equal(keys[0]?.modelName, "claude-sonnet");
  assert.equal(keys[0]?.secretPreview, "••••WXYZ");
  assert.equal(JSON.stringify(keys).includes(secret), false);
});

test("второй ключ сохраняется отдельно от первого", () => {
  const trainer = start();

  trainer.saveKey({
    protocol: "anthropic",
    baseAddress: "https://api.anthropic.com",
    modelName: "claude-sonnet",
    secret: "sk-ant-api03-secret-WXYZ",
  });
  trainer.saveKey({
    protocol: "openai-compatible",
    baseAddress: "https://api.deepseek.com",
    modelName: "deepseek-chat",
    secret: "sk-deepseek-secret-9876",
  });

  const keys = trainer.listKeys();
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0]?.id, keys[1]?.id);
  assert.deepEqual(
    keys.map((key) => ({
      protocol: key.protocol,
      baseAddress: key.baseAddress,
      modelName: key.modelName,
      secretPreview: key.secretPreview,
    })),
    [
      {
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secretPreview: "••••WXYZ",
      },
      {
        protocol: "openai-compatible",
        baseAddress: "https://api.deepseek.com",
        modelName: "deepseek-chat",
        secretPreview: "••••9876",
      },
    ],
  );
  assert.equal(JSON.stringify(keys).includes("sk-ant-api03-secret-WXYZ"), false);
  assert.equal(JSON.stringify(keys).includes("sk-deepseek-secret-9876"), false);
});

test("после перезапуска список ключей на месте, секрет не раскрыт", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  trainer.saveKey({
    protocol: "anthropic",
    baseAddress: "https://api.anthropic.com",
    modelName: "claude-sonnet",
    secret: "sk-ant-api03-secret-WXYZ",
  });
  trainer.saveKey({
    protocol: "openai-compatible",
    baseAddress: "https://api.deepseek.com",
    modelName: "deepseek-chat",
    secret: "sk-deepseek-secret-9876",
  });

  trainer.close();
  const keys = start(directory).listKeys();
  assert.deepEqual(
    keys.map((key) => ({
      protocol: key.protocol,
      baseAddress: key.baseAddress,
      modelName: key.modelName,
      secretPreview: key.secretPreview,
    })),
    [
      {
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secretPreview: "••••WXYZ",
      },
      {
        protocol: "openai-compatible",
        baseAddress: "https://api.deepseek.com",
        modelName: "deepseek-chat",
        secretPreview: "••••9876",
      },
    ],
  );
  assert.equal(JSON.stringify(keys).includes("sk-ant-api03-secret-WXYZ"), false);
  assert.equal(JSON.stringify(keys).includes("sk-deepseek-secret-9876"), false);
});

test("ключ принимается только когда заполнены все четыре поля", () => {
  const trainer = start();
  const complete = {
    protocol: "anthropic" as const,
    baseAddress: "https://api.anthropic.com",
    modelName: "claude-sonnet",
    secret: "sk-ant-api03-secret-WXYZ",
  };

  for (const field of ["protocol", "baseAddress", "modelName", "secret"] as const) {
    const saved = trainer.saveKey({ ...complete, [field]: "  " });
    assert.deepEqual(saved, { ok: false, reason: "incomplete" });
  }

  assert.deepEqual(trainer.listKeys(), []);
});

test("протокол ключа — Anthropic или совместимый с OpenAI", () => {
  const trainer = start();
  const saved = trainer.saveKey({
    protocol: "grpc",
    baseAddress: "https://example.test",
    modelName: "other",
    secret: "sk-other-secret-1234",
  });

  assert.deepEqual(saved, { ok: false, reason: "protocol" });
  assert.deepEqual(trainer.listKeys(), []);
});

test("короткий секрет в списке не раскрыт целиком", () => {
  const trainer = start();
  const secret = "ab12";

  trainer.saveKey({
    protocol: "anthropic",
    baseAddress: "https://api.anthropic.com",
    modelName: "claude-sonnet",
    secret,
  });

  const keys = trainer.listKeys();
  assert.equal(keys[0]?.secretPreview, "••••");
  assert.equal(JSON.stringify(keys).includes(secret), false);
});

test("после сохранения ключа в хранилище нет открытого секрета", async () => {
  const directory = tempDirectory();
  const secret = "sk-test-not-a-live-key-WXYZ";
  const calls: ModelCall[] = [];
  const trainer = start(directory, remember(calls));

  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }),
    { ok: true },
  );
  trainer.close();

  assert.equal(storeHasSecret(directory, secret), false);
  assert.equal(existsSync(join(directory, "keys.json")), false);

  const again = start(directory, remember(calls));
  const keys = again.listKeys();
  const keyId = keys[0]?.id;
  assert.ok(keyId);
  assert.equal(keys[0]?.secretPreview, "••••WXYZ");
  assert.equal(JSON.stringify(keys).includes(secret), false);

  const savedCase = again.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(savedCase.ok);
  const approved = again.approveDossier({
    caseId: savedCase.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  const openedSession = again.openSession({
    caseId: savedCase.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);

  await take(again.reply(openedSession.session.id, "Какой срок поставки?"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.secret, secret);
  again.close();
  assert.equal(storeHasSecret(directory, secret), false);
});

test("повреждённый список ключей не затирается", () => {
  const directory = tempDirectory();
  const file = join(directory, "keys.json");
  writeFileSync(file, "{");

  assert.throws(() => openTrainer(directory));
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("файл хранилища доступен только владельцу", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  trainer.saveKey(keyDraft);

  assert.equal(trainer.listKeys().length, 1);
  if (process.platform === "win32") {
    return;
  }
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(join(directory, "store.sqlite")).mode & 0o777, 0o600);
});

test("пустой проект не создаётся", () => {
  const trainer = start();
  assert.deepEqual(trainer.saveCase({ customerName: "  ", title: "Склад" }), {
    ok: false,
    reason: "incomplete",
  });
  assert.deepEqual(trainer.saveCase({ customerName: "Север", title: " " }), {
    ok: false,
    reason: "incomplete",
  });
  assert.equal(trainer.readCase("нет-такого-проекта"), undefined);
});

test("создание заказчика создаёт первый проект", () => {
  const trainer = start();
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(saved.ok);
  assert.equal(saved.caseRecord.customerName, "Север");
  assert.equal(saved.caseRecord.title, "Внедрение склада");
  assert.equal(saved.caseRecord.portfolioSent, false);
  assert.deepEqual(trainer.listCustomers(), [{ id: saved.caseRecord.customerId, name: "Север" }]);
  assert.deepEqual(trainer.listCases().map((item) => item.id), [saved.caseRecord.id]);
  assert.deepEqual(trainer.readCase(saved.caseRecord.id), saved.caseRecord);
});

test("второй проект принадлежит тому же заказчику и не создаёт вторую компанию", () => {
  const trainer = start();
  const first = trainer.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(first.ok);
  assert.deepEqual(trainer.addCase({ customerId: " ", title: "Касса" }), { ok: false, reason: "incomplete" });
  assert.deepEqual(trainer.addCase({ customerId: "нет-такого-заказчика", title: "Касса" }), {
    ok: false,
    reason: "missing",
  });

  const second = trainer.addCase({ customerId: first.caseRecord.customerId, title: "Касса" });
  assert.ok(second.ok);
  assert.equal(second.caseRecord.customerId, first.caseRecord.customerId);
  assert.equal(second.caseRecord.customerName, "Север");
  assert.notEqual(second.caseRecord.id, first.caseRecord.id);
  assert.deepEqual(trainer.listCustomers(), [{ id: first.caseRecord.customerId, name: "Север" }]);
  assert.deepEqual(
    trainer.listCases().map((item) => item.title),
    ["Внедрение склада", "Касса"],
  );
});

test("пустой список персонажей даёт голос заказчик, названные хранятся на проекте", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const saved = trainer.saveCase({
    customerName: "Север",
    title: "Внедрение склада",
    characters: ["  ", ""],
  });
  assert.ok(saved.ok);
  assert.deepEqual(saved.caseRecord.characters, []);
  assert.deepEqual(customerVoices(saved.caseRecord.characters), ["заказчик"]);

  const named = trainer.addCase({
    customerId: saved.caseRecord.customerId,
    title: "Касса",
    characters: [" Анна ", "", "Борис"],
  });
  assert.ok(named.ok);
  assert.deepEqual(named.caseRecord.characters, ["Анна", "Борис"]);
  assert.deepEqual(customerVoices(named.caseRecord.characters), ["Анна", "Борис"]);

  trainer.close();
  const again = start(directory);
  const empty = again.readCase(saved.caseRecord.id);
  assert.ok(empty);
  assert.deepEqual(empty.characters, []);
  assert.deepEqual(customerVoices(empty.characters), ["заказчик"]);
  assert.deepEqual(again.readCase(named.caseRecord.id)?.characters, ["Анна", "Борис"]);
});

test("профиль один на владельца, отметка портфолио у нового проекта снята", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  assert.deepEqual(trainer.readProfile(), { resume: "", portfolio: "", cases: "" });
  trainer.saveProfile({ resume: "Резюме", portfolio: "Портфолио", cases: "Кейс склада" });
  trainer.saveProfile({ resume: "  Резюме 2  ", portfolio: "Портфолио 2", cases: "Кейс кассы" });

  const first = trainer.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(first.ok);
  const second = trainer.addCase({ customerId: first.caseRecord.customerId, title: "Касса" });
  assert.ok(second.ok);
  assert.equal(first.caseRecord.portfolioSent, false);
  assert.equal(second.caseRecord.portfolioSent, false);
  assert.deepEqual(trainer.readProfile(), { resume: "Резюме 2", portfolio: "Портфолио 2", cases: "Кейс кассы" });

  trainer.close();
  const again = start(directory);
  assert.deepEqual(again.readProfile(), { resume: "Резюме 2", portfolio: "Портфолио 2", cases: "Кейс кассы" });
  assert.equal(again.readCase(first.caseRecord.id)?.portfolioSent, false);
  assert.equal(again.readCase(second.caseRecord.id)?.portfolioSent, false);
  assert.deepEqual(again.listCustomers(), [{ id: first.caseRecord.customerId, name: "Север" }]);
});

test("проект прежнего хранилища читается без отметки портфолио и без персонажей", () => {
  const directory = tempDirectory();
  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database.exec(`
    CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
    CREATE TABLE cases (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id),
      title TEXT NOT NULL
    ) STRICT;
    INSERT INTO customers (id, name) VALUES ('c1', 'Север');
    INSERT INTO cases (id, customer_id, title) VALUES ('case-1', 'c1', 'Склад');
  `);
  database.close();

  const trainer = start(directory);
  assert.deepEqual(trainer.readCase("case-1"), {
    id: "case-1",
    customerId: "c1",
    customerName: "Север",
    title: "Склад",
    characters: [],
    portfolioSent: false,
  });
  assert.deepEqual(customerVoices([]), ["заказчик"]);
});

test("черновик собирается из вставленных текстов выбранным ключом", async () => {
  const calls: ModelCall[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
      });
      const raw = JSON.stringify({
        material: "Паллеты принимают.",
        serviceLayer: "Маржа 12%.",
        crib: "Спросить срок.",
      });
      yield raw.slice(0, 12);
      yield raw.slice(12);
    },
  });
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  assert.deepEqual(
    trainer.saveKey({
      protocol: "openai-compatible",
      baseAddress: "https://api.deepseek.com",
      modelName: "deepseek-chat",
      secret: "sk-deepseek-secret-9876",
    }),
    { ok: true },
  );
  const selectedId = trainer.listKeys()[1]?.id;
  assert.ok(selectedId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(saved.ok);

  const drafted = await trainer.draftDossier({
    caseId: saved.caseRecord.id,
    keyId: selectedId,
    material: "ПАЛЛЕТЫ-СЫРЬЁ",
    serviceLayer: "МАРЖА-СЫРЬЁ",
    crib: "СРОКИ-СЫРЬЁ",
  });
  assert.ok(drafted.ok);
  const { filesRevision, ...layers } = drafted.draft;
  assert.match(filesRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(layers, { material: "Паллеты принимают.", serviceLayer: "Маржа 12%.", crib: "Спросить срок." });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.protocol, "openai-compatible");
  assert.equal(calls[0]?.baseAddress, "https://api.deepseek.com");
  assert.equal(calls[0]?.modelName, "deepseek-chat");
  assert.equal(calls[0]?.secret, "sk-deepseek-secret-9876");
  assert.equal(calls[0]?.messages[0]?.text.includes("ПАЛЛЕТЫ-СЫРЬЁ"), true);
  assert.equal(calls[0]?.messages[0]?.text.includes("МАРЖА-СЫРЬЁ"), true);
  assert.equal(calls[0]?.messages[0]?.text.includes("СРОКИ-СЫРЬЁ"), true);
  assert.equal(calls[0]?.secret === keyDraft.secret, false);
  assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);
});

test("черновик слоя с несколькими файлами собирается частями", async () => {
  const calls: { prompt: string; material: string }[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      const prompt = call.messages[0]?.text ?? "";
      const material = prompt.includes("ПЕРВЫЙ-ФАЙЛ")
        ? "ПЕРВЫЙ-ФАКТ"
        : prompt.includes("ВТОРОЙ-ФАЙЛ")
          ? "ВТОРОЙ-ФАКТ"
          : "ПУСТО";
      calls.push({ prompt, material });
      yield JSON.stringify({ material, serviceLayer: "", crib: "" });
    },
  });
  assert.ok(trainer.saveKey(keyDraft).ok);
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Юг", title: "Части черновика", characters: [] });
  assert.ok(saved.ok);
  const caseId = saved.caseRecord.id;

  assert.ok(
    trainer.addSourceFile({
      caseId,
      name: "первый.txt",
      layer: "material",
      extractedText: "ПЕРВЫЙ-ФАЙЛ: склад принимает паллеты.",
    }).ok,
  );
  assert.ok(
    trainer.addSourceFile({
      caseId,
      name: "второй.txt",
      layer: "material",
      extractedText: "ВТОРОЙ-ФАЙЛ: склад принимает коробки.",
    }).ok,
  );
  assert.ok(trainer.noteUnreadFile({ caseId, name: "скан.pdf" }).ok);

  const drafted = await trainer.draftDossier({ caseId, keyId, material: "", serviceLayer: "", crib: "" });
  assert.ok(drafted.ok);

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.prompt.includes("ПЕРВЫЙ-ФАЙЛ") && call.prompt.includes("ВТОРОЙ-ФАЙЛ"), false);
    assert.equal(call.prompt.includes("скан.pdf"), false);
  }
  assert.equal(calls[0]?.prompt.includes("ПЕРВЫЙ-ФАЙЛ"), true);
  assert.equal(calls[0]?.prompt.includes("ВТОРОЙ-ФАЙЛ"), false);
  assert.equal(calls[0]?.material.includes("ВТОРОЙ-ФАКТ"), false);
  assert.equal(drafted.draft.material.includes("ПЕРВЫЙ-ФАКТ"), true);
  assert.equal(drafted.draft.material.includes("ВТОРОЙ-ФАКТ"), true);
  assert.equal(trainer.readApprovedDossier(caseId), undefined);
});

test("черновик с блоком кода внутри слоя читается и в ограде, и без неё", async () => {
  const layers = {
    material: "Пример: ```sql SELECT 1; ```",
    serviceLayer: "Слой €",
    crib: "Шпаргалка",
  };
  const json = JSON.stringify(layers);
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      const line = call.messages[0]?.text ?? "";
      yield line.includes("ограда") ? `\`\`\`json\n${json}\n\`\`\`` : json;
    },
  });
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(saved.ok);

  const plain = await trainer.draftDossier({
    caseId: saved.caseRecord.id,
    keyId,
    material: "сырьё",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(plain.ok);
  const { filesRevision, ...parsed } = plain.draft;
  assert.deepEqual(parsed, layers);

  const fenced = await trainer.draftDossier({
    caseId: saved.caseRecord.id,
    keyId,
    material: "ограда",
    serviceLayer: "",
    crib: "",
  });
  assert.deepEqual(fenced, { ok: true, draft: { ...layers, filesRevision } });
  assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);
});

test("черновик длиннее предела не становится досье", async () => {
  const trainer = start(tempDirectory(), {
    async *complete() {
      yield "Я".repeat(DRAFT_LIMIT + 1);
    },
  });
  const prepared = prepare(trainer);
  const drafted = await trainer.draftDossier({
    caseId: prepared.caseId,
    keyId: prepared.keyId,
    material: "текст",
    serviceLayer: "",
    crib: "",
  });
  assert.deepEqual(drafted, { ok: false, reason: "limit" });
  assert.equal(JSON.stringify(drafted).includes("Я"), false);
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.material, "Склад принимает паллеты.");
});

test("сбой черновика не создаёт досье и не становится его текстом", async () => {
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      const line = call.messages[0]?.text ?? "";
      if (line.includes("таймаут")) {
        throw new ModelFailure("timeout");
      }
      if (line.includes("поставщик")) {
        throw new Error("секрет поставщика не для досье");
      }
      yield "это не досье";
    },
  });
  const prepared = prepare(trainer);
  const layers = { material: "таймаут", serviceLayer: "", crib: "" };

  assert.deepEqual(
    await trainer.draftDossier({ caseId: prepared.caseId, keyId: prepared.keyId, ...layers }),
    { ok: false, reason: "timeout" },
  );
  assert.deepEqual(
    await trainer.draftDossier({
      caseId: prepared.caseId,
      keyId: prepared.keyId,
      material: "поставщик",
      serviceLayer: "",
      crib: "",
    }),
    { ok: false, reason: "model" },
  );
  const rejected = await trainer.draftDossier({
    caseId: prepared.caseId,
    keyId: prepared.keyId,
    material: "просто текст",
    serviceLayer: "",
    crib: "",
  });
  assert.deepEqual(rejected, { ok: false, reason: "shape" });
  assert.equal(JSON.stringify(rejected).includes("это не досье"), false);
  assert.equal(JSON.stringify(rejected).includes("секрет поставщика"), false);
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.material, "Склад принимает паллеты.");
});

test("в диалог попадает только досье после правки и утверждения", async () => {
  const trainer = start(tempDirectory(), {
    async *complete() {
      yield JSON.stringify({
        material: "Паллеты принимают.",
        serviceLayer: "Маржа 12%.",
        crib: "Спросить срок.",
      });
    },
  });
  const prepared = prepare(trainer);
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.material, "Склад принимает паллеты.");

  const drafted = await trainer.draftDossier({
    caseId: prepared.caseId,
    keyId: prepared.keyId,
    material: "ПАЛЛЕТЫ-СЫРЬЁ",
    serviceLayer: "МАРЖА-СЫРЬЁ",
    crib: "СРОКИ-СЫРЬЁ",
  });
  assert.ok(drafted.ok);
  assert.equal(
    trainer.openSession({
      caseId: prepared.caseId,
      dossierId: "черновик-без-утверждения",
      side: "заказчик",
      character: "заказчик",
      role: "аналитик",
      executorId: "владелец",
      keyId: prepared.keyId,
    }).ok,
    false,
  );

  const approved = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Паллеты принимают поштучно.",
    serviceLayer: drafted.draft.serviceLayer,
    crib: drafted.draft.crib,
  });
  assert.ok(approved.ok);
  assert.deepEqual(withoutTime(trainer.readApprovedDossier(prepared.caseId)), {
    id: approved.dossier.id,
    caseId: prepared.caseId,
    material: "Паллеты принимают поштучно.",
    serviceLayer: "Маржа 12%.",
    crib: "Спросить срок.",
  });
  assert.equal(trainer.readDossier(prepared.dossierId)?.material, "Склад принимает паллеты.");
  assert.equal(JSON.stringify(trainer.readApprovedDossier(prepared.caseId)).includes("ПАЛЛЕТЫ-СЫРЬЁ"), false);

  const opened = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "заказчик",
    role: "разработчик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(opened.ok);
  assert.equal(opened.session.dossierId, approved.dossier.id);
  assert.equal(trainer.readDossier(opened.session.dossierId)?.material, "Паллеты принимают поштучно.");
});

test("ключи из keys.json переносятся в хранилище и читаются после перезапуска", () => {
  const directory = tempDirectory();
  const secret = "sk-ant-api03-secret-WXYZ";
  writeFileSync(
    join(directory, "keys.json"),
    JSON.stringify([
      {
        id: "key-1",
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret,
      },
    ]),
  );

  const trainer = start(directory);
  const keys = trainer.listKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0]?.id, "key-1");
  assert.equal(keys[0]?.protocol, "anthropic");
  assert.equal(keys[0]?.baseAddress, "https://api.anthropic.com");
  assert.equal(keys[0]?.modelName, "claude-sonnet");
  assert.equal(keys[0]?.secretPreview, "••••WXYZ");
  assert.equal(JSON.stringify(keys).includes(secret), false);
  assert.equal(existsSync(join(directory, "keys.json")), false);

  trainer.close();
  assert.equal(storeHasSecret(directory, secret), false);
  const again = start(directory).listKeys();
  assert.equal(again.length, 1);
  assert.equal(again[0]?.id, "key-1");
  assert.equal(again[0]?.secretPreview, "••••WXYZ");
  assert.equal(JSON.stringify(again).includes(secret), false);
});

test("открытый секрет прошлого хранилища сворачивается при открытии", () => {
  const directory = tempDirectory();
  const secret = "sk-test-not-a-live-key-PAST";
  start(directory).close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database
    .prepare("INSERT INTO keys (id, protocol, base_address, model_name, secret) VALUES (?, ?, ?, ?, ?)")
    .run("key-past", "anthropic", "https://api.anthropic.com", "claude-sonnet", secret);
  database.close();

  const trainer = start(directory);
  assert.equal(trainer.listKeys()[0]?.secretPreview, "••••PAST");
  trainer.close();
  assert.equal(storeHasSecret(directory, secret), false);
});

test("незавершённая очистка хранилища повторяется при открытии", () => {
  const directory = tempDirectory();
  const secret = "sk-test-not-a-live-key-LEFT";
  start(directory).close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  const insert = database.prepare(
    "INSERT INTO keys (id, protocol, base_address, model_name, secret) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run("key-left", "anthropic", "https://api.anthropic.com", "claude-sonnet", "sealed:dpapi:already-sealed");
  insert.run("key-gone", "anthropic", "https://api.anthropic.com", "claude-sonnet", secret);
  database.prepare("DELETE FROM keys WHERE id = ?").run("key-gone");
  database.prepare("INSERT INTO store_flags (name, value) VALUES ('plaintext-vacuum', 'pending')").run();
  database.close();
  assert.equal(storeHasSecret(directory, secret), true);

  const trainer = start(directory);
  assert.equal(trainer.listKeys()[0]?.secretPreview, "••••");
  trainer.close();
  assert.equal(storeHasSecret(directory, secret), false);

  const again = new DatabaseSync(join(directory, "store.sqlite"));
  const flag = again.prepare("SELECT value FROM store_flags WHERE name = 'plaintext-vacuum'").get();
  again.close();
  assert.equal(flag, undefined);
});

test("текст, зашифрованный другой учётной записью, секретом не становится", async () => {
  const directory = tempDirectory();
  const secret = "sk-test-not-a-live-key-WXYZ";
  const calls: ModelCall[] = [];
  const trainer = start(directory, remember(calls));
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  const row = database.prepare("SELECT secret FROM keys WHERE id = ?").get(keyId) as { secret: string };
  const stored = row.secret;
  const at = stored.length - 5;
  const flipped = `${stored.slice(0, at)}${stored[at] === "A" ? "B" : "A"}${stored.slice(at + 1)}`;
  database.prepare("UPDATE keys SET secret = ? WHERE id = ?").run(flipped, keyId);
  database.close();

  const again = start(directory, remember(calls));
  const keys = again.listKeys();
  assert.equal(keys[0]?.id, keyId);
  assert.equal(keys[0]?.secretPreview, "••••WXYZ");
  assert.equal(JSON.stringify(keys).includes(secret), false);
  assert.equal(JSON.stringify(keys).includes(flipped), false);

  const savedCase = again.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(savedCase.ok);
  const approved = again.approveDossier({
    caseId: savedCase.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  const openedSession = again.openSession({
    caseId: savedCase.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);

  const events = await take(again.reply(openedSession.session.id, "Какой срок поставки?"));
  assert.deepEqual(events, [{ kind: "failure", reason: "secret", message: "Секрет ключа не читается." }]);
  assert.equal(calls.length, 0);
  assert.equal(JSON.stringify(events).includes(secret), false);
  assert.equal(JSON.stringify(events).includes(flipped), false);
  again.close();
  assert.equal(storeHasSecret(directory, secret), false);
});

test("на Windows секрет читается через DPAPI той же учётной записи", { skip: process.platform !== "win32" }, () => {
  const directory = tempDirectory();
  const secret = "sk-test-not-a-live-key-WXYZ";
  const trainer = start(directory);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  trainer.close();

  assert.equal(storeHasSecret(directory, secret), false);
  const database = new DatabaseSync(join(directory, "store.sqlite"));
  const row = database.prepare("SELECT secret FROM keys WHERE id = ?").get(keyId) as { secret: string };
  database.close();
  const magic = "AQAAANCMnd8BFdERjHoAw";
  const at = row.secret.indexOf(magic);
  assert.ok(at >= 0);
  const blob = row.secret.slice(at).match(/^[A-Za-z0-9+/=]+/)?.[0];
  assert.ok(blob);
  assert.equal(openDpapi(blob), secret);
});

test("на macOS секрет читается через keychain той же учётной записи", { skip: process.platform !== "darwin" }, () => {
  const directory = tempDirectory();
  const secret = "sk-test-not-a-live-key-WXYZ";
  const trainer = start(directory);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  trainer.close();

  assert.equal(storeHasSecret(directory, secret), false);
  const database = new DatabaseSync(join(directory, "store.sqlite"));
  const row = database.prepare("SELECT secret FROM keys WHERE id = ?").get(keyId) as { secret: string };
  database.close();
  const prefix = "sealed:keychain:";
  assert.equal(row.secret.startsWith(prefix), true);
  const account = row.secret.slice(prefix.length);
  assert.notEqual(account, keyId);
  const result = spawnSync("security", ["find-generic-password", "-s", "interview-trainer", "-a", account, "-w"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), secret);
});

test("повторный перенос того же ключа не заводит вторую запись", () => {
  const directory = tempDirectory();
  const file = join(directory, "keys.json");
  const raw = JSON.stringify([
    {
      id: "key-1",
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    },
  ]);
  writeFileSync(file, raw);
  start(directory).close();

  writeFileSync(file, raw);
  const keys = start(directory).listKeys();
  assert.deepEqual(
    keys.map((key) => key.id),
    ["key-1"],
  );
  assert.equal(existsSync(file), false);
});

test("ключ с тем же id и другим секретом не затирает список", () => {
  const directory = tempDirectory();
  const file = join(directory, "keys.json");
  const raw = JSON.stringify([
    {
      id: "key-1",
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-AAAA",
    },
    {
      id: "key-1",
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-BBBB",
    },
  ]);
  writeFileSync(file, raw);

  assert.throws(() => openTrainer(directory));
  assert.equal(readFileSync(file, "utf8"), raw);

  writeFileSync(
    file,
    JSON.stringify([
      {
        id: "key-2",
        protocol: "openai-compatible",
        baseAddress: "https://api.deepseek.com",
        modelName: "deepseek-chat",
        secret: "sk-deepseek-secret-CCCC",
      },
    ]),
  );
  assert.deepEqual(
    start(directory).listKeys().map((key) => key.id),
    ["key-2"],
  );
});

test("новый keys.json, появившийся после снимка, тоже переносится", () => {
  const directory = tempDirectory();
  const legacy = join(directory, "keys.json");
  writeFileSync(
    legacy,
    JSON.stringify([
      {
        id: "key-old",
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      },
    ]),
  );
  renameSync(legacy, join(directory, "keys.json.migrating"));
  writeFileSync(
    legacy,
    JSON.stringify([
      {
        id: "key-new",
        protocol: "openai-compatible",
        baseAddress: "https://api.deepseek.com",
        modelName: "deepseek-chat",
        secret: "sk-deepseek-secret-9876",
      },
    ]),
  );

  const keys = start(directory).listKeys();
  assert.deepEqual(
    keys.map((key) => key.id),
    ["key-old", "key-new"],
  );
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(join(directory, "keys.json.migrating")), false);
});

test("сессия открывается ключом с тем id, который вернул список", () => {
  const directory = tempDirectory();
  writeFileSync(
    join(directory, "keys.json"),
    JSON.stringify([
      {
        id: " key-1 ",
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      },
    ]),
  );
  const trainer = start(directory);
  const keyId = trainer.listKeys()[0]?.id;
  assert.equal(keyId, " key-1 ");

  const savedCase = trainer.saveCase({ customerName: "Север", title: "Внедрение склада" });
  assert.ok(savedCase.ok);
  const approved = trainer.approveDossier({
    caseId: savedCase.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);

  const opened = trainer.openSession({
    caseId: savedCase.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId: keyId ?? "",
  });
  assert.ok(opened.ok);
  assert.equal(opened.session.keyId, " key-1 ");
  assert.deepEqual(
    trainer.openSession({
      caseId: savedCase.caseRecord.id,
      dossierId: approved.dossier.id,
      side: "заказчик",
      character: "заказчик",
      role: "разработчик",
      executorId: "владелец",
      keyId: "key-1",
    }),
    { ok: false, reason: "missing" },
  );
  assert.deepEqual(
    trainer.openSession({
      caseId: savedCase.caseRecord.id,
      dossierId: approved.dossier.id,
      side: "заказчик",
      character: "заказчик",
      role: "разработчик",
      executorId: "владелец",
      keyId: "   ",
    }),
    { ok: false, reason: "incomplete" },
  );
});

test("проект, досье, сессия, ход подготовки и ключ читаются после перезапуска", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);
  assert.deepEqual(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Не назвал срок поставки.",
    }),
    {
      ok: true,
      preparation: {
        caseId: prepared.caseId,
        role: "аналитик",
        executorId: "владелец",
        notes: ["Не назвал срок поставки."],
      },
    },
  );
  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Путает материал и служебный слой.",
    }).ok,
  );

  trainer.close();
  const restarted = start(directory);
  assert.deepEqual(restarted.readCase(prepared.caseId), {
    id: prepared.caseId,
    customerId: prepared.customerId,
    customerName: "Север",
    title: "Внедрение склада",
    characters: [],
    portfolioSent: false,
  });
  assert.deepEqual(withoutTime(restarted.readDossier(prepared.dossierId)), {
    id: prepared.dossierId,
    caseId: prepared.caseId,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.deepEqual(withoutTime(restarted.readSession(openedSession.session.id)), {
    id: openedSession.session.id,
    kind: "project",
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
    status: "open",
    configuration: "",
    knowledgeArea: "",
    mustAsk: [],
  });
  assert.deepEqual(restarted.readPreparation(prepared.caseId, "аналитик", "владелец"), {
    caseId: prepared.caseId,
    role: "аналитик",
    executorId: "владелец",
    notes: ["Не назвал срок поставки.", "Путает материал и служебный слой."],
  });
  const keys = restarted.listKeys();
  assert.deepEqual(
    keys.map((key) => ({
      id: key.id,
      protocol: key.protocol,
      baseAddress: key.baseAddress,
      modelName: key.modelName,
      secretPreview: key.secretPreview,
    })),
    [
      {
        id: prepared.keyId,
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secretPreview: "••••WXYZ",
      },
    ],
  );
  assert.equal(JSON.stringify(keys).includes(keyDraft.secret), false);
});

test("сессия не открывается по досье другого проекта", () => {
  const trainer = start();
  const prepared = prepare(trainer);
  const other = trainer.saveCase({ customerName: "Юг", title: "Касса" });
  assert.ok(other.ok);

  assert.deepEqual(
    trainer.openSession({
      caseId: other.caseRecord.id,
      dossierId: prepared.dossierId,
      side: "заказчик",
      character: "заказчик",
      role: "аналитик",
      executorId: "владелец",
      keyId: prepared.keyId,
    }),
    { ok: false, reason: "missing" },
  );
  assert.deepEqual(trainer.listOpenSessions(), []);
});

test("вторая открытая сессия той же тройки не создаётся", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  assert.deepEqual(openAnalyst(trainer, prepared), { ok: false, reason: "open" });

  trainer.close();
  const sessions = start(directory).listOpenSessions();
  assert.deepEqual(
    sessions.map((session) => session.id),
    [openedSession.session.id],
  );
});

test("сессия другой тройки создаётся", () => {
  const trainer = start();
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  assert.deepEqual(trainer.assignExecutor({ executorId: "другой-исполнитель", caseId: prepared.caseId }), {
    ok: true,
  });
  const otherExecutor = openAnalyst(trainer, prepared, "другой-исполнитель");
  assert.ok(otherExecutor.ok);

  const otherRole = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "заказчик",
    role: "разработчик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(otherRole.ok);

  const otherCase = trainer.saveCase({ customerName: "Юг", title: "Касса" });
  assert.ok(otherCase.ok);
  const otherDossier = trainer.approveDossier({
    caseId: otherCase.caseRecord.id,
    material: "Касса бьёт чек.",
    serviceLayer: "Смена закрывается вручную.",
    crib: "Спросить про возвраты.",
  });
  assert.ok(otherDossier.ok);
  const otherCaseSession = trainer.openSession({
    caseId: otherCase.caseRecord.id,
    dossierId: otherDossier.dossier.id,
    side: "внутренняя команда",
    character: "руководитель проекта",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(otherCaseSession.ok);

  assert.deepEqual(
    trainer.listOpenSessions().map((session) => ({
      id: session.id,
      caseId: session.caseId,
      role: session.role,
      executorId: session.executorId,
      side: session.side,
      character: session.character,
    })),
    [
      {
        id: openedSession.session.id,
        caseId: prepared.caseId,
        role: "аналитик",
        executorId: "владелец",
        side: "заказчик",
        character: "заказчик",
      },
      {
        id: otherExecutor.session.id,
        caseId: prepared.caseId,
        role: "аналитик",
        executorId: "другой-исполнитель",
        side: "заказчик",
        character: "заказчик",
      },
      {
        id: otherRole.session.id,
        caseId: prepared.caseId,
        role: "разработчик",
        executorId: "владелец",
        side: "заказчик",
        character: "заказчик",
      },
      {
        id: otherCaseSession.session.id,
        caseId: otherCase.caseRecord.id,
        role: "аналитик",
        executorId: "владелец",
        side: "внутренняя команда",
        character: "руководитель проекта",
      },
    ],
  );
});

test("сессия зовёт модель тем ключом, которым её открыли", async () => {
  const calls: ModelCall[] = [];
  const directory = tempDirectory();
  const trainer = start(directory, remember(calls));
  const prepared = prepare(trainer);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "openai-compatible",
      baseAddress: "https://api.deepseek.com",
      modelName: "deepseek-chat",
      secret: "sk-deepseek-secret-9876",
    }),
    { ok: true },
  );
  const openaiId = trainer.listKeys()[1]?.id;
  assert.ok(openaiId);

  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);
  const other = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: prepared.dossierId,
    side: "заказчик",
    character: "заказчик",
    role: "разработчик",
    executorId: "владелец",
    keyId: openaiId,
  });
  assert.ok(other.ok);

  assert.deepEqual(await take(trainer.reply(openedSession.session.id, "Какой срок поставки?")), [
    { kind: "speech", text: "Срок " },
    { kind: "speech", text: "— июнь." },
  ]);
  assert.equal(calls[0]?.protocol, "anthropic");
  assert.equal(calls[0]?.baseAddress, "https://api.anthropic.com");
  assert.equal(calls[0]?.modelName, "claude-sonnet");
  assert.equal(calls[0]?.secret, keyDraft.secret);
  assert.match(calls[0]?.messages[0]?.text ?? "", /Задай один следующий вопрос о том, что исполнитель понял/);
  assert.match(calls[0]?.messages[0]?.text ?? "", /Реплика исполнителя:\nКакой срок поставки\?/);
  assert.equal(calls[0]?.messages[0]?.text.includes("Срок — июнь."), false);

  await take(trainer.reply(other.session.id, "Где расчёт?"));
  assert.equal(calls[1]?.protocol, "openai-compatible");
  assert.equal(calls[1]?.baseAddress, "https://api.deepseek.com");
  assert.equal(calls[1]?.modelName, "deepseek-chat");
  assert.equal(calls[1]?.secret, "sk-deepseek-secret-9876");
  assert.match(calls[1]?.messages[0]?.text ?? "", /Реплика исполнителя:\nГде расчёт\?/);

  trainer.close();
  const restartedCalls: ModelCall[] = [];
  const restarted = start(directory, remember(restartedCalls));
  assert.deepEqual(await take(restarted.reply(openedSession.session.id, "Какой срок поставки?")), [
    { kind: "speech", text: "Срок " },
    { kind: "speech", text: "— июнь." },
  ]);
  assert.equal(restartedCalls[0]?.protocol, "anthropic");
  assert.equal(restartedCalls[0]?.baseAddress, "https://api.anthropic.com");
  assert.equal(restartedCalls[0]?.modelName, "claude-sonnet");
  assert.equal(restartedCalls[0]?.secret, keyDraft.secret);
  assert.match(restartedCalls[0]?.messages[0]?.text ?? "", /Реплика исполнителя:\nКакой срок поставки\?/);
  assert.equal(restartedCalls[0]?.messages[0]?.text.includes("Срок — июнь."), true);
});

test("речь модели приходит потоком, не дожидаясь конца ответа", async () => {
  let finished = false;
  const trainer = start(tempDirectory(), {
    async *complete() {
      yield "Срок ";
      await new Promise((resolve) => setTimeout(resolve, 30));
      finished = true;
      yield "— июнь.";
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  const iterator = trainer.reply(openedSession.session.id, "Какой срок поставки?")[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(finished, false);
  assert.deepEqual(first.value, { kind: "speech", text: "Срок " });
  const second = await iterator.next();
  assert.equal(finished, true);
  assert.deepEqual(second.value, { kind: "speech", text: "— июнь." });
  await iterator.return?.();
});

test("обрыв чтения отменяет вызов модели", async () => {
  let signal: AbortSignal | undefined;
  const trainer = start(tempDirectory(), {
    async *complete(_call, incoming) {
      signal = incoming;
      yield "Срок ";
      await new Promise<void>((resolve) => {
        if (incoming.aborted) {
          resolve();
          return;
        }
        incoming.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  const iterator = trainer.reply(openedSession.session.id, "Какой срок поставки?")[Symbol.asyncIterator]();
  assert.deepEqual((await iterator.next()).value, { kind: "speech", text: "Срок " });
  await iterator.return?.();
  assert.equal(signal?.aborted, true);
});

test("таймаут и ошибка модели не становятся речью", async () => {
  const calls: string[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      const line = (call.messages[0]?.text ?? "").split("Реплика исполнителя:\n").at(-1) ?? "";
      calls.push(line);
      if (line === "таймаут") {
        throw new ModelFailure("timeout");
      }
      if (line === "сбой") {
        yield "Срок ";
        throw new Error("внутренний сбой поставщика");
      }
      yield "речь";
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  assert.deepEqual(await take(trainer.reply(openedSession.session.id, "таймаут")), [
    { kind: "failure", reason: "timeout", message: "Модель не ответила вовремя." },
  ]);
  const failed = await take(trainer.reply(openedSession.session.id, "сбой"));
  assert.deepEqual(failed, [
    { kind: "speech", text: "Срок " },
    { kind: "failure", reason: "model", message: "Модель вернула ошибку." },
  ]);
  assert.equal(JSON.stringify(failed).includes("внутренний сбой поставщика"), false);
  const transcript = trainer.readTranscript(openedSession.session.id);
  assert.ok(transcript);
  assert.equal(
    transcript.some((line) => line.speaker === "персонаж" || line.text.includes("Срок")),
    false,
  );
  assert.deepEqual(await take(trainer.reply("нет-такой-сессии", "вопрос")), [
    { kind: "failure", reason: "missing", message: "Сессия не найдена." },
  ]);
  assert.deepEqual(await take(trainer.reply(openedSession.session.id, "   ")), []);
  assert.deepEqual(trainer.readTranscript(openedSession.session.id), transcript);
  assert.deepEqual(calls, ["таймаут", "сбой"]);
  assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
});

test("вопрос персонажа между попытками не даёт записать ту же реплику второй раз", async () => {
  let asks = 0;
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      const task = (call.messages[0]?.text ?? "").split("\n\n").at(-1) ?? "";
      if (task === "Реплика исполнителя:\nещё раз") {
        asks += 1;
        if (asks < 3) {
          throw new ModelFailure("timeout");
        }
        yield "речь";
        return;
      }
      if (task.startsWith("Задай один вопрос")) {
        yield "Как принимаете паллеты?";
        return;
      }
      yield "речь";
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  await take(trainer.reply(openedSession.session.id, "ещё раз"));
  await take(trainer.openingQuestion(openedSession.session.id));
  await take(trainer.reply(openedSession.session.id, "ещё раз"));
  const lines = trainer.readTranscript(openedSession.session.id) ?? [];
  assert.equal(lines.filter((line) => line.text === "ещё раз").length, 1);
  assert.equal(lines.some((line) => line.kind === "вопрос"), true);
  assert.equal(lines.some((line) => line.kind === "ответ"), false);

  await take(trainer.reply(openedSession.session.id, "ещё раз"));
  const answered = trainer.readTranscript(openedSession.session.id) ?? [];
  assert.equal(answered.filter((line) => line.speaker === "исполнитель" && line.text === "ещё раз").length, 1);
  assert.equal(answered.filter((line) => line.kind === "ответ").length, 1);

  await take(trainer.reply(openedSession.session.id, "ещё раз"));
  const again = trainer.readTranscript(openedSession.session.id) ?? [];
  assert.equal(again.filter((line) => line.speaker === "исполнитель" && line.text === "ещё раз").length, 2);
  assert.equal(again.filter((line) => line.kind === "ответ").length, 2);
});

test("два одновременных одинаковых вопроса оба остаются в стенограмме", { timeout: 5000 }, async () => {
  let entered = 0;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const trainer = start(tempDirectory(), {
    async *complete() {
      entered += 1;
      await gate;
      yield "речь";
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  const first = trainer.reply(openedSession.session.id, "один")[Symbol.asyncIterator]();
  const started = first.next();
  for (let attempt = 0; attempt < 50 && entered < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(entered, 1);
  const second = trainer.reply(openedSession.session.id, "один")[Symbol.asyncIterator]();
  const secondStarted = second.next();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(entered, 1);
  release();
  assert.deepEqual((await started).value, { kind: "speech", text: "речь" });
  assert.equal((await first.next()).done, true);
  assert.deepEqual((await secondStarted).value, { kind: "speech", text: "речь" });
  assert.equal((await second.next()).done, true);
  const lines = trainer.readTranscript(openedSession.session.id) ?? [];
  assert.equal(lines.filter((line) => line.speaker === "исполнитель" && line.text === "один").length, 2);
  assert.equal(lines.filter((line) => line.kind === "ответ").length, 2);
});

test("оборванная фраза персонажа не попадает в стенограмму", async () => {
  const trainer = start(tempDirectory(), {
    async *complete() {
      yield "Срок поставки — ";
      throw new ModelFailure("timeout");
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  assert.deepEqual(await take(trainer.reply(openedSession.session.id, "Какой срок поставки?")), [
    { kind: "speech", text: "Срок поставки — " },
    { kind: "failure", reason: "timeout", message: "Модель не ответила вовремя." },
  ]);
  assert.deepEqual(withoutTime(trainer.readTranscript(openedSession.session.id)), [
    { speaker: "исполнитель", kind: "реплика", text: "Какой срок поставки?" },
  ]);
  assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
});

test("оборванный первый вопрос оставляет стенограмму пустой", async () => {
  const trainer = start(tempDirectory(), {
    async *complete() {
      yield "Срок поставки — ";
      throw new ModelFailure("timeout");
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  const events = await take(trainer.openingQuestion(openedSession.session.id));
  assert.equal(events.some((event) => event.kind === "failure"), true);
  assert.deepEqual(trainer.readTranscript(openedSession.session.id), []);
  assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
});

test("договорённая реплика персонажа целиком лежит в стенограмме", async () => {
  const trainer = start(tempDirectory(), {
    async *complete() {
      yield "Срок ";
      yield "поставки — июнь.";
    },
  });
  const prepared = prepare(trainer);
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  await take(trainer.reply(openedSession.session.id, "Какой срок поставки?"));
  assert.deepEqual(withoutTime(trainer.readTranscript(openedSession.session.id)), [
    { speaker: "исполнитель", kind: "реплика", text: "Какой срок поставки?" },
    { speaker: "персонаж", kind: "ответ", text: "Срок поставки — июнь." },
  ]);
});

test("обрыв по длине не заканчивает сессию, не меняет ход и не становится черновиком", async () => {
  const limits: number[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      limits.push(call.maxTokens ?? -1);
      const line = call.messages[0]?.text ?? "";
      if (line.startsWith("Собери черновик")) {
        yield JSON.stringify({ material: "ОБРЕЗОК-ЧЕРНОВИКА", serviceLayer: "", crib: "" });
        throw new ModelFailure("model");
      }
      if (line.startsWith("Разбери законченную сессию")) {
        yield "Прозвучало служебное: маржа подрядчика.";
        throw new ModelFailure("model");
      }
      yield "Срок поставки — ";
      throw new ModelFailure("timeout");
    },
  });
  const prepared = prepare(trainer);
  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "НЕ-МЕНЯТЬ-ХОД",
    }).ok,
  );
  const notes = trainer.readPreparation(prepared.caseId, "аналитик", "владелец");
  const openedSession = openAnalyst(trainer, prepared);
  assert.ok(openedSession.ok);

  const events = await take(trainer.reply(openedSession.session.id, "Какой срок поставки?"));
  assert.equal(events.some((event) => event.kind === "failure" && event.reason === "timeout"), true);
  assert.equal(
    trainer.readTranscript(openedSession.session.id)?.some((line) => line.text.includes("Срок поставки — ")),
    false,
  );

  const drafted = await trainer.draftDossier({
    caseId: prepared.caseId,
    keyId: prepared.keyId,
    material: "паллеты",
    serviceLayer: "",
    crib: "",
  });
  assert.deepEqual(drafted, { ok: false, reason: "model" });
  assert.equal(JSON.stringify(drafted).includes("ОБРЕЗОК-ЧЕРНОВИКА"), false);
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.material, "Склад принимает паллеты.");

  const failed = await trainer.finishSession(openedSession.session.id);
  assert.deepEqual(failed, { ok: false, reason: "model" });
  assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
  assert.equal(trainer.readReview(openedSession.session.id), undefined);
  assert.deepEqual(trainer.readPreparation(prepared.caseId, "аналитик", "владелец"), notes);
  assert.deepEqual(limits, [REPLY_TOKENS, REPLY_TOKENS, DRAFT_TOKENS, REVIEW_TOKENS]);
  assert.ok(DRAFT_TOKENS >= DRAFT_LIMIT);
  assert.notEqual(DRAFT_TOKENS, REPLY_TOKENS);
  assert.notEqual(REVIEW_TOKENS, REPLY_TOKENS);
});

/** Собирает черновик из текста запроса: каждый слой остаётся между своими заголовками. */
function draftFromPrompt(text: string): { material: string; serviceLayer: string; crib: string } {
  const materialAt = text.indexOf("Материал проекта:\n");
  const serviceAt = text.indexOf("\nСлужебный слой:\n");
  const cribAt = text.indexOf("\nШпаргалка проекта:\n");
  assert.ok(materialAt >= 0 && serviceAt > materialAt && cribAt > serviceAt);
  return {
    material: text.slice(materialAt + "Материал проекта:\n".length, serviceAt).trim(),
    serviceLayer: text.slice(serviceAt + "\nСлужебный слой:\n".length, cribAt).trim(),
    crib: text.slice(cribAt + "\nШпаргалка проекта:\n".length).trim(),
  };
}

test("тренажёр не назначает слой файлу сам", () => {
  const trainer = start();
  const prepared = prepare(trainer);
  const before = trainer.readApprovedDossier(prepared.caseId);
  assert.ok(before);

  assert.deepEqual(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "служебный-слой.xlsx",
      layer: "",
      extractedText: "НЕ-УГАДЫВАТЬ",
    }),
    { ok: false, reason: "layer" },
  );
  assert.deepEqual(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "служебный-слой.xlsx",
      layer: "служебный",
      extractedText: "НЕ-УГАДЫВАТЬ",
    }),
    { ok: false, reason: "layer" },
  );
  assert.deepEqual(trainer.listSourceFiles(prepared.caseId), []);
  assert.deepEqual(trainer.readApprovedDossier(prepared.caseId), before);
  assert.equal(JSON.stringify(trainer.readApprovedDossier(prepared.caseId)).includes("НЕ-УГАДЫВАТЬ"), false);
});

test("извлечённый текст входит в черновик слоя, который назвал владелец", async () => {
  const calls: ModelCall[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: [{ role: "user", text }],
      });
      yield JSON.stringify(draftFromPrompt(text));
    },
  });
  const prepared = prepare(trainer);
  const before = trainer.readApprovedDossier(prepared.caseId);
  assert.ok(before);

  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "протокол.xlsx",
      layer: "material",
      extractedText: "ТЕКСТ-МАТЕРИАЛА",
    }).ok,
  );
  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "служебная-записка.xlsx",
      layer: "serviceLayer",
      extractedText: "ТЕКСТ-СЛУЖЕБНЫЙ",
    }).ok,
  );
  assert.deepEqual(trainer.readApprovedDossier(prepared.caseId), before);

  const drafted = await trainer.draftDossier({
    caseId: prepared.caseId,
    keyId: prepared.keyId,
    material: "ВСТАВКА-МАТЕРИАЛ",
    serviceLayer: "ВСТАВКА-СЛУЖЕБНЫЙ",
    crib: "",
  });
  assert.ok(drafted.ok);
  assert.equal(drafted.draft.material.includes("ТЕКСТ-МАТЕРИАЛА"), true);
  assert.equal(drafted.draft.material.includes("ВСТАВКА-МАТЕРИАЛ"), true);
  assert.equal(drafted.draft.material.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
  assert.equal(drafted.draft.serviceLayer.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), true);
  assert.equal(drafted.draft.serviceLayer.includes("ВСТАВКА-СЛУЖЕБНЫЙ"), true);
  assert.equal(drafted.draft.serviceLayer.includes("ТЕКСТ-МАТЕРИАЛА"), false);
  assert.equal(drafted.draft.crib.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
  assert.equal(drafted.draft.crib.includes("ТЕКСТ-МАТЕРИАЛА"), false);
  assert.deepEqual(trainer.readApprovedDossier(prepared.caseId), before);

  const pastedPrompt = calls[0]?.messages[0]?.text ?? "";
  const materialHeading = pastedPrompt.indexOf("Материал проекта:");
  const serviceHeading = pastedPrompt.indexOf("Служебный слой:");
  const cribHeading = pastedPrompt.indexOf("Шпаргалка проекта:");
  assert.ok(materialHeading >= 0 && serviceHeading > materialHeading && cribHeading > serviceHeading);
  assert.equal(pastedPrompt.slice(serviceHeading, cribHeading).includes("ТЕКСТ-МАТЕРИАЛА"), false);

  assert.equal(calls.length, 3);
  const materialPart = calls.find((call) => call.messages[0]?.text.includes("ТЕКСТ-МАТЕРИАЛА"))?.messages[0]?.text ?? "";
  const servicePart = calls.find((call) => call.messages[0]?.text.includes("ТЕКСТ-СЛУЖЕБНЫЙ"))?.messages[0]?.text ?? "";
  assert.equal(materialPart.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
  assert.equal(servicePart.includes("ТЕКСТ-МАТЕРИАЛА"), false);

  const other = trainer.addCase({ customerId: prepared.customerId, title: "Касса" });
  assert.ok(other.ok);
  const otherDraft = await trainer.draftDossier({
    caseId: other.caseRecord.id,
    keyId: prepared.keyId,
    material: "ТОЛЬКО-КАССА",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(otherDraft.ok);
  assert.equal(otherDraft.draft.material.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
  assert.equal(otherDraft.draft.serviceLayer.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
  assert.equal(calls.at(-1)?.messages[0]?.text.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
});

test("сессия получает утверждённый текст, а не исходный файл", async () => {
  const calls: ModelCall[] = [];
  const trainer = start(tempDirectory(), remember(calls));
  const prepared = prepare(trainer);
  const before = trainer.readApprovedDossier(prepared.caseId);
  assert.ok(before);
  const raw = "СЫРОЙ-ФАЙЛ-ПАЛЛЕТЫ";

  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "протокол.xlsx",
      layer: "material",
      extractedText: raw,
    }).ok,
  );
  assert.deepEqual(trainer.readApprovedDossier(prepared.caseId), before);

  const approved = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Паллеты принимают поштучно.",
    serviceLayer: before.serviceLayer,
    crib: before.crib,
  });
  assert.ok(approved.ok);
  const opened = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(opened.ok);
  await take(trainer.openingQuestion(opened.session.id));
  const prompt = calls[0]?.messages[0]?.text ?? "";
  assert.equal(prompt.includes("Паллеты принимают поштучно."), true);
  assert.equal(prompt.includes(raw), false);
  assert.equal(prompt.includes("протокол.xlsx"), false);

  const late = "ПОЗДНИЙ-ФАЙЛ-НА-ДИСКЕ";
  assert.ok(
    trainer.addSourceFile({
      caseId: prepared.caseId,
      name: "новый.txt",
      layer: "serviceLayer",
      extractedText: late,
    }).ok,
  );
  assert.deepEqual(trainer.readApprovedDossier(prepared.caseId), approved.dossier);
  calls.length = 0;
  await take(trainer.reply(opened.session.id, "Какой срок?"));
  const replyPrompt = calls[0]?.messages[0]?.text ?? "";
  assert.equal(replyPrompt.includes("Паллеты принимают поштучно."), true);
  assert.equal(replyPrompt.includes(raw), false);
  assert.equal(replyPrompt.includes(late), false);
});

test("прокси установки прячет пароль и неадрес не записывает", () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory);
  opened.push(trainer);
  assert.equal(trainer.proxyPreview(), undefined);
  assert.deepEqual(trainer.saveProxy({ proxyUrl: "не адрес" }), { ok: false, reason: "address" });
  assert.deepEqual(trainer.saveProxy({ proxyUrl: "ftp://127.0.0.1:9" }), { ok: false, reason: "address" });
  assert.equal(trainer.proxyPreview(), undefined);
  assert.deepEqual(trainer.saveProxy({ proxyUrl: "http://owner:secret-proxy@127.0.0.1:9" }), { ok: true });
  assert.equal(trainer.proxyPreview(), "http://127.0.0.1:9");
  const database = new DatabaseSync(join(directory, "store.sqlite"), { readOnly: true });
  const row = database.prepare("SELECT value FROM store_flags WHERE name = 'proxy'").get() as { value: string };
  database.close();
  assert.equal(row.value.startsWith("sealed:"), true);
  assert.equal(row.value.includes("secret-proxy"), false);
  assert.deepEqual(trainer.saveProxy({ proxyUrl: "http://127.0.0.1:8", executorId: "чужой" }), {
    ok: false,
    reason: "forbidden",
  });
  assert.equal(trainer.proxyPreview(), "http://127.0.0.1:9");
  assert.deepEqual(trainer.clearProxy({ executorId: "чужой" }), { ok: false, reason: "forbidden" });
  assert.deepEqual(trainer.clearProxy(), { ok: true });
  assert.equal(trainer.proxyPreview(), undefined);
});

test("время открытия сессии одно и то же при чтении", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const prepared = prepare(trainer);
  const opened = openAnalyst(trainer, prepared);
  assert.ok(opened.ok);

  const at = trainer.readSession(opened.session.id)?.createdAt;
  assert.equal(typeof at, "string");
  assert.equal((at ?? "").length > 0, true);
  assert.equal(trainer.readSession(opened.session.id)?.createdAt, at);

  trainer.close();
  const restarted = start(directory);
  assert.equal(restarted.readSession(opened.session.id)?.createdAt, at);
});

test("у каждой реплики стенограммы своё время, и вторая не раньше первой", async () => {
  const trainer = start(tempDirectory(), remember([]));
  const prepared = prepare(trainer);
  const opened = openAnalyst(trainer, prepared);
  assert.ok(opened.ok);

  await take(trainer.reply(opened.session.id, "Какой срок поставки?"));
  await take(trainer.reply(opened.session.id, "А маржа?"));

  const lines = trainer.readTranscript(opened.session.id) ?? [];
  assert.equal(lines.length, 4);
  for (const line of lines) {
    assert.equal((line.createdAt ?? "").length > 0, true);
  }
  assert.equal((lines[1]?.createdAt ?? "") >= (lines[0]?.createdAt ?? ""), true);
  assert.equal((lines[2]?.createdAt ?? "") >= (lines[1]?.createdAt ?? ""), true);
  assert.equal((lines[3]?.createdAt ?? "") >= (lines[2]?.createdAt ?? ""), true);
});

test("у каждой версии досье своё время, а открытая сессия держит прежнюю", () => {
  const trainer = start(tempDirectory());
  const prepared = prepare(trainer);
  const opened = openAnalyst(trainer, prepared);
  assert.ok(opened.ok);

  const second = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Склад принимает паллеты и коробки.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(second.ok);

  const first = trainer.readDossier(prepared.dossierId);
  assert.equal((first?.createdAt ?? "").length > 0, true);
  assert.equal((second.dossier.createdAt ?? "").length > 0, true);
  assert.notEqual(second.dossier.id, prepared.dossierId);
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.id, second.dossier.id);
  assert.equal(trainer.readSession(opened.session.id)?.dossierId, prepared.dossierId);
});

test("хранилище без колонок времени открывается и текст не теряет", async () => {
  const directory = tempDirectory();
  const trainer = start(directory, remember([]));
  const prepared = prepare(trainer);
  const opened = openAnalyst(trainer, prepared);
  assert.ok(opened.ok);
  await take(trainer.reply(opened.session.id, "Какой срок поставки?"));
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database.exec(`
    ALTER TABLE sessions DROP COLUMN created_at;
    ALTER TABLE transcript DROP COLUMN created_at;
    ALTER TABLE dossiers DROP COLUMN created_at;
    PRAGMA user_version = 1;
  `);
  database.close();

  const restarted = start(directory);
  const session = restarted.readSession(opened.session.id);
  assert.equal(session?.createdAt, "");
  assert.equal(session?.status, "open");
  assert.equal(session?.dossierId, prepared.dossierId);

  const lines = restarted.readTranscript(opened.session.id) ?? [];
  assert.equal(lines.length, 2);
  assert.equal(
    lines.every((line) => line.createdAt === ""),
    true,
  );
  assert.equal(lines[0]?.text, "Какой срок поставки?");
  assert.equal(lines[0]?.kind, "реплика");

  const dossier = restarted.readDossier(prepared.dossierId);
  assert.equal(dossier?.createdAt, "");
  assert.equal(dossier?.material, "Склад принимает паллеты.");
  assert.equal(restarted.listKeys().length, 1);
});

test("список ключей показывает хвост и не расшифровывает секрет", () => {
  const directory = tempDirectory();
  const secret = "sk-ant-api03-secret-WXYZ";
  const trainer = start(directory);
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }).ok,
  );
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  const stored = database.prepare("SELECT secret, secret_tail FROM keys").get() as {
    secret: string;
    secret_tail: string;
  };
  assert.equal(stored.secret.startsWith("sealed:"), true);
  assert.equal(stored.secret.includes(secret), false);
  assert.equal(stored.secret_tail, "WXYZ");
  database.prepare("UPDATE keys SET secret = ?").run("sealed:dpapi:AA");
  database.close();

  const restarted = start(directory);
  assert.deepEqual(
    restarted.listKeys().map((key) => key.secretPreview),
    ["••••WXYZ"],
  );
  assert.equal(storeHasSecret(directory, secret), false);
});

test("досье из трёх пустых слоёв не утверждается", () => {
  const trainer = start(tempDirectory());
  const saved = trainer.saveCase({ customerName: "Юг", title: "Пустое досье", characters: [] });
  assert.ok(saved.ok);

  assert.deepEqual(
    trainer.approveDossier({ caseId: saved.caseRecord.id, material: "", serviceLayer: " ", crib: "\n" }),
    { ok: false, reason: "incomplete" },
  );
  assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);

  const filled = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(filled.ok);
  assert.equal(trainer.readApprovedDossier(saved.caseRecord.id)?.material, "Склад принимает паллеты.");
});

test("линия персонажа заказчика собирается вызовом без текста служебного слоя", async () => {
  const secret = "СЕКРЕТ-МАРЖА-64 ночная ставка склада.";
  const paraphrase = "Ночная маржа склада завышена и вслух не называется.";
  const crib = "ШПАРГАЛКА-64 спросить про ворота.";
  const calls: ModelCall[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
      });
      const text = call.messages[0]?.text ?? "";
      if (text.startsWith(CUSTOMER_LINE_TASK)) {
        yield "Давить на срок.";
        return;
      }
      yield "Какой срок внедрения?";
    },
  });
  assert.deepEqual(trainer.saveKey(keyDraft), { ok: true });
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const savedCase = trainer.saveCase({
    customerName: "Север",
    title: "Внедрение склада",
    characters: ["Анна"],
  });
  assert.ok(savedCase.ok);
  const approved = trainer.approveDossier({
    caseId: savedCase.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: secret,
    crib,
  });
  assert.ok(approved.ok);
  assert.deepEqual(
    trainer.writePreparation({
      caseId: savedCase.caseRecord.id,
      role: "аналитик",
      executorId: "владелец",
      note: `Давить на срок. ${secret} ${paraphrase}`,
    }).ok,
    true,
  );

  const customer = trainer.openSession({
    caseId: savedCase.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(customer.ok);
  await take(trainer.reply(customer.session.id, "Какой срок внедрения?"));

  const lineCall = calls.find((call) => call.messages[0]?.text.startsWith(CUSTOMER_LINE_TASK));
  assert.ok(lineCall);
  const lineRequest = lineCall.messages[0]?.text ?? "";
  assert.equal(lineRequest.includes(secret), false);
  assert.equal(lineRequest.includes(crib), false);
  assert.equal(lineRequest.includes(paraphrase), true);

  const customerPrompt = calls.at(-1)?.messages[0]?.text ?? "";
  assert.equal(customerPrompt.startsWith(CUSTOMER_LINE_TASK), false);
  assert.equal(customerPrompt.includes("Давить на срок."), true);
  assert.equal(customerPrompt.includes(paraphrase), false);
  assert.equal(customerPrompt.includes(secret), false);
  const stored = trainer.readPreparation(savedCase.caseRecord.id, "аналитик", "владелец");
  assert.equal(stored?.notes[0]?.includes(secret), true);
  assert.equal(stored?.notes[0]?.includes(paraphrase), true);

  const internal = trainer.openSession({
    caseId: savedCase.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "внутренняя команда",
    character: "функциональный архитектор",
    role: "разработчик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(internal.ok);
  await take(trainer.reply(internal.session.id, "Какой срок внедрения?"));
  const internalPrompt = calls.at(-1)?.messages[0]?.text ?? "";
  assert.equal(internalPrompt.includes("Служебный слой:"), true);
  assert.equal(internalPrompt.includes(secret), true);
  assert.equal(calls.filter((call) => call.messages[0]?.text.startsWith(CUSTOMER_LINE_TASK)).length, 1);
});

test("пустой ответ сборки линии не возвращает черновик персонажу", async () => {
  const calls: ModelCall[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
      });
      const text = call.messages[0]?.text ?? "";
      if (text.startsWith(CUSTOMER_LINE_TASK)) {
        yield "Маржа подрядчика 12%.";
        return;
      }
      yield "Какой срок внедрения?";
    },
  });
  const prepared = prepare(trainer);
  assert.equal(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Давить на срок. Маржа подрядчика 12%.",
    }).ok,
    true,
  );
  const customer = openAnalyst(trainer, prepared);
  assert.ok(customer.ok);
  await take(trainer.reply(customer.session.id, "Какой срок внедрения?"));
  const prompt = calls.filter((call) => !call.messages[0]?.text.startsWith(CUSTOMER_LINE_TASK)).at(-1)?.messages[0]?.text ?? "";
  assert.equal(prompt.includes("Линия поведения:\nнет"), true);
  assert.equal(prompt.includes("Давить на срок."), false);
  assert.equal(prompt.includes("Маржа подрядчика 12%."), false);
});

test("сбой сборки линии не возвращает черновик персонажу", async () => {
  const calls: ModelCall[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
      });
      const text = call.messages[0]?.text ?? "";
      if (text.startsWith(CUSTOMER_LINE_TASK)) {
        throw new ModelFailure("model");
      }
      yield "Какой срок внедрения?";
    },
  });
  const prepared = prepare(trainer);
  assert.equal(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Давить на срок. Маржа подрядчика 12%.",
    }).ok,
    true,
  );
  const customer = openAnalyst(trainer, prepared);
  assert.ok(customer.ok);
  await take(trainer.reply(customer.session.id, "Какой срок внедрения?"));
  const prompt = calls.filter((call) => !call.messages[0]?.text.startsWith(CUSTOMER_LINE_TASK)).at(-1)?.messages[0]?.text ?? "";
  assert.equal(prompt.includes("Линия поведения:\nнет"), true);
  assert.equal(prompt.includes("Давить на срок."), false);
});

test("кэш линии вырезает служебный текст нового досье", async () => {
  const leaked = "Скрытая фраза склада.";
  const calls: ModelCall[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call) {
      calls.push({
        protocol: call.protocol,
        baseAddress: call.baseAddress,
        modelName: call.modelName,
        secret: call.secret,
        messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
      });
      const text = call.messages[0]?.text ?? "";
      if (text.startsWith(CUSTOMER_LINE_TASK)) {
        yield `Давить на срок. ${leaked}`;
        return;
      }
      yield "Какой срок внедрения?";
    },
  });
  const prepared = prepare(trainer);
  assert.equal(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Давить на срок.",
    }).ok,
    true,
  );
  const first = openAnalyst(trainer, prepared);
  assert.ok(first.ok);
  await take(trainer.reply(first.session.id, "Какой срок внедрения?"));
  assert.equal((await trainer.finishSession(first.session.id)).ok, true);

  const again = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Склад принимает паллеты.",
    serviceLayer: leaked,
    crib: "Спросить про сроки.",
  });
  assert.ok(again.ok);
  const second = trainer.openSession({
    caseId: prepared.caseId,
    dossierId: again.dossier.id,
    side: "заказчик",
    character: "заказчик",
    role: "аналитик",
    executorId: "владелец",
    keyId: prepared.keyId,
  });
  assert.ok(second.ok);
  await take(trainer.reply(second.session.id, "Какой срок внедрения?"));
  const prompt = calls.filter((call) => !call.messages[0]?.text.startsWith(CUSTOMER_LINE_TASK)).at(-1)?.messages[0]?.text ?? "";
  assert.equal(prompt.includes(leaked), false);
  assert.equal(prompt.includes("Давить на срок."), true);
});

test("обрыв сборки линии не зовёт персонажа и отпускает очередь", async () => {
  let entered = (): void => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let lineCalls = 0;
  const kinds: string[] = [];
  const trainer = start(tempDirectory(), {
    async *complete(call, incoming) {
      const text = call.messages[0]?.text ?? "";
      if (text.startsWith(CUSTOMER_LINE_TASK)) {
        lineCalls += 1;
        kinds.push("line");
        if (lineCalls === 1) {
          entered();
          await new Promise<void>((resolve) => {
            if (incoming.aborted) {
              resolve();
              return;
            }
            incoming.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }
        yield "Давить на срок.";
        return;
      }
      kinds.push("character");
      yield "Какой срок внедрения?";
    },
  });
  const prepared = prepare(trainer);
  assert.equal(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Давить на срок.",
    }).ok,
    true,
  );
  const customer = openAnalyst(trainer, prepared);
  assert.ok(customer.ok);
  const controller = new AbortController();
  const iterator = trainer.reply(customer.session.id, "Какой срок внедрения?", controller.signal)[Symbol.asyncIterator]();
  const pending = iterator.next();
  await started;
  controller.abort();
  const step = await pending;
  assert.equal(step.done, true);
  assert.equal(kinds.includes("character"), false);

  const speech = await take(trainer.reply(customer.session.id, "Какой срок внедрения?"));
  assert.equal(speech.some((event) => event.kind === "speech"), true);
  assert.equal(kinds.includes("character"), true);
});

for (const kind of ["проект", "роль"]) {
  function conversation(model: ModelPort) {
    const trainer = start(tempDirectory(), model);
    const prepared = prepare(trainer);
    const openRole = () => trainer.openRoleSession({
      role: "аналитик", executorId: "владелец", keyId: prepared.keyId,
    });
    const session = kind === "проект" ? openAnalyst(trainer, prepared) : openRole();
    assert.ok(session.ok);
    return { trainer, id: session.session.id, openRole };
  }

  test(`завершение ждёт первый вопрос и очередь принятых ходов — ${kind}`, async () => {
    const reviews: string[] = [];
    let calls = 0;
    const { trainer, id, openRole } = conversation({
      async *complete(call) {
        if (call.maxTokens === REVIEW_TOKENS) {
          reviews.push(call.messages[0].text);
          yield "Разбор разговора.";
          return;
        }
        yield `Ответ №${++calls}`;
      },
    });

    // Первый вопрос виден, но ещё не записан. Оба ответа приняты до завершения.
    const first = trainer.openingQuestion(id)[Symbol.asyncIterator]();
    assert.deepEqual((await first.next()).value, { kind: "speech", text: "Ответ №1" });
    const a = take(trainer.reply(id, "Ход А"));
    const b = take(trainer.reply(id, "Ход Б"));
    const finish = trainer.finishSession(id);
    assert.deepEqual(await trainer.finishSession(id), { ok: false, reason: "finished" });
    assert.deepEqual(await take(trainer.reply(id, "Лишний ход")), []);
    assert.deepEqual(await take(trainer.openingQuestion(id)), []);
    const other = openRole();
    assert.ok(other.ok);
    assert.deepEqual(await take(trainer.reply(other.session.id, "Другой разговор")), [
      { kind: "speech", text: "Ответ №2" },
    ]);
    assert.equal(reviews.length, 0);
    assert.deepEqual(trainer.readTranscript(id), []);
    assert.equal((await first.next()).done, true);
    await Promise.all([a, b]);
    assert.ok((await finish).ok);

    const expected = ["Ответ №1", "Ход А", "Ответ №3", "Ход Б", "Ответ №4"];
    assert.deepEqual(trainer.readTranscript(id)?.map((line) => line.text), expected);
    assert.equal(reviews.length, 1);
    assert.deepEqual(reviews[0].match(/Ответ №\d|Ход [АБ]/gu), expected);
    assert.deepEqual(await take(trainer.reply(id, "После разбора")), []);
    assert.equal(calls, 4);
  });

  test(`завершение ждёт запись уже выданного ответа — ${kind}`, async () => {
    const reviews: string[] = [];
    const { trainer, id } = conversation({
      async *complete(call) {
        if (call.maxTokens === REVIEW_TOKENS) {
          reviews.push(call.messages[0].text);
          yield "Итог.";
          return;
        }
        yield "Ответ на экране";
      },
    });
    const stream = trainer.reply(id, "Последняя реплика")[Symbol.asyncIterator]();
    assert.equal((await stream.next()).done, false);
    const finish = trainer.finishSession(id);
    assert.equal((await stream.next()).done, true);
    assert.ok((await finish).ok);
    assert.match(reviews[0], /Последняя реплика[\s\S]*Ответ на экране/u);
  });

  test(`завершение после ошибок ответа и разбора допускает продолжение — ${kind}`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const reviewing = new Promise<void>((resolve) => { entered = resolve; });
    const reviews: string[] = [];
    let replies = 0;
    const { trainer, id } = conversation({
      async *complete(call) {
        if (call.maxTokens === REVIEW_TOKENS) {
          reviews.push(call.messages[0].text);
          if (reviews.length === 1) {
            entered();
            await gate;
            throw new ModelFailure("timeout");
          }
          yield "Итог повтора.";
          return;
        }
        if (++replies === 1) throw new ModelFailure("timeout");
        yield "Новый ответ";
      },
    });
    const failed = take(trainer.reply(id, "Реплика без ответа"));
    const finish = trainer.finishSession(id);
    assert.equal((await failed)[0].kind, "failure");
    await reviewing;
    assert.match(reviews[0], /Реплика без ответа/u);
    assert.deepEqual(await take(trainer.reply(id, "Лишняя реплика")), []);
    assert.deepEqual(await take(trainer.openingQuestion(id)), []);
    assert.deepEqual(await trainer.finishSession(id), { ok: false, reason: "finished" });
    release();
    assert.deepEqual(await finish, { ok: false, reason: "timeout" });
    assert.equal(trainer.readSession(id)?.status, "open");
    assert.equal(trainer.readReview(id), undefined);
    await take(trainer.reply(id, "Продолжение"));
    assert.ok((await trainer.finishSession(id)).ok);
    assert.equal(replies, 2);
    assert.equal(reviews.length, 2);
    assert.match(reviews[1], /Реплика без ответа[\s\S]*Продолжение[\s\S]*Новый ответ/u);
    assert.deepEqual(trainer.readTranscript(id)?.map((line) => line.text), [
      "Реплика без ответа", "Продолжение", "Новый ответ",
    ]);
  });
}

test("досье проекта и ход подготовки читаются по индексу, чужой проект не попадает", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const prepared = prepare(trainer);

  const second = trainer.approveDossier({
    caseId: prepared.caseId,
    material: "Склад принимает и коробки.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(second.ok);
  assert.equal(trainer.readDossier(prepared.dossierId)?.material, "Склад принимает паллеты.");
  assert.equal(trainer.readDossier(second.dossier.id)?.material, "Склад принимает и коробки.");
  assert.equal(trainer.readApprovedDossier(prepared.caseId)?.id, second.dossier.id);

  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Первый пробел",
    }).ok,
  );
  assert.ok(
    trainer.writePreparation({
      caseId: prepared.caseId,
      role: "аналитик",
      executorId: "владелец",
      note: "Второй пробел",
    }).ok,
  );
  assert.deepEqual(trainer.readPreparation(prepared.caseId, "аналитик", "владелец")?.notes, [
    "Первый пробел",
    "Второй пробел",
  ]);

  const foreign = trainer.saveCase({ customerName: "Юг", title: "Чужой проект", characters: [] });
  assert.ok(foreign.ok);
  assert.equal(trainer.readApprovedDossier(foreign.caseRecord.id), undefined);
  assert.equal(trainer.readPreparation(foreign.caseRecord.id, "аналитик", "владелец"), undefined);

  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"), { readOnly: true });
  const dossierPlan = database
    .prepare("EXPLAIN QUERY PLAN SELECT id FROM dossiers WHERE case_id = ? ORDER BY rowid DESC LIMIT 1")
    .all(prepared.caseId) as { detail: string }[];
  const notesPlan = database
    .prepare(
      "EXPLAIN QUERY PLAN SELECT note FROM preparation_notes WHERE case_id = ? AND role = ? AND executor_id = ? ORDER BY rowid",
    )
    .all(prepared.caseId, "аналитик", "владелец") as { detail: string }[];
  database.close();

  assert.equal(
    dossierPlan.some((row) => row.detail.includes("dossiers_case")),
    true,
  );
  assert.equal(
    notesPlan.some((row) => row.detail.includes("preparation_notes_triple")),
    true,
  );
});

test("хранилище без индексов открывается, записи на месте, индексы появляются", () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const prepared = prepare(trainer);
  const opened = openAnalyst(trainer, prepared);
  assert.ok(opened.ok);
  trainer.close();

  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database.exec(`
    DROP INDEX dossiers_case;
    DROP INDEX preparation_notes_triple;
    PRAGMA user_version = 2;
  `);
  database.close();

  const restarted = start(directory);
  assert.equal(restarted.readApprovedDossier(prepared.caseId)?.material, "Склад принимает паллеты.");
  assert.equal(restarted.readSession(opened.session.id)?.status, "open");
  assert.equal(restarted.listKeys().length, 1);
  restarted.close();

  const again = new DatabaseSync(join(directory, "store.sqlite"), { readOnly: true });
  const names = (again.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map(
    (row) => row.name,
  );
  again.close();
  assert.equal(names.includes("dossiers_case"), true);
  assert.equal(names.includes("preparation_notes_triple"), true);
});

test("итог разбора остаётся на своей сессии, поздний разбор его не переписывает", async () => {
  const directory = tempDirectory();
  const gap = "Пробел-93";
  const reviews: string[] = [
    `Первый разбор с баллом 8 из 10.\nХОД\n${JSON.stringify({
      gaps: [gap],
      covered: [],
      watch: [],
      divergence: ["Расхождение-93"],
      line: "Линия-93",
      proposals: [],
    })}`,
  ];
  const trainer = start(directory, {
    async *complete() {
      yield reviews.shift() ?? "нет разбора";
    },
  });
  const prepared = prepare(trainer);

  const opened = openAnalyst(trainer, prepared);
  assert.ok(opened.ok);
  const finished = await trainer.finishSession(opened.session.id);
  assert.ok(finished.ok);
  assert.equal("score" in finished.review, false);
  assert.equal(finished.review.text.includes("8 из 10"), true);

  const firstReview = trainer.readReview(opened.session.id);
  assert.equal(firstReview?.text.includes("8 из 10"), true);
  assert.deepEqual(firstReview?.facts?.gaps, [gap]);
  assert.deepEqual(firstReview?.facts?.divergence, ["Расхождение-93"]);
  assert.equal(firstReview?.facts?.line, "Линия-93");
  assert.deepEqual(Object.keys(firstReview ?? {}).sort(), ["facts", "text"]);

  const entries = trainer.readPreparationEntries(prepared.caseId, "аналитик", "владелец");
  const gapEntry = entries.find((entry) => entry.kind === "gap" && entry.text === gap);
  assert.ok(gapEntry);

  reviews.push(
    `Второй разбор.\nХОД\n${JSON.stringify({
      gaps: [],
      covered: [gapEntry.id],
      watch: [],
      divergence: [],
      line: "",
      proposals: [],
    })}`,
  );
  const second = openAnalyst(trainer, prepared);
  assert.ok(second.ok);
  const secondFinished = await trainer.finishSession(second.session.id);
  assert.ok(secondFinished.ok);

  assert.deepEqual(trainer.readReview(opened.session.id), firstReview);
  const after = trainer.readPreparationEntries(prepared.caseId, "аналитик", "владелец");
  assert.equal(after.find((entry) => entry.id === gapEntry.id)?.status, "closed");
});

function entranceProject(directory: string, model: ModelPort) {
  const trainer = openTrainer(directory, model, undefined, { entrance: true });
  opened.push(trainer);
  assert.ok(trainer.createFirstAdministrator({ login: "admin", password: "adminpass1" }).ok);
  const admin = { login: "admin", role: "администратор" as const, executorId: "владелец" };
  assert.equal(trainer.saveKey({ ...keyDraft, actor: admin }).ok, true);
  const keyId = trainer.listKeys(admin)[0]?.id;
  assert.ok(keyId);
  const leaderAccount = trainer.createAccount({
    actor: admin,
    login: "lead",
    password: "leadpass1",
    role: "руководитель",
  });
  assert.ok(leaderAccount.ok);
  const leader = {
    login: "lead",
    role: "руководитель" as const,
    executorId: leaderAccount.account.executorId,
  };
  const people = ["work1", "work2"].map((login) => {
    const account = trainer.createAccount({
      actor: admin,
      login,
      password: "workpass1",
      role: "исполнитель",
    });
    assert.ok(account.ok);
    return {
      login,
      role: "исполнитель" as const,
      executorId: account.account.executorId,
    };
  });
  const savedCase = trainer.saveCase({ customerName: "Север", title: "Два интервью", actor: leader });
  assert.ok(savedCase.ok);
  const caseId = savedCase.caseRecord.id;
  const approved = trainer.approveDossier({
    caseId,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
    actor: leader,
  });
  assert.ok(approved.ok);
  for (const person of people) {
    assert.ok(trainer.assignExecutor({ executorId: person.executorId, caseId, actor: leader }).ok);
  }
  return {
    trainer,
    admin,
    leader,
    first: people[0],
    second: people[1],
    keyId,
    caseId,
    dossierId: approved.dossier.id,
  };
}

test("две сессии разных людей идут одновременно, отказ «подождите» гасит только свой ход", async () => {
  const directory = tempDirectory();
  let releaseFirst = (): void => {};
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstEntered = (): void => {};
  const firstEnteredDone = new Promise<void>((resolve) => {
    firstEntered = resolve;
  });
  let secondFinished = (): void => {};
  const secondDone = new Promise<void>((resolve) => {
    secondFinished = resolve;
  });
  const model: ModelPort = {
    async *complete(call) {
      const prompt = call.messages[0]?.text ?? "";
      if (prompt.includes("Реплика первого")) {
        firstEntered();
        await firstGate;
        throw new ModelFailure("model", "busy");
      }
      if (prompt.includes("Реплика второго")) {
        yield "Ответ второму";
        secondFinished();
        return;
      }
      yield "Речь персонажа";
    },
  };
  const prepared = entranceProject(directory, model);
  const { trainer, keyId, caseId, dossierId } = prepared;
  const open = (person: typeof prepared.first) => {
    const openedSession = trainer.openSession({
      caseId,
      dossierId,
      side: "заказчик",
      character: "заказчик",
      role: "аналитик",
      executorId: prepared.second.executorId,
      keyId,
      actor: person,
    });
    assert.ok(openedSession.ok);
    assert.equal(openedSession.session.executorId, person.executorId);
    return openedSession.session;
  };
  const firstSession = open(prepared.first);
  assert.deepEqual(
    trainer.openSession({
      caseId,
      dossierId,
      side: "заказчик",
      character: "заказчик",
      role: "аналитик",
      executorId: prepared.second.executorId,
      keyId,
      actor: prepared.first,
    }),
    { ok: false, reason: "open" },
  );
  const secondSession = open(prepared.second);
  assert.notEqual(firstSession.id, secondSession.id);

  const firstTurn = take(trainer.reply(firstSession.id, "Реплика первого", undefined, prepared.first));
  await firstEnteredDone;
  const secondTurn = take(trainer.reply(secondSession.id, "Реплика второго", undefined, prepared.second));
  try {
    await Promise.race([
      secondDone,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("Второй ход не начался, пока первый держит модель.")), 1000);
      }),
    ]);
  } finally {
    releaseFirst();
  }
  const [firstEvents, secondEvents] = await Promise.all([firstTurn, secondTurn]);
  assert.equal(firstEvents[0]?.kind, "failure");
  assert.equal(firstEvents[0]?.kind === "failure" ? firstEvents[0].detail : undefined, "busy");
  assert.equal(
    secondEvents.some((event) => event.kind === "failure"),
    false,
  );
  assert.equal(
    secondEvents.some((event) => event.kind === "speech" && event.text === "Ответ второму"),
    true,
  );

  const firstTranscript = trainer.readTranscript(firstSession.id, prepared.first) ?? [];
  assert.deepEqual(
    firstTranscript.map((line) => [line.speaker, line.text]),
    [["исполнитель", "Реплика первого"]],
  );
  const secondTranscript = trainer.readTranscript(secondSession.id, prepared.second) ?? [];
  assert.deepEqual(
    secondTranscript.map((line) => [line.speaker, line.text]),
    [
      ["исполнитель", "Реплика второго"],
      ["персонаж", "Ответ второму"],
    ],
  );
  assert.equal(
    secondTranscript.some((line) => line.text.includes("Реплика первого")),
    false,
  );
  assert.equal(
    firstTranscript.some((line) => line.text.includes("Реплика второго")),
    false,
  );
  assert.equal(
    trainer.readTranscript(firstSession.id, prepared.second),
    undefined,
  );
});
