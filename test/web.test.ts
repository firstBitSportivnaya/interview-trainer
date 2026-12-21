import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import type { AddressInfo } from "node:net";
import { Agent, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";

import { ABSENT_FACT, DRAFT_LIMIT, openTrainer } from "../src/trainer.ts";
import { ModelFailure } from "../src/model.ts";
import { FILE_BODY_LIMIT, isLoopbackAddress, startWeb, TEXT_BODY_LIMIT } from "../src/web.ts";
import { MODEL_DETAIL_TEXT, renderLogin, renderBootstrap, renderPeople } from "../src/web-pages.ts";
import { selfSignedCertificate } from "./entrance-cert.ts";
import { withoutTime } from "./records.ts";

const directories: string[] = [];
const opened: Array<ReturnType<typeof openTrainer>> = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "trainer-web-"));
  directories.push(directory);
  return directory;
}

function docx(text: string): Buffer {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body><w:p><w:r><w:t>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</w:t></w:r></w:p></w:body>
</w:document>`;
  const name = "word/document.xml";
  const raw = Buffer.from(xml, "utf8");
  const compressed = deflateRawSync(raw);
  const nameBuf = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const localFull = Buffer.concat([local, nameBuf, compressed]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + nameBuf.length, 12);
  eocd.writeUInt32LE(localFull.length, 16);
  return Buffer.concat([localFull, central, nameBuf, eocd]);
}

function postFile(base: string, caseId: string, name: string, bytes: Buffer, layer: string): Promise<Response> {
  const form = new FormData();
  form.set("layer", layer);
  form.set("file", new Blob([new Uint8Array(bytes)]), name);
  return fetch(`${base}/cases/${caseId}/file`, {
    method: "POST",
    headers: { origin: base },
    body: form,
  });
}

function start(directory: string) {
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

const SHELL_LABELS = ["Обзор", "Проекты", "Сессия", "Разбор", "Профиль", "Ключи"] as const;

function contrastRatio(foreground: string, background: string): number {
  const channel = (hex: string, shift: number) => {
    const value = ((Number.parseInt(hex.slice(1), 16) >> shift) & 255) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (hex: string) => 0.2126 * channel(hex, 16) + 0.7152 * channel(hex, 8) + 0.0722 * channel(hex, 0);
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (lighter + 0.05) / (darker + 0.05);
}

function assertShell(html: string, current: (typeof SHELL_LABELS)[number]): void {
  const nav = html.match(/<nav aria-label="Разделы">([\s\S]*?)<\/nav>/)?.[1] ?? "";
  for (const label of SHELL_LABELS) {
    assert.match(nav, new RegExp(`<span aria-hidden="true">[^<]+</span>${label}</a>`));
  }
  assert.match(nav, new RegExp(`aria-current="page"><span aria-hidden="true">[^<]+</span>${current}</a>`));
  assert.match(
    html,
    new RegExp(`<nav class="crumb" aria-label="Крошка">Тренажёр / <strong>${current}</strong></nav>`),
  );
  assert.equal(html.includes("Локальная установка владельца"), false);
  assert.equal(html.includes('class="dot"'), false);
  assert.equal(html.includes("Inter,"), false);
  assert.match(html, /main a \{ color: var\(--accent\); font-weight: 600; text-decoration: underline/);
  assert.match(html, /button\.primary, a\.primary \{[^}]*text-decoration: none/);
  assert.equal(html.includes("#78716c"), false);
  assert.equal(html.includes("#a8a29e"), false);
  assert.match(html, /\.steps li \{[^}]*border-radius: 12px;[^}]*color: var\(--muted\)/);
  assert.equal(html.includes("ДЕМО-МАКЕТ"), false);
  assert.equal(html.includes("не сохранен"), false);
  assert.equal(html.includes("не сохранено"), false);
  assert.equal(html.includes("Пример интерфейса"), false);
  assert.equal(html.includes("data-view"), false);
  assert.equal(html.includes("#6555e8"), false);
  assert.equal(html.includes("собеседований"), true);
  assert.equal(html.includes("outline:0"), false);
  assert.equal(html.includes("outline: none"), false);
  assert.match(html, /@media \(max-width: 720px\) \{[\s\S]*nav \{ display: flex;/);
}

function statusWithHost(url: string, host: string, method: string, body?: string): Promise<number> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method,
        headers: {
          host,
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/x-www-form-urlencoded",
                "content-length": Buffer.byteLength(body),
              }),
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test("веб слушает только этот компьютер, без пароля, и сохраняет ключи через ядро", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    assert.equal(address.address, "127.0.0.1");

    const base = `http://127.0.0.1:${address.port}`;
    const home = await fetch(base);
    assert.equal(home.status, 200);

    const firstSecret = "sk-ant-api03-secret-WXYZ";
    const secondSecret = "sk-deepseek-secret-9876";
    const posted = await fetch(`${base}/keys`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude<script>",
        secret: firstSecret,
      }),
    });
    assert.equal(posted.status, 200);
    await fetch(`${base}/keys`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        protocol: "openai-compatible",
        baseAddress: "https://api.deepseek.com",
        modelName: "deepseek-chat",
        secret: secondSecret,
      }),
    });

    const page = await (await fetch(`${base}/keys`)).text();
    assert.equal(page.includes('value="anthropic"'), true);
    assert.equal(page.includes('value="openai-compatible"'), true);
    assert.equal(page.includes(firstSecret), false);
    assert.equal(page.includes(secondSecret), false);
    const overview = await (await fetch(base)).text();
    assert.equal(overview.includes(firstSecret), false);
    assert.equal(overview.includes(secondSecret), false);
    assert.equal(overview.includes("••••WXYZ"), false);
    assert.equal(page.includes("••••WXYZ"), true);
    assert.equal(page.includes("••••9876"), true);
    assert.equal(page.includes("claude&lt;script&gt;"), true);
    assert.equal(page.includes("claude<script>"), false);
    assert.equal(page.includes("Совместимый с OpenAI"), true);
  } finally {
    await close(server);
  }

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
        modelName: "claude<script>",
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

test("ошибка записи не останавливает веб", async () => {
  const server = await startWeb({
    saveKey() {
      throw new Error("disk full");
    },
    listKeys() {
      return [];
    },
    saveProxy() {
      return { ok: false, reason: "address" as const };
    },
    clearProxy() {
      return { ok: true as const };
    },
    proxyPreview() {
      return undefined;
    },
    saveCase() {
      return { ok: false, reason: "incomplete" };
    },
    addCase() {
      return { ok: false, reason: "incomplete" };
    },
    listCustomers() {
      return [];
    },
    listCases() {
      return [];
    },
    readCase() {
      return undefined;
    },
    saveProfile() {
      return { ok: true as const };
    },
    readProfile() {
      return { resume: "", portfolio: "", cases: "" };
    },
    addSourceFile() {
      return { ok: false, reason: "missing" };
    },
    noteUnreadFile() {
      return { ok: false, reason: "missing" };
    },
    listSourceFiles() {
      return [];
    },
    async draftDossier() {
      return { ok: false, reason: "missing" };
    },
    approveDossier() {
      return { ok: false, reason: "missing" };
    },
    readApprovedDossier() {
      return undefined;
    },
    readDossier() {
      return undefined;
    },
    openSession() {
      return { ok: false, reason: "missing" };
    },
    readSession() {
      return undefined;
    },
    readTranscript() {
      return undefined;
    },
    readReview() {
      return undefined;
    },
    async finishSession() {
      return { ok: false, reason: "missing" };
    },
    listSessions() {
      return [];
    },
    async *openingQuestion() {},
    async *reply() {},
    listOpenSessions() {
      return [];
    },
    setPortfolioSent() {
      return { ok: false, reason: "missing" };
    },
    readPreparationEntries() {
      return [];
    },
    readPreparationEntry() {
      return undefined;
    },
    dismissPreparation() {
      return { ok: false, reason: "missing" };
    },
    acceptProposal() {
      return { ok: false, reason: "missing" };
    },
    assignExecutor() {
      return { ok: false, reason: "missing" };
    },
    revokeAssignment() {
      return { ok: false, reason: "missing" };
    },
    listUnreadFiles() {
      return [];
    },
    listAssignments() {
      return [];
    },
    deleteCustomer() {
      return { ok: false, reason: "missing" };
    },
    deleteCase() {
      return { ok: false, reason: "missing" };
    },
    deleteKey() {
      return { ok: false, reason: "missing" };
    },
    deleteSourceFile() {
      return { ok: false, reason: "missing" };
    },
    listDossiers() {
      return [];
    },
    deleteDossier() {
      return { ok: false, reason: "missing" };
    },
    openRoleSession() {
      return { ok: false, reason: "missing" };
    },
    saveRoleText() {
      return { ok: false, reason: "role" };
    },
    readRoleText() {
      return "";
    },
    hasActingAdministrator() {
      return false;
    },
    inEntranceMode() {
      return false;
    },
    createFirstAdministrator() {
      return { ok: false, reason: "forbidden" as const };
    },
    createAccount() {
      return { ok: false, reason: "forbidden" as const };
    },
    changePassword() {
      return { ok: false, reason: "forbidden" as const };
    },
    disableAccount() {
      return { ok: false, reason: "forbidden" as const };
    },
    enableAccount() { return { ok: false, reason: "forbidden" as const }; },
    changeRole() { return { ok: false, reason: "forbidden" as const }; },
    listAccounts() {
      return [];
    },
    openEntrance() {
      return { ok: false, reason: "refused" as const };
    },
    resumeEntrance() {
      return undefined;
    },
    endEntrance() {
      return false;
    },
  });

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const failed = await fetch(`${base}/keys`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }),
    });
    assert.equal(failed.status, 500);
    assert.equal((await fetch(base)).status, 200);
  } finally {
    await close(server);
  }
});

test("чужая страница не сохраняет ключ, своя сохраняет", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const body = new URLSearchParams({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    });
    const foreign = await fetch(`${base}/keys`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.example",
      },
      body,
    });
    assert.equal(foreign.status, 403);
    assert.equal(trainer.listKeys().length, 0);

    const own = await fetch(`${base}/keys`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base,
      },
      body,
    });
    assert.equal(own.status, 200);
    assert.equal(trainer.listKeys().length, 1);
  } finally {
    await close(server);
  }
});

test("чужой Host не открывает страницу и не сохраняет ключ", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const body = new URLSearchParams({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).toString();

    assert.equal(await statusWithHost(base, `evil.example:${address.port}`, "GET"), 403);
    assert.equal(await statusWithHost(`${base}/keys`, `evil.example:${address.port}`, "GET"), 403);
    assert.equal(await statusWithHost(`${base}/keys`, `evil.example:${address.port}`, "POST", body), 403);
    assert.equal(
      await statusWithHost(
        `${base}/proxy`,
        `evil.example:${address.port}`,
        "POST",
        new URLSearchParams({ proxyUrl: "http://127.0.0.1:9", act: "save" }).toString(),
      ),
      403,
    );
    assert.equal(await statusWithHost(base, `127.0.0.1:1`, "GET"), 403);
    assert.equal(trainer.listKeys().length, 0);

    assert.equal(await statusWithHost(base, `127.0.0.1:${address.port}`, "GET"), 200);
    assert.equal(await statusWithHost(`${base}/keys`, `localhost:${address.port}`, "POST", body), 303);
    assert.equal(trainer.listKeys().length, 1);
  } finally {
    await close(server);
  }
});

test("веб заводит заказчика, проект и утверждённое досье тем же ядром", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete() {
      yield JSON.stringify({
        material: "ЧЕРНОВИК-МАТЕРИАЛ",
        serviceLayer: "ЧЕРНОВИК-СЛУЖЕБНЫЙ",
        crib: "ЧЕРНОВИК-ШПАРГАЛКА",
      });
    },
  });
  opened.push(trainer);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const secret = "sk-ant-api03-secret-WXYZ";

    await fetch(`${base}/keys`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret,
      }),
    });
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);

    await fetch(`${base}/profile`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ resume: "Резюме", portfolio: "Портфолио", cases: "Кейс склада" }),
    });
    const created = await fetch(`${base}/customers`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Внедрение склада", characters: "" }),
    });
    assert.equal(created.status, 200);
    const first = trainer.listCases()[0];
    assert.ok(first);
    assert.equal(new URL(created.url).pathname, `/cases/${first.id}`);

    const foreign = await fetch(`${base}/customers`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ customerName: "Чужой", title: "Чужой проект" }),
    });
    assert.equal(foreign.status, 403);

    await fetch(`${base}/cases`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        customerId: first.customerId,
        title: "Касса",
        characters: "Анна\nБорис",
      }),
    });

    assert.deepEqual(trainer.listCustomers(), [{ id: first.customerId, name: "Север" }]);
    assert.deepEqual(
      trainer.listCases().map((item) => ({
        title: item.title,
        customerId: item.customerId,
        characters: item.characters,
        portfolioSent: item.portfolioSent,
      })),
      [
        { title: "Внедрение склада", customerId: first.customerId, characters: [], portfolioSent: false },
        { title: "Касса", customerId: first.customerId, characters: ["Анна", "Борис"], portfolioSent: false },
      ],
    );
    assert.deepEqual(trainer.readProfile(), { resume: "Резюме", portfolio: "Портфолио", cases: "Кейс склада" });

    const firstPage = await (await fetch(`${base}/cases/${first.id}`)).text();
    assert.equal(firstPage.includes("Голоса заказчика: заказчик"), true);
    assert.equal(firstPage.includes("Отметка «портфолио уже отправлено» снята."), true);
    assert.equal(firstPage.includes("Сессия не открывается."), true);
    assert.equal(firstPage.includes(secret), false);

    const drafted = await fetch(`${base}/cases/${first.id}/draft`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        material: "СЫРЬЁ-МАТЕРИАЛ",
        serviceLayer: "СЫРЬЁ-СЛУЖЕБНЫЙ",
        crib: "СЫРЬЁ-ШПАРГАЛКА",
        keyId,
      }),
    });
    const draftPage = await drafted.text();
    assert.equal(drafted.status, 200);
    assert.equal(draftPage.includes("ЧЕРНОВИК-МАТЕРИАЛ"), true);
    assert.equal(draftPage.includes("СЫРЬЁ-МАТЕРИАЛ"), false);
    assert.equal(draftPage.includes(secret), false);
    assert.equal(trainer.readApprovedDossier(first.id), undefined);

    const approved = await fetch(`${base}/cases/${first.id}/approve`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        material: "УТВЕРЖДЕНО<script>",
        serviceLayer: "УТВЕРЖДЕНО-СЛУЖЕБНЫЙ",
        crib: "УТВЕРЖДЕНО-ШПАРГАЛКА",
      }),
    });
    const approvedPage = await approved.text();
    assert.equal(approved.status, 200);
    assert.equal(approvedPage.includes("УТВЕРЖДЕНО&lt;script&gt;"), true);
    assert.equal(approvedPage.includes("УТВЕРЖДЕНО<script>"), false);
    assert.equal(approvedPage.includes("Открыть сессию"), true);
    assert.equal(approvedPage.includes("Сессия ещё не открывается."), false);
    assert.equal(approvedPage.includes("СЫРЬЁ-МАТЕРИАЛ"), false);
    assert.equal(approvedPage.includes("ЧЕРНОВИК-МАТЕРИАЛ"), false);
    assert.deepEqual(withoutTime(trainer.readApprovedDossier(first.id)), {
      id: trainer.readApprovedDossier(first.id)?.id,
      caseId: first.id,
      material: "УТВЕРЖДЕНО<script>",
      serviceLayer: "УТВЕРЖДЕНО-СЛУЖЕБНЫЙ",
      crib: "УТВЕРЖДЕНО-ШПАРГАЛКА",
    });
  } finally {
    await close(server);
  }
});

test("утверждение принимает показанный черновик с кириллицей", async () => {
  const widest = new URLSearchParams({
    material: "€".repeat(DRAFT_LIMIT),
    serviceLayer: "",
    crib: "",
  }).toString();
  assert.ok(Buffer.byteLength(widest) <= TEXT_BODY_LIMIT);

  const draft = {
    material: `Пример: \`\`\`sql SELECT 1; \`\`\` ${"Я".repeat(4000)}`,
    serviceLayer: "Служебный слой €",
    crib: "Спросить про срок",
  };
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete() {
      yield JSON.stringify(draft);
    },
  });
  opened.push(trainer);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    await fetch(`${base}/keys`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }),
    });
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);
    await fetch(`${base}/customers`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Касса" }),
    });
    const caseId = trainer.listCases()[0]?.id;
    assert.ok(caseId);

    const drafted = await fetch(`${base}/cases/${caseId}/draft`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        material: "сырьё",
        serviceLayer: "сырьё",
        crib: "сырьё",
        keyId,
      }),
    });
    const draftPage = await drafted.text();
    assert.equal(drafted.status, 200);
    assert.equal(draftPage.includes("Я".repeat(4000)), true);
    assert.equal(draftPage.includes("```sql SELECT 1;"), true);
    assert.equal(draftPage.includes("сырьё"), false);
    assert.equal(trainer.readApprovedDossier(caseId), undefined);

    const body = new URLSearchParams(draft).toString();
    assert.ok(Buffer.byteLength(body) <= TEXT_BODY_LIMIT);
    const approved = await fetch(`${base}/cases/${caseId}/approve`, {
      method: "POST",
      headers,
      body,
    });
    assert.equal(approved.status, 200);
    assert.deepEqual(withoutTime(trainer.readApprovedDossier(caseId)), {
      id: trainer.readApprovedDossier(caseId)?.id,
      caseId,
      ...draft,
    });
  } finally {
    await close(server);
  }
});

test("веб открывает сессию заказчика, и стенограмма читается на странице", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      const task = text.split("\n\n").at(-1) ?? "";
      if (task.startsWith("Задай один вопрос")) {
        yield "Как ";
        await new Promise((resolve) => setTimeout(resolve, 40));
        yield "принимаете паллеты?";
        return;
      }
      const marker = "Материал проекта:\n";
      const start = text.indexOf(marker);
      const end = text.indexOf("\n\nСтенограмма:");
      const material = start < 0 || end < 0 ? "" : text.slice(start + marker.length, end);
      if (material.includes("паллеты") && task.includes("паллет")) {
        yield "Склад принимает паллеты.";
        return;
      }
      yield ABSENT_FACT;
    },
  });
  opened.push(trainer);
  const server = await startWeb(trainer);

  try {
    const secret = "sk-ant-api03-secret-WXYZ";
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
    const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
    assert.ok(saved.ok);
    const approved = trainer.approveDossier({
      caseId: saved.caseRecord.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "Маржа подрядчика 12%.",
      crib: "Спросить про сроки.",
    });
    assert.ok(approved.ok);

    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const casePage = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(casePage.includes("Открыть сессию"), true);
    assert.equal(casePage.includes("Анна"), true);
    assert.equal(casePage.includes(">аналитик<"), true);

    const foreign = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ side: "заказчик", character: "Анна", role: "аналитик", keyId }),
    });
    assert.equal(foreign.status, 403);
    assert.equal(trainer.listOpenSessions().length, 0);

    const wrongCharacter = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ side: "заказчик", character: "Чужой", role: "аналитик", keyId }),
    });
    const wrongPage = await wrongCharacter.text();
    assert.equal(wrongPage.includes("Выберите персонажа заказчика."), true);
    assert.equal(trainer.listOpenSessions().length, 0);

    const created = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ side: "заказчик", character: "Анна", role: "аналитик", keyId }),
    });
    assert.equal(created.status, 200);
    const open = trainer.listOpenSessions()[0];
    assert.ok(open);
    assert.equal(open.executorId, "владелец");
    assert.equal(open.keyId, keyId);
    assert.equal(open.side, "заказчик");
    assert.equal(new URL(created.url).pathname, `/sessions/${open.id}`);
    const empty = await created.text();
    assert.equal(empty.includes("Стенограмма пока пуста."), true);
    assert.equal(empty.includes("Сессия помнит ключ: Anthropic — claude-sonnet"), true);
    assert.equal(empty.includes(secret), false);
    assert.equal(empty.includes("Маржа подрядчика 12%."), false);

    const stream = await fetch(`${base}/sessions/${open.id}/opening`, { method: "POST" });
    assert.equal(stream.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const reader = stream.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    let buffered = "";
    let sawGap = false;
    let finished = false;
    while (!finished) {
      const read = await reader.read();
      if (read.value) {
        buffered += decoder.decode(read.value, { stream: true });
      }
      if (buffered.includes("data: Как") && !buffered.includes("принимаете паллеты?")) {
        sawGap = true;
      }
      finished = read.done || buffered.includes("event: done");
    }
    assert.equal(sawGap, true);
    assert.equal(buffered.includes("принимаете паллеты?"), true);

    const filled = await (await fetch(`${base}/sessions/${open.id}`)).text();
    assert.equal(filled.includes("Как принимаете паллеты?"), true);
    assert.equal(filled.includes(secret), false);
    assert.equal((await fetch(`${base}/sessions/${open.id}`)).status, 200);

    const again = await fetch(`${base}/sessions/${open.id}/opening`, { method: "POST" });
    const second = await again.text();
    assert.equal(second.includes("принимаете паллеты?"), false);
    assert.equal(second.includes("event: done"), true);
    assert.equal(trainer.readTranscript(open.id)?.filter((line) => line.kind === "вопрос").length, 1);

    const answer = await fetch(`${base}/sessions/${open.id}/ask`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ line: "Какие паллеты принимает склад?" }),
    });
    const answerPage = await answer.text();
    assert.equal(answerPage.includes("Склад принимает паллеты."), true);
    assert.equal(answerPage.includes(secret), false);

    const absent = await fetch(`${base}/sessions/${open.id}/ask`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ line: "Какая маржа?" }),
    });
    const absentPage = await absent.text();
    assert.equal(absentPage.includes(ABSENT_FACT), true);
    assert.equal(absentPage.includes("12%"), false);
    assert.equal(trainer.readSession(open.id)?.keyId, keyId);
  } finally {
    await close(server);
  }
});

test("закрытие потока первого вопроса останавливает модель", async () => {
  let signal: AbortSignal | undefined;
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(_call, incoming) {
      signal = incoming;
      yield "Как ";
      await new Promise<void>((resolve) => {
        if (incoming.aborted) {
          resolve();
          return;
        }
        incoming.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });
  opened.push(trainer);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path: `/sessions/${openedSession.session.id}/opening`,
          method: "POST",
        },
        (res) => {
          res.on("data", () => req.destroy());
          res.on("error", () => resolve());
          res.on("close", () => resolve());
        },
      );
      req.on("error", () => resolve());
      req.end();
    });
    const stopped = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(signal?.aborted === true), 1000);
      const mark = (): void => {
        if (signal?.aborted) {
          clearTimeout(timer);
          resolve(true);
        }
      };
      if (signal) {
        signal.addEventListener("abort", mark, { once: true });
      }
      mark();
    });
    assert.equal(stopped, true);
    assert.equal(
      trainer.readTranscript(openedSession.session.id)?.some((line) => line.kind === "вопрос"),
      false,
    );
  } finally {
    await close(server);
  }
});

test("веб записывает файл в названный слой и не меняет утверждённое досье", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete() {
      yield JSON.stringify({ material: "черновик", serviceLayer: "", crib: "" });
    },
  });
  opened.push(trainer);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    await fetch(`${base}/keys`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }),
    });
    await fetch(`${base}/customers`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Внедрение склада", characters: "" }),
    });
    const item = trainer.listCases()[0];
    assert.ok(item);

    const bare = await (await fetch(`${base}/cases/${item.id}`)).text();
    assert.equal(bare.includes('<option value="">Выберите слой</option>'), true);
    assert.equal(bare.includes('value="material" selected'), false);
    assert.equal(bare.includes('value="serviceLayer" selected'), false);
    assert.equal(bare.includes('value="crib" selected'), false);

    await fetch(`${base}/cases/${item.id}/approve`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        material: "УТВЕРЖДЁННЫЙ-МАТЕРИАЛ",
        serviceLayer: "УТВЕРЖДЁННЫЙ-СЛУЖЕБНЫЙ",
        crib: "УТВЕРЖДЁННАЯ-ШПАРГАЛКА",
      }),
    });
    const approved = trainer.readApprovedDossier(item.id);
    assert.ok(approved);

    const hidden = "НЕ-УГАДЫВАТЬ";
    const refused = await postFile(base, item.id, "служебный.docx", docx(hidden), "");
    const refusedPage = await refused.text();
    assert.equal(refused.status, 200);
    assert.equal(refusedPage.includes("Выберите слой. Тренажёр слой не назначает сам."), true);
    assert.equal(refusedPage.includes("Файлов проекта пока нет."), true);
    assert.equal(refusedPage.includes(hidden), false);
    assert.equal(JSON.stringify(trainer.readSourceFiles(item.id)).includes(hidden), false);
    assert.deepEqual(trainer.readApprovedDossier(item.id), approved);

    const junk = "это не документ";
    const unread = await postFile(base, item.id, "скан.docx", Buffer.from(junk, "utf8"), "material");
    const unreadPage = await unread.text();
    assert.equal(unread.status, 200);
    assert.equal(unreadPage.includes("скан.docx — не прочитан"), true);
    assert.equal(unreadPage.includes(junk), false);
    assert.equal(JSON.stringify(trainer.readSourceFiles(item.id)).includes(junk), false);
    assert.deepEqual(trainer.readApprovedDossier(item.id), approved);

    const raw = "СЫРОЙ-ТЕКСТ-ФАЙЛА";
    const saved = await postFile(base, item.id, "протокол.docx", docx(raw), "serviceLayer");
    const page = await saved.text();
    assert.equal(saved.status, 200);
    assert.equal(page.includes("протокол.docx — Служебный слой"), true);
    const approvedHtml = page.split("<h2>Утверждённое досье</h2>")[1] ?? "";
    assert.equal(approvedHtml.includes(raw), false);
    assert.equal(approvedHtml.includes("УТВЕРЖДЁННЫЙ-МАТЕРИАЛ"), true);
    assert.deepEqual(trainer.readApprovedDossier(item.id), approved);
    const filed = trainer.readSourceFiles(item.id).find((file) => file.name === "протокол.docx");
    assert.equal(filed?.layer, "serviceLayer");
    assert.equal(filed?.extractedText.includes(raw), true);
    assert.equal(JSON.stringify(trainer.readSourceFiles(item.id)).includes(hidden), false);
  } finally {
    await close(server);
  }
});

test("сборка черновика показывает слой и причину отказа", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete() {
      yield "не json";
    },
  });
  opened.push(trainer);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    await fetch(`${base}/keys`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }),
    });
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);
    await fetch(`${base}/customers`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Внедрение склада" }),
    });
    const item = trainer.listCases()[0];
    assert.ok(item);
    assert.ok(
      trainer.addSourceFile({
        caseId: item.id,
        name: "служебный.txt",
        layer: "serviceLayer",
        extractedText: "СЛУЖЕБНЫЙ-ФАЙЛ",
      }).ok,
    );
    assert.ok(
      trainer.addSourceFile({
        caseId: item.id,
        name: "эмодзи.txt",
        layer: "material",
        extractedText: "A\u{1F600}",
      }).ok,
    );
    const page = await (await fetch(`${base}/cases/${item.id}`)).text();
    assert.equal(page.includes("<h3>Служебный слой</h3>"), true);
    assert.equal(page.includes("служебный.txt — Служебный слой, 14 знаков"), true);
    assert.equal(page.includes("эмодзи.txt — Материал проекта, 3 знаков"), true);
    assert.equal(page.includes("В этом слое файлов нет."), true);
    assert.equal(page.includes('id="draft-steps"'), true);
    assert.equal(page.includes("служебный.txt"), true);
    assert.equal(page.includes("Файлы 14 знаков."), true);
    assert.equal(page.includes("Файлы 3 знаков."), true);

    const stream = await fetch(`${base}/cases/${item.id}/draft`, {
      method: "POST",
      headers: { ...headers, accept: "text/event-stream" },
      body: new URLSearchParams({ material: "", serviceLayer: "", crib: "", keyId }),
    });
    const body = await stream.text();
    assert.equal(stream.status, 200);
    assert.equal(body.includes("Служебный слой: служебный.txt"), true);
    assert.equal(body.includes("Жду ответ модели."), true);
    assert.equal(body.includes("Ответ модели:"), true);
    assert.equal(body.includes("не является JSON с тремя строками"), true);
    assert.equal(body.includes("не json"), false);
    assert.equal(trainer.readApprovedDossier(item.id), undefined);
  } finally {
    await close(server);
  }
});

test("обрыв соединения называет базовый адрес и не показывает текст поставщика", async () => {
  const trainer = openTrainer(tempDirectory(), {
    async *complete() {
      throw new ModelFailure("model", "unreachable");
    },
  });
  opened.push(trainer);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    await fetch(`${base}/keys`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }),
    });
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);
    await fetch(`${base}/customers`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Внедрение склада" }),
    });
    const item = trainer.listCases()[0];
    assert.ok(item);
    const stream = await fetch(`${base}/cases/${item.id}/draft`, {
      method: "POST",
      headers: { ...headers, accept: "text/event-stream" },
      body: new URLSearchParams({ material: "Паллеты на складе.", serviceLayer: "", crib: "", keyId }),
    });
    const body = await stream.text();
    assert.equal(body.includes("https://api.anthropic.com"), true);
    assert.equal(body.includes("не соединилась"), true);
    assert.equal(body.includes("sk-ant"), false);
    assert.equal(body.includes("Паллеты на складе."), false);
  } finally {
    await close(server);
  }
});

test("страница проекта ставит и снимает отметку «портфолио уже отправлено»", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const server = await startWeb(trainer);

  try {
    const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
    assert.ok(saved.ok);
    const approved = trainer.approveDossier({
      caseId: saved.caseRecord.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "Маржа подрядчика 12%.",
      crib: "Спросить про сроки.",
    });
    assert.ok(approved.ok);

    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const before = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(before.includes("Отметка «портфолио уже отправлено» снята."), true);
    assert.equal(before.includes("Поставить отметку «портфолио уже отправлено»"), true);
    assert.equal(before.includes("Снять отметку «портфолио уже отправлено»"), false);
    assert.ok(before.indexOf("<h2>Дополнительно</h2>") > before.indexOf('class="columns"'));

    const foreign = await fetch(`${base}/cases/${saved.caseRecord.id}/portfolio`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ sent: "1" }),
    });
    assert.equal(foreign.status, 403);
    assert.equal(trainer.readCase(saved.caseRecord.id)?.portfolioSent, false);

    const unknown = await fetch(`${base}/cases/нет-такого-проекта/portfolio`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ sent: "1" }),
    });
    assert.equal(unknown.status, 404);

    const noise = await fetch(`${base}/cases/${saved.caseRecord.id}/portfolio`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ sent: "позже" }),
    });
    const noisePage = await noise.text();
    assert.equal(noise.status, 200);
    assert.equal(noisePage.includes("Отметка «портфолио уже отправлено» снята."), true);
    assert.equal(trainer.readCase(saved.caseRecord.id)?.portfolioSent, false);
    assert.deepEqual(trainer.readApprovedDossier(saved.caseRecord.id), approved.dossier);

    const marked = await fetch(`${base}/cases/${saved.caseRecord.id}/portfolio`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ sent: "1" }),
    });
    const markedPage = await marked.text();
    assert.equal(marked.status, 200);
    assert.equal(markedPage.includes("Отметка «портфолио уже отправлено» стоит."), true);
    assert.equal(markedPage.includes("Снять отметку «портфолио уже отправлено»"), true);
    assert.equal(markedPage.includes("Поставить отметку «портфолио уже отправлено»"), false);
    assert.equal(trainer.readCase(saved.caseRecord.id)?.portfolioSent, true);
    assert.deepEqual(trainer.readApprovedDossier(saved.caseRecord.id), approved.dossier);

    const cleared = await fetch(`${base}/cases/${saved.caseRecord.id}/portfolio`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ sent: "0" }),
    });
    const clearedPage = await cleared.text();
    assert.equal(cleared.status, 200);
    assert.equal(clearedPage.includes("Отметка «портфолио уже отправлено» снята."), true);
    assert.equal(clearedPage.includes("Поставить отметку «портфолио уже отправлено»"), true);
    assert.equal(clearedPage.includes("Снять отметку «портфолио уже отправлено»"), false);
    assert.equal(trainer.readCase(saved.caseRecord.id)?.portfolioSent, false);
  } finally {
    await close(server);
  }
});

function overviewMark(html: string, text: string): "done" | "current" | "upcoming" {
  const escaped = text.replaceAll(".", "\\.");
  const match = html.match(new RegExp(`<li([^>]*)><span class="step-num">\\d+</span> ${escaped}</li>`));
  assert.ok(match, text);
  const attrs = match[1] ?? "";
  if (attrs.includes('class="current"')) {
    assert.equal(attrs.includes('aria-current="step"'), true);
    return "current";
  }
  assert.equal(attrs.includes("aria-current"), false);
  return attrs.includes('class="done"') ? "done" : "upcoming";
}

test("обзор помечает сделанный шаг и не перепрыгивает пробел", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const phrases = ["Создайте проект.", "Сохраните ключ.", "Утвердите досье.", "Откройте сессию."] as const;
    const expectMarks = async (marks: Array<"done" | "current" | "upcoming">) => {
      const html = await (await fetch(base)).text();
      phrases.forEach((phrase, index) => {
        assert.equal(overviewMark(html, phrase), marks[index], phrase);
      });
    };

    await expectMarks(["current", "upcoming", "upcoming", "upcoming"]);

    const saved = trainer.saveCase({ customerName: "Север", title: "Склад", characters: ["Анна"] });
    assert.ok(saved.ok);
    await expectMarks(["done", "current", "upcoming", "upcoming"]);

    assert.equal(
      trainer.saveKey({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }).ok,
      true,
    );
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);
    await expectMarks(["done", "done", "current", "upcoming"]);

    assert.equal(trainer.deleteKey({ keyId }).ok, true);
    await expectMarks(["done", "current", "upcoming", "upcoming"]);

    assert.equal(
      trainer.saveKey({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }).ok,
      true,
    );
    const restored = trainer.listKeys()[0]?.id;
    assert.ok(restored);
    const approved = trainer.approveDossier({
      caseId: saved.caseRecord.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "Маржа подрядчика 12%.",
      crib: "Спросить про сроки.",
    });
    assert.ok(approved.ok);
    const second = trainer.saveCase({ customerName: "Юг", title: "Касса", characters: ["Борис"] });
    assert.ok(second.ok);
    await expectMarks(["done", "done", "done", "current"]);

    assert.equal(
      trainer.openRoleSession({ role: "аналитик", executorId: "владелец", keyId: restored }).ok,
      true,
    );
    await expectMarks(["done", "done", "done", "done"]);
  } finally {
    await close(server);
  }
});

test("каталог данных владельца не входит в git", () => {
  const ignore = readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(ignore, /(^|\n)data\/\r?\n/);
});

const REVIEW =
  "Прозвучало служебное: маржа подрядчика. Речь разошлась с досье: склад закрыт. Речь разошлась с текстом файла проекта: вес паллеты. Не прозвучал вопрос шпаргалки проекта: Спросить про сроки.";

test("веб заканчивает сессию, открывает разбор и оставляет стенограмму", async () => {
  const calls: { secret: string; text: string }[] = [];
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      calls.push({ secret: call.secret, text });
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
        text.includes("Найденные фрагменты файлов сессии:\nнет\n") &&
        !text.includes("ФАЙЛ-ВЕС-ПАЛЛЕТЫ") &&
        !text.includes("ФАЙЛ-ШПАРГАЛКИ") &&
        !text.includes("ПОЗДНИЙ-ФАЙЛ") &&
        !text.includes("ПОЗДНЯЯ-ШПАРГАЛКА");
      yield ready ? REVIEW : "разбор неполный";
    },
  });
  opened.push(trainer);
  const secret = "sk-ant-api03-secret-WXYZ";
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }),
    { ok: true },
  );
  assert.deepEqual(
    trainer.saveKey({
      protocol: "openai-compatible",
      baseAddress: "https://api.openai.com/v1",
      modelName: "other-model",
      secret: "sk-other-secret-ABCD",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  assert.ok(
    trainer.addSourceFile({
      caseId: saved.caseRecord.id,
      name: "протокол.xlsx",
      layer: "material",
      extractedText: "ФАЙЛ-ВЕС-ПАЛЛЕТЫ",
    }).ok,
  );
  assert.ok(
    trainer.addSourceFile({
      caseId: saved.caseRecord.id,
      name: "вопросы.txt",
      layer: "crib",
      extractedText: "ФАЙЛ-ШПАРГАЛКИ",
    }).ok,
  );
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  assert.ok(
    trainer.writePreparation({
      caseId: saved.caseRecord.id,
      role: "аналитик",
      executorId: "владелец",
      note: "НЕ-ПИСАТЬ-В-РАЗБОР",
    }).ok,
  );
  const notes = trainer.readPreparation(saved.caseRecord.id, "аналитик", "владелец");
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);
  for await (const _event of trainer.reply(openedSession.session.id, "У нас маржа двенадцать.")) {
    // реплика нужна стенограмме до разбора
  }
  for await (const _event of trainer.reply(openedSession.session.id, "Склад закрыт.")) {
    // вторая реплика расходится с досье
  }
  assert.ok(
    trainer.addSourceFile({
      caseId: saved.caseRecord.id,
      name: "позже.txt",
      layer: "material",
      extractedText: "ПОЗДНИЙ-ФАЙЛ",
    }).ok,
  );
  assert.ok(
    trainer.addSourceFile({
      caseId: saved.caseRecord.id,
      name: "позже-шпаргалка.txt",
      layer: "crib",
      extractedText: "ПОЗДНЯЯ-ШПАРГАЛКА",
    }).ok,
  );
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const before = await (await fetch(`${base}/sessions/${openedSession.session.id}`)).text();
    assert.equal(before.includes("Закончить сессию"), true);
    assert.equal(before.includes("У нас маржа двенадцать."), true);
    assert.equal(before.includes("<h2>Разбор</h2>"), false);
    assert.equal(before.includes(secret), false);

    const foreign = await fetch(`${base}/sessions/${openedSession.session.id}/finish`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: "",
    });
    assert.equal(foreign.status, 403);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");

    const missing = await fetch(`${base}/sessions/${encodeURIComponent("нет-такой-сессии")}/finish`, {
      method: "POST",
      headers,
      body: "",
    });
    assert.equal(missing.status, 404);

    const finished = await fetch(`${base}/sessions/${openedSession.session.id}/finish`, {
      method: "POST",
      headers,
      body: "",
    });
    assert.equal(finished.status, 200);
    assert.equal(new URL(finished.url).pathname, `/sessions/${openedSession.session.id}`);
    const page = await finished.text();
    assert.equal(page.includes(REVIEW), true);
    assert.equal(page.includes('id="review"'), true);
    assert.equal(page.includes("У нас маржа двенадцать."), true);
    assert.equal(page.includes("Склад закрыт."), true);
    assert.equal(page.includes('id="ask"'), false);
    assert.equal(page.includes('name="score"'), false);
    assert.equal(page.includes("Закончить сессию"), false);
    assert.equal(page.includes(secret), false);
    assert.equal(page.includes("12%"), false);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "finished");
    assert.deepEqual(trainer.readPreparation(saved.caseRecord.id, "аналитик", "владелец"), notes);

    const reviewCall = calls.find((call) => call.text.includes("Разбери законченную сессию"));
    assert.ok(reviewCall);
    assert.equal(reviewCall.secret, secret);
    assert.notEqual(reviewCall.secret, "sk-other-secret-ABCD");

    const again = await (await fetch(`${base}/sessions/${openedSession.session.id}`)).text();
    assert.equal(again.includes(REVIEW), true);
    assert.equal(again.includes("У нас маржа двенадцать."), true);
    const casePage = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(casePage.includes(`Разбор: Анна, аналитик`), true);

    const asked = await fetch(`${base}/sessions/${openedSession.session.id}/ask`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ line: "Ещё вопрос" }),
    });
    const afterAsk = await asked.text();
    assert.equal(afterAsk.includes("Ещё вопрос"), false);
    assert.equal(
      trainer.readTranscript(openedSession.session.id)?.some((line) => line.text === "Ещё вопрос"),
      false,
    );
  } finally {
    await close(server);
  }
});

test("сбой разбора на вебе оставляет стенограмму и не пишет ход подготовки", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (text.includes("Разбери законченную сессию")) {
        throw new ModelFailure("model");
      }
      yield "Склад принимает паллеты.";
    },
  });
  opened.push(trainer);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  assert.ok(
    trainer.writePreparation({
      caseId: saved.caseRecord.id,
      role: "аналитик",
      executorId: "владелец",
      note: "НЕ-ПИСАТЬ-В-РАЗБОР",
    }).ok,
  );
  const notes = trainer.readPreparation(saved.caseRecord.id, "аналитик", "владелец");
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);
  for await (const _event of trainer.reply(openedSession.session.id, "У нас маржа двенадцать.")) {
    // реплика остаётся, даже если разбор сорвался
  }
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const failed = await fetch(`${base}/sessions/${openedSession.session.id}/finish`, {
      method: "POST",
      headers,
      body: "",
    });
    const page = await failed.text();
    assert.equal(failed.status, 200);
    assert.equal(page.includes("Модель вернула ошибку."), false);
    assert.equal(page.includes("Сессия осталась открытой, разбор не записан."), true);
    assert.equal(page.includes("Текст ответа на страницу не выводится."), true);
    assert.equal(page.includes("sk-ant-api03-secret-WXYZ"), false);
    assert.equal(page.includes("У нас маржа двенадцать."), true);
    assert.equal(page.includes("<h2>Разбор</h2>"), false);
    assert.equal(page.includes("Закончить сессию"), true);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
    assert.equal(trainer.readReview(openedSession.session.id), undefined);
    assert.deepEqual(trainer.readPreparation(saved.caseRecord.id, "аналитик", "владелец"), notes);
  } finally {
    await close(server);
  }
});

test("обрыв при завершении сессии называет базовый адрес и не показывает секрет", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (text.includes("Разбери законченную сессию")) {
        throw new ModelFailure("model", "unreachable");
      }
      yield "Склад принимает паллеты.";
    },
  });
  opened.push(trainer);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(approved.ok);
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);
  const server = await startWeb(trainer);
  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const page = await (
      await fetch(`${base}/sessions/${openedSession.session.id}/finish`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
        body: "",
      })
    ).text();
    assert.equal(page.includes("https://api.anthropic.com"), true);
    assert.equal(page.includes("не соединилась"), true);
    assert.equal(page.includes("Сессия осталась открытой, разбор не записан."), true);
    assert.equal(page.includes("sk-ant-api03-secret-WXYZ"), false);
    assert.equal(page.includes("Закончить сессию"), true);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
  } finally {
    await close(server);
  }
});

test("страница не закрывает сессию без разбора", async () => {
  let reviews = 0;
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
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
  opened.push(trainer);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  assert.ok(
    trainer.writePreparation({
      caseId: saved.caseRecord.id,
      role: "аналитик",
      executorId: "владелец",
      note: "НЕ-ПИСАТЬ-В-РАЗБОР",
    }).ok,
  );
  const notes = trainer.readPreparation(saved.caseRecord.id, "аналитик", "владелец");
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(openedSession.ok);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const sessionFields = new URLSearchParams({
      side: "заказчик",
      character: "Анна",
      role: "аналитик",
      keyId,
    });

    const before = await (await fetch(`${base}/sessions/${openedSession.session.id}`)).text();
    assert.equal(before.includes("Закончить сессию"), true);
    assert.equal(before.includes("Закрыть без разбора"), false);
    assert.equal(before.includes("/close"), false);

    const closed = await fetch(`${base}/sessions/${openedSession.session.id}/close`, {
      method: "POST",
      headers,
      body: "",
    });
    assert.equal(closed.status, 404);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
    assert.equal(trainer.readReview(openedSession.session.id), undefined);

    const first = await fetch(`${base}/sessions/${openedSession.session.id}/finish`, {
      method: "POST",
      headers,
      body: "",
    });
    const firstPage = await first.text();
    assert.equal(first.status, 200);
    assert.equal(firstPage.includes("Модель вернула ошибку."), false);
    assert.equal(firstPage.includes("Сессия осталась открытой, разбор не записан."), true);
    assert.equal(firstPage.includes("Закончить сессию"), true);
    assert.equal(firstPage.includes("<h2>Разбор</h2>"), false);
    assert.equal(firstPage.includes("Закрыть без разбора"), false);

    const second = await fetch(`${base}/sessions/${openedSession.session.id}/finish`, {
      method: "POST",
      headers,
      body: "",
    });
    const secondPage = await second.text();
    assert.equal(second.status, 200);
    assert.equal(secondPage.includes("Закончить сессию"), true);
    assert.equal(secondPage.includes("<h2>Разбор</h2>"), false);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
    assert.equal(trainer.readReview(openedSession.session.id), undefined);
    assert.deepEqual(trainer.readPreparation(saved.caseRecord.id, "аналитик", "владелец"), notes);

    const blocked = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: sessionFields,
    });
    const blockedPage = await blocked.text();
    assert.equal(blocked.status, 200);
    assert.equal(new URL(blocked.url).pathname, `/cases/${saved.caseRecord.id}`);
    assert.equal(blockedPage.includes("Сессия этой тройки уже открыта."), true);
    assert.equal(trainer.listOpenSessions().length, 1);

    const finished = await fetch(`${base}/sessions/${openedSession.session.id}/finish`, {
      method: "POST",
      headers,
      body: "",
    });
    const finishedPage = await finished.text();
    assert.equal(finished.status, 200);
    assert.equal(finishedPage.includes(REVIEW), true);
    assert.equal(finishedPage.includes("Закончить сессию"), false);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "finished");

    const again = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: sessionFields,
    });
    assert.equal(again.status, 200);
    assert.match(new URL(again.url).pathname, /^\/sessions\//);
    assert.notEqual(new URL(again.url).pathname, `/sessions/${openedSession.session.id}`);
    assert.equal(reviews, 3);
  } finally {
    await close(server);
  }
});

test("веб снимает сигнал и расхождение и принимает правку, не трогая открытую сессию", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      if (text.includes("Разбери законченную сессию")) {
        yield `Разбор без оценки.\nХОД\n${JSON.stringify({
          gaps: ["Спросить про сроки."],
          covered: [],
          watch: ["СИГНАЛ-СЛЕДИТЬ"],
          divergence: ["Склад назван закрытым."],
          line: "Давить на срок.",
          proposals: [{ layer: "material", text: "Склад принимает европаллеты." }],
        })}`;
        return;
      }
      yield "Склад принимает паллеты.";
    },
  });
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id ?? "";
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  const first = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(first.ok);
  assert.ok((await trainer.finishSession(first.session.id)).ok);
  const open = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(open.ok);
  const entries = trainer.readPreparationEntries(saved.caseRecord.id, "аналитик", "владелец");
  const watch = entries.find((entry) => entry.kind === "watch");
  const divergence = entries.find((entry) => entry.kind === "divergence");
  const proposal = entries.find((entry) => entry.kind === "proposal");
  const gap = entries.find((entry) => entry.kind === "gap");
  assert.ok(watch && divergence && proposal && gap);

  const server = await startWeb(trainer);
  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const before = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(before.includes("СИГНАЛ-СЛЕДИТЬ"), true);
    assert.equal(before.includes("Склад назван закрытым."), true);
    assert.equal(before.includes("Спросить про сроки."), true);
    assert.equal(before.includes("Склад принимает европаллеты."), true);
    assert.equal(before.includes(">Снять<"), true);
    assert.equal(before.includes(">Принять правку<"), true);

    const dismissed = await fetch(`${base}/cases/${saved.caseRecord.id}/preparation`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ entryId: watch.id, act: "dismiss" }),
    });
    assert.equal(dismissed.status, 200);
    await fetch(`${base}/cases/${saved.caseRecord.id}/preparation`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ entryId: divergence.id, act: "dismiss" }),
    });
    await fetch(`${base}/cases/${saved.caseRecord.id}/preparation`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ entryId: gap.id, act: "dismiss" }),
    });
    const accepted = await fetch(`${base}/cases/${saved.caseRecord.id}/preparation`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ entryId: proposal.id, act: "accept" }),
    });
    const page = await accepted.text();
    assert.equal(page.includes("СИГНАЛ-СЛЕДИТЬ"), false);
    assert.equal(page.includes("Склад назван закрытым."), false);
    assert.equal(page.includes("Спросить про сроки."), true);
    assert.equal(page.includes("Склад принимает европаллеты."), true);
    assert.equal(trainer.readPreparationEntry(watch.id)?.status, "closed");
    assert.equal(trainer.readPreparationEntry(divergence.id)?.status, "closed");
    assert.equal(trainer.readPreparationEntry(gap.id)?.status, "open");
    assert.equal(trainer.readPreparationEntry(proposal.id)?.status, "accepted");
    assert.equal(trainer.readSession(open.session.id)?.dossierId, approved.dossier.id);
    assert.equal(trainer.readDossier(approved.dossier.id)?.material, "Склад принимает паллеты.");
    assert.equal(trainer.readApprovedDossier(saved.caseRecord.id)?.material.includes("Склад принимает европаллеты."), true);
  } finally {
    await close(server);
    trainer.close();
  }
});

test("страница записывает назначение, и то же ядро его видит", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  const dossier = approved.dossier;
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const server = await startWeb(trainer);

  const executorId = "другой<script>";
  const openAs = (role: string) =>
    trainer.openSession({
      caseId: saved.caseRecord.id,
      dossierId: dossier.id,
      side: "заказчик",
      character: "Анна",
      role,
      executorId,
      keyId,
    });

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const before = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(before.includes("Записать назначение"), true);
    assert.equal(before.includes("Назначений пока нет."), true);
    assert.equal(before.includes('type="password"'), false);
    assert.deepEqual(openAs("аналитик"), { ok: false, reason: "assignment" });

    const empty = await fetch(`${base}/cases/${saved.caseRecord.id}/assignment`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ executorId: "  ", act: "assign" }),
    });
    const emptyPage = await empty.text();
    assert.equal(empty.status, 200);
    assert.equal(emptyPage.includes("Укажите исполнителя."), true);
    assert.deepEqual(openAs("аналитик"), { ok: false, reason: "assignment" });

    const foreign = await fetch(`${base}/cases/${saved.caseRecord.id}/assignment`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ executorId: "другой-исполнитель", act: "assign" }),
    });
    assert.equal(foreign.status, 403);
    assert.deepEqual(openAs("аналитик"), { ok: false, reason: "assignment" });

    const missing = await fetch(`${base}/cases/${encodeURIComponent("нет-такого-проекта")}/assignment`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ executorId: "другой-исполнитель", act: "assign" }),
    });
    assert.equal(missing.status, 404);

    const assigned = await fetch(`${base}/cases/${saved.caseRecord.id}/assignment`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ executorId, act: "assign" }),
    });
    assert.equal(assigned.status, 200);
    const assignedPage = await assigned.text();
    assert.equal(assignedPage.includes("другой&lt;script&gt;"), true);
    assert.equal(assignedPage.includes("другой<script>"), false);
    assert.equal(assignedPage.includes("Назначений пока нет."), false);
    assert.deepEqual(trainer.listAssignments(saved.caseRecord.id), [
      { executorId, caseId: saved.caseRecord.id },
    ]);
    const seen = openAs("разработчик");
    assert.ok(seen.ok);
    assert.equal(seen.session.executorId, executorId);
    assert.equal(seen.session.caseId, saved.caseRecord.id);
    assert.deepEqual(trainer.readApprovedDossier(saved.caseRecord.id), dossier);
  } finally {
    await close(server);
  }

  const again = start(directory);
  const stored = again.listCases().find((item) => item.title === "Внедрение склада");
  assert.ok(stored);
  const storedDossier = again.readApprovedDossier(stored.id);
  const storedKey = again.listKeys()[0]?.id;
  assert.ok(storedDossier && storedKey);
  const reopened = again.openSession({
    caseId: stored.id,
    dossierId: storedDossier.id,
    side: "заказчик",
    character: "Анна",
      role: "функциональный архитектор",
      executorId: "другой<script>",
      keyId: storedKey,
    });
    assert.ok(reopened.ok);
    assert.equal(reopened.session.executorId, "другой<script>");
    assert.deepEqual(again.listAssignments(stored.id), [{ executorId: "другой<script>", caseId: stored.id }]);
  });

test("страница отзывает назначение, и то же ядро его не видит", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.ok(approved.ok);
  assert.deepEqual(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }),
    { ok: true },
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  assert.deepEqual(trainer.assignExecutor({ executorId: "другой-исполнитель", caseId: saved.caseRecord.id }), {
    ok: true,
  });
  const held = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "другой-исполнитель",
    keyId,
  });
  assert.ok(held.ok);
  const server = await startWeb(trainer);

  const openAs = (role: string) =>
    trainer.openSession({
      caseId: saved.caseRecord.id,
      dossierId: approved.dossier.id,
      side: "заказчик",
      character: "Анна",
      role,
      executorId: "другой-исполнитель",
      keyId,
    });

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const empty = await fetch(`${base}/cases/${saved.caseRecord.id}/assignment`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ executorId: "", act: "revoke" }),
    });
    const emptyPage = await empty.text();
    assert.equal(emptyPage.includes("Укажите исполнителя."), true);
    assert.equal(emptyPage.includes("другой-исполнитель"), true);
    assert.ok(openAs("разработчик").ok);

    const other = await fetch(`${base}/cases/${saved.caseRecord.id}/assignment`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ executorId: "никто", act: "revoke" }),
    });
    const otherPage = await other.text();
    assert.equal(otherPage.includes("Назначения на этот проект нет."), true);
    assert.equal(trainer.readSession(held.session.id)?.status, "open");

    const foreign = await fetch(`${base}/cases/${saved.caseRecord.id}/assignment`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ executorId: "другой-исполнитель", act: "revoke" }),
    });
    assert.equal(foreign.status, 403);
    assert.equal(trainer.readSession(held.session.id)?.dossierId, approved.dossier.id);

    const revoked = await fetch(`${base}/cases/${saved.caseRecord.id}/assignment`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ executorId: "другой-исполнитель", act: "revoke" }),
    });
    const page = await revoked.text();
    assert.equal(revoked.status, 200);
    assert.equal(page.includes("Назначения на этот проект нет."), false);
    assert.equal(page.includes("другой-исполнитель"), false);
    assert.equal(page.includes("Назначений пока нет."), true);
    assert.deepEqual(trainer.listAssignments(saved.caseRecord.id), []);
    assert.equal(trainer.readSession(held.session.id)?.status, "open");
    assert.equal(trainer.readSession(held.session.id)?.dossierId, approved.dossier.id);
    assert.deepEqual(openAs("функциональный архитектор"), { ok: false, reason: "assignment" });
  } finally {
    await close(server);
  }

  const again = start(directory);
  const stored = again.listCases().find((item) => item.title === "Внедрение склада");
  assert.ok(stored);
  const storedDossier = again.readApprovedDossier(stored.id);
  const storedKey = again.listKeys()[0]?.id;
  assert.ok(storedDossier && storedKey);
  assert.deepEqual(
    again.openSession({
      caseId: stored.id,
      dossierId: storedDossier.id,
      side: "заказчик",
      character: "Анна",
      role: "технический архитектор",
      executorId: "другой-исполнитель",
      keyId: storedKey,
    }),
    { ok: false, reason: "assignment" },
  );
  assert.equal(again.readSession(held.session.id)?.status, "open");
});

test("страница показывает непрочитанный файл и не помечает файл в названном слое", async () => {
  const trainer = start(tempDirectory());
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const other = trainer.saveCase({ customerName: "Юг", title: "Касса", characters: [] });
  assert.ok(other.ok);
  assert.ok(trainer.noteUnreadFile({ caseId: saved.caseRecord.id, name: "скан.pdf" }).ok);
  assert.ok(trainer.noteUnreadFile({ caseId: other.caseRecord.id, name: "чужой.pdf" }).ok);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const unread = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(unread.includes("скан.pdf — не прочитан"), true);
    assert.equal(unread.includes("чужой.pdf"), false);
    assert.equal(unread.includes("скан.pdf — Материал проекта"), false);

    assert.ok(
      trainer.addSourceFile({
        caseId: saved.caseRecord.id,
        name: "скан.pdf",
        layer: "material",
        extractedText: "Склад принимает паллеты.",
      }).ok,
    );
    const read = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(read.includes("скан.pdf — не прочитан"), false);
    assert.equal(read.includes("скан.pdf — Материал проекта"), true);
    assert.equal(read.includes("чужой.pdf"), false);
    assert.equal(read.includes("Склад принимает паллеты."), false);

    assert.ok(
      trainer.addSourceFile({
        caseId: saved.caseRecord.id,
        name: "протокол.xlsx",
        layer: "serviceLayer",
        extractedText: "ТЕКСТ-СЛОЯ",
      }).ok,
    );
    assert.ok(trainer.noteUnreadFile({ caseId: saved.caseRecord.id, name: "протокол.xlsx" }).ok);
    const both = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(both.includes("протокол.xlsx — Служебный слой"), true);
    assert.equal(both.includes("протокол.xlsx — не прочитан"), false);
    assert.equal(both.includes("ТЕКСТ-СЛОЯ"), false);
    assert.equal(
      trainer.readSourceFiles(saved.caseRecord.id).some((file) => file.name === "протокол.xlsx" && file.extractedText === "ТЕКСТ-СЛОЯ"),
      true,
    );
  } finally {
    await close(server);
  }
});

test("у веба первой версии нет отдельного входа для исполнителя, который не владелец", async () => {
  const trainer = start(tempDirectory());
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.ok(saved.ok);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const home = await (await fetch(base)).text();
    const cases = await (await fetch(`${base}/cases`)).text();
    const project = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(home.includes("не спрашивает пароль"), true);
    assert.equal(home.includes("Войти"), false);
    assert.equal(cases.includes("Войти"), false);
    assert.equal(project.includes("Войти"), false);
    assert.equal(project.includes('type="password"'), false);
    assert.equal(project.includes('<select name="executorId"'), false);
    assert.equal(project.includes("Отдельного входа для исполнителя, который не владелец, нет."), true);
    assert.equal((await fetch(`${base}/login`)).status, 404);
    assert.equal((await fetch(`${base}/executor`)).status, 404);
    assert.equal((await fetch(`${base}/enter`)).status, 404);
  } finally {
    await close(server);
  }
});

test("markdown и файл больше предела формы записываются в слой", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    await fetch(`${base}/customers`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Внедрение склада" }),
    });
    const item = trainer.listCases()[0];
    assert.ok(item);

    const notes = Buffer.alloc(TEXT_BODY_LIMIT + 1024, 0x41);
    const saved = await postFile(base, item.id, "заметка.md", notes, "serviceLayer");
    const page = await saved.text();
    assert.equal(saved.status, 200);
    assert.equal(page.includes("заметка.md — Служебный слой"), true);
    const filed = trainer.readSourceFiles(item.id).find((file) => file.name === "заметка.md");
    assert.equal(filed?.layer, "serviceLayer");
    assert.equal(filed?.extractedText.startsWith("A"), true);

    const huge = Buffer.alloc(FILE_BODY_LIMIT + 1, 0x42);
    const refused = await postFile(base, item.id, "огромный.md", huge, "serviceLayer");
    const refusedPage = await refused.text();
    assert.equal(refused.status, 200);
    assert.equal(refusedPage.includes("Файл больше 64 МиБ. Страница его не принимает."), true);
    assert.equal(trainer.listSourceFiles(item.id).some((file) => file.name === "огромный.md"), false);
    assert.equal(trainer.listUnreadFiles(item.id).some((file) => file.name === "огромный.md"), false);
  } finally {
    await close(server);
  }
});

test("страница записывает прокси и не показывает пароль", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const empty = await (await fetch(`${base}/keys`)).text();
    assert.equal(empty.includes("Прямое соединение, прокси не записан."), true);

    const foreign = await fetch(`${base}/proxy`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ proxyUrl: "http://owner:secret-proxy@127.0.0.1:9", act: "save" }),
    });
    assert.equal(foreign.status, 403);
    assert.equal(trainer.proxyPreview(), undefined);

    const bad = await fetch(`${base}/proxy`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ proxyUrl: "не адрес", act: "save" }),
    });
    assert.equal(bad.status, 303);
    assert.equal(bad.headers.get("location"), "/keys?proxyError=address");
    const badPage = await (await fetch(`${base}/keys?proxyError=address`)).text();
    assert.equal(badPage.includes("Укажите адрес прокси"), true);
    assert.equal(badPage.includes("Тренажёр / <strong>Ключи</strong>"), true);
    assert.equal(trainer.proxyPreview(), undefined);

    const saved = await fetch(`${base}/proxy`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ proxyUrl: "http://owner:secret-proxy@127.0.0.1:9", act: "save" }),
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get("location"), "/keys");
    const page = await (await fetch(`${base}/keys`)).text();
    assert.equal(page.includes("Прокси записан."), true);
    assert.equal(page.includes("127.0.0.1"), false);
    assert.equal(page.includes("secret-proxy"), false);
    assert.equal(page.includes("owner:"), false);
    assert.equal(trainer.proxyPreview(), "http://127.0.0.1:9");

    const cleared = await fetch(`${base}/proxy`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ act: "clear" }),
    });
    assert.equal(cleared.status, 303);
    assert.equal(cleared.headers.get("location"), "/keys");
    const afterClear = await (await fetch(`${base}/keys`)).text();
    assert.equal(trainer.proxyPreview(), undefined);
    assert.equal(afterClear.includes("Прямое соединение, прокси не записан."), true);
    assert.equal(afterClear.includes("127.0.0.1"), false);
  } finally {
    await close(server);
  }
});

test("оболочка показывает шесть разделов и не подменяет адреса форм", async () => {
  const trainer = start(tempDirectory());
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
    true,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) {
    return;
  }
  const first = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  const second = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "разработчик",
    executorId: "владелец",
    keyId,
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) {
    return;
  }
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const overviewPage = await (await fetch(base)).text();
    assertShell(overviewPage, "Обзор");
    assert.equal(overviewPage.includes('<form method="post" action="/keys">'), false);

    const keys = await (await fetch(`${base}/keys`)).text();
    assertShell(keys, "Ключи");
    assert.match(keys, /<a href="\/"><span aria-hidden="true">[^<]+<\/span>Обзор<\/a>/);
    assert.match(keys, /<form method="post" action="\/keys">/);
    assert.match(keys, /<form method="post" action="\/proxy">/);
    assert.equal(keys.includes("sk-ant-api03-secret-WXYZ"), false);

    const projects = await (await fetch(`${base}/cases`)).text();
    assertShell(projects, "Проекты");
    assert.match(projects, /<form method="post" action="\/cases">/);
    assert.match(projects, /<form method="post" action="\/customers">/);
    assert.equal(projects.includes('action="/profile"'), false);

    const project = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assertShell(project, "Проекты");
    assert.match(project, new RegExp(`<form method="post" action="/cases/${saved.caseRecord.id}/session">`));

    const sessionUrl = `${base}/sessions/${first.session.id}`;
    const session = await (await fetch(sessionUrl)).text();
    const sessionAgain = await (await fetch(sessionUrl)).text();
    assertShell(session, "Сессия");
    assert.equal(sessionAgain.includes("Тренажёр / <strong>Сессия</strong>"), true);
    assert.match(session, new RegExp(`<form id="ask" method="post" action="/sessions/${first.session.id}/ask">`));
    assert.match(session, new RegExp(`<form method="post" action="/sessions/${first.session.id}/finish">`));

    const list = await fetch(`${base}/sessions`);
    assert.equal(list.status, 200);
    assert.equal(new URL(list.url).pathname, "/sessions");
    const listHtml = await list.text();
    assertShell(listHtml, "Сессия");
    assert.equal(listHtml.includes(`/sessions/${first.session.id}`), true);
    assert.equal(listHtml.includes(`/sessions/${second.session.id}`), true);
    const listAgain = await fetch(`${base}/sessions`);
    assert.equal(new URL(listAgain.url).pathname, "/sessions");

    const reviews = await fetch(`${base}/reviews`);
    assert.equal(reviews.status, 200);
    assert.equal(new URL(reviews.url).pathname, "/reviews");
    const reviewHtml = await reviews.text();
    assertShell(reviewHtml, "Разбор");
    assert.equal(reviewHtml.includes("Разбора пока нет."), true);
    assert.equal(reviewHtml.includes(`/sessions/${first.session.id}`), false);

    const postedKey = await fetch(`${base}/keys`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        protocol: "openai-compatible",
        baseAddress: "https://api.deepseek.com",
        modelName: "deepseek-chat",
        secret: "sk-deepseek-secret-9876",
      }),
    });
    assert.equal(postedKey.status, 303);
    assert.equal(postedKey.headers.get("location"), "/keys");
    assert.equal(trainer.listKeys().length, 2);
    assert.equal(JSON.stringify(trainer.listKeys()).includes("sk-deepseek-secret-9876"), false);

    const postedProfile = await fetch(`${base}/profile`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ resume: "Резюме <script>", portfolio: "Портфолио", cases: "Кейс" }),
    });
    assert.equal(postedProfile.status, 303);
    assert.equal(postedProfile.headers.get("location"), "/profile");
    assert.deepEqual(trainer.readProfile(), { resume: "Резюме <script>", portfolio: "Портфолио", cases: "Кейс" });
    const profile = await (await fetch(`${base}/profile`)).text();
    assertShell(profile, "Профиль");
    assert.match(profile, /<form method="post" action="\/profile">/);
    assert.equal(profile.includes('action="/profile/password"'), false);
    assert.equal(profile.includes("Резюме &lt;script&gt;"), true);
    assert.equal(profile.includes("Резюме <script>"), false);

    assert.equal(await statusWithHost(`${base}/sessions`, `evil.example:${address.port}`, "GET"), 403);
    assert.equal(await statusWithHost(`${base}/profile`, `evil.example:${address.port}`, "POST", "resume=чужой"), 403);
    assert.equal(trainer.listSessions().length, 2);
    assert.deepEqual(trainer.readProfile(), { resume: "Резюме <script>", portfolio: "Портфолио", cases: "Кейс" });
  } finally {
    await close(server);
  }
});

test("страница профиля показывает один профиль владельца и после записи остаётся профилем", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const empty = await (await fetch(`${base}/profile`)).text();
    assertShell(empty, "Профиль");
    assert.match(empty, /<textarea name="resume"><\/textarea>/);
    assert.match(empty, /<textarea name="portfolio"><\/textarea>/);
    assert.match(empty, /<textarea name="cases"><\/textarea>/);

    const first = await fetch(`${base}/profile`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        resume: "Первое резюме",
        portfolio: "Первое портфолио",
        cases: "Первый кейс",
      }),
    });
    assert.equal(first.status, 303);
    assert.equal(first.headers.get("location"), "/profile");
    assert.notEqual(first.headers.get("location"), "/cases");

    const saved = await (await fetch(`${base}/profile`)).text();
    assert.equal(saved.includes("Первое резюме"), true);
    assert.equal(saved.includes("Первое портфолио"), true);
    assert.equal(saved.includes("Первый кейс"), true);

    const replaced = await fetch(`${base}/profile`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        resume: "  Резюме <script> &  ",
        portfolio: "Портфолио склада",
        cases: "Кейс кассы",
      }),
    });
    assert.equal(replaced.status, 303);
    assert.equal(replaced.headers.get("location"), "/profile");

    const shown = await (await fetch(`${base}/profile`)).text();
    const reopened = await (await fetch(`${base}/profile`)).text();
    assert.equal(shown, reopened);
    assert.equal(shown.includes("Резюме &lt;script&gt; &amp;"), true);
    assert.equal(shown.includes("Резюме <script>"), false);
    assert.equal(shown.includes("Первое резюме"), false);
    assert.equal(shown.includes("Портфолио склада"), true);
    assert.equal(shown.includes("Кейс кассы"), true);
    assert.equal((shown.match(/<textarea name="resume">/g) ?? []).length, 1);
    assert.deepEqual(trainer.readProfile(), {
      resume: "Резюме <script> &",
      portfolio: "Портфолио склада",
      cases: "Кейс кассы",
    });

    await fetch(`${base}/customers`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Склад", characters: "" }),
    });
    const customerId = trainer.listCases()[0]?.customerId;
    assert.ok(customerId);
    await fetch(`${base}/cases`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ customerId, title: "Касса", characters: "Анна" }),
    });
    assert.equal(trainer.listCases().length, 2);
    assert.deepEqual(trainer.readProfile(), {
      resume: "Резюме <script> &",
      portfolio: "Портфолио склада",
      cases: "Кейс кассы",
    });
    const afterProjects = await (await fetch(`${base}/profile`)).text();
    assert.equal(afterProjects, shown);

    const foreign = await fetch(`${base}/profile`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ resume: "чужое", portfolio: "чужое", cases: "чужое" }),
    });
    assert.equal(foreign.status, 403);
    assert.deepEqual(trainer.readProfile(), {
      resume: "Резюме <script> &",
      portfolio: "Портфолио склада",
      cases: "Кейс кассы",
    });
  } finally {
    await close(server);
  }
});

test("обзор читает установку, а ключ и прокси остаются на своей странице", async () => {
  const trainer = start(tempDirectory());
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
    true,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const steps = ["Создайте проект.", "Сохраните ключ.", "Утвердите досье.", "Откройте сессию."];

    const empty = await (await fetch(base)).text();
    assertShell(empty, "Обзор");
    assert.match(empty, /<a href="\/keys"><span aria-hidden="true">[^<]+<\/span>Ключи<\/a>/);
    for (const step of steps) {
      assert.equal(empty.includes(step), true);
    }
    assert.equal(empty.includes("Проектов пока нет."), true);
    assert.match(empty, /<form method="post" action="\/customers">/);
    assert.equal(empty.includes("Сессий пока нет."), true);
    assert.equal(empty.includes('<form method="post" action="/keys">'), false);
    assert.equal(empty.includes("sk-ant-api03-secret-WXYZ"), false);

    const created = await fetch(`${base}/customers`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerName: "Север <script>", title: "Пустой склад", characters: "" }),
    });
    assert.equal(created.status, 303);
    const bare = trainer.listCases().find((item) => item.title === "Пустой склад");
    assert.ok(bare);
    assert.deepEqual(bare.characters, []);

    const named = trainer.addCase({
      customerId: bare.customerId,
      title: "Внедрение склада",
      characters: ["Анна", "Борис"],
    });
    assert.equal(named.ok, true);
    if (!named.ok) {
      return;
    }
    const approved = trainer.approveDossier({
      caseId: named.caseRecord.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "",
      crib: "",
    });
    assert.equal(approved.ok, true);
    if (!approved.ok) {
      return;
    }
    const first = trainer.openSession({
      caseId: named.caseRecord.id,
      dossierId: approved.dossier.id,
      side: "заказчик",
      character: "Анна",
      role: "аналитик",
      executorId: "владелец",
      keyId,
    });
    const second = trainer.openSession({
      caseId: named.caseRecord.id,
      dossierId: approved.dossier.id,
      side: "заказчик",
      character: "Борис",
      role: "разработчик",
      executorId: "владелец",
      keyId,
    });
    assert.equal(first.ok && second.ok, true);
    if (!first.ok || !second.ok) {
      return;
    }

    const before = trainer.listCases().map((item) => item.id);
    const overview = await (await fetch(base)).text();
    assert.deepEqual(
      trainer.listCases().map((item) => item.id),
      before,
    );
    assert.deepEqual(trainer.readPreparationEntries(named.caseRecord.id, "аналитик", "владелец"), []);
    for (const step of steps) {
      assert.equal(overview.includes(step), true);
    }
    assert.match(overview, /data-open="new-customer"/);
    assert.match(overview, /<form method="post" action="\/customers">/);
    assert.equal(overview.includes("Проектов пока нет."), false);
    assert.equal(overview.includes("Север &lt;script&gt;"), true);
    assert.equal(overview.includes("Север <script>"), false);
    assert.equal(overview.includes("Пустой склад"), true);
    assert.match(overview, /Пустой склад[\s\S]{0,500}Досье не утверждено[\s\S]{0,250}Персонаж[\s\S]{0,80}заказчик[\s\S]{0,80}Сессии[\s\S]{0,40}0/);
    assert.equal(overview.includes("Внедрение склада"), true);
    assert.match(overview, /Внедрение склада[\s\S]{0,500}Досье утверждено[\s\S]{0,250}Персонаж[\s\S]{0,120}Анна, Борис[\s\S]{0,80}Сессии[\s\S]{0,40}2/);
    assert.equal(overview.includes(`/sessions/${second.session.id}`), true);
    assert.equal(overview.includes(`/sessions/${first.session.id}`), false);
    assert.equal(overview.includes("sk-ant-api03-secret-WXYZ"), false);
    const project = await (await fetch(`${base}/cases/${named.caseRecord.id}`)).text();
    for (const step of steps) {
      assert.equal(project.includes(step), false);
    }

    const refused = await fetch(`${base}/keys`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        protocol: "smtp",
        baseAddress: "https://api.example",
        modelName: "none",
        secret: "secret-value-1234",
      }),
    });
    assert.equal(refused.status, 303);
    assert.equal(refused.headers.get("location"), "/keys?error=protocol");
    const refusedPage = await (await fetch(`${base}${refused.headers.get("location")}`)).text();
    assertShell(refusedPage, "Ключи");
    assert.equal(refusedPage.includes("Выберите протокол Anthropic или совместимый с OpenAI."), true);
    assert.match(refusedPage, /<form method="post" action="\/keys">/);
    assert.equal(refusedPage.includes("secret-value-1234"), false);
    assert.equal(trainer.listKeys().length, 1);

    const foreignKey = await fetch(`${base}/keys`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({
        protocol: "openai-compatible",
        baseAddress: "https://api.deepseek.com",
        modelName: "deepseek-chat",
        secret: "sk-deepseek-secret-9876",
      }),
    });
    assert.equal(foreignKey.status, 403);
    const foreignProxy = await fetch(`${base}/proxy`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ proxyUrl: "http://127.0.0.1:9", act: "save" }),
    });
    assert.equal(foreignProxy.status, 403);
    assert.equal(trainer.listKeys().length, 1);
    assert.equal(trainer.proxyPreview(), undefined);
    assert.equal(await statusWithHost(`${base}/keys`, `evil.example:${address.port}`, "GET"), 403);
  } finally {
    await close(server);
  }
});

test("раздел проектов показывает проекты установки и записывает их существующей формой", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);
  const mockupPhrases = [
    "Внедрение системы учёта",
    "Северная компания",
    "Пример проекта",
    "демоданные",
    "Это демонстрационный проект",
    "В примере форма не создаёт",
    "Демонстрация",
  ];
  const withoutMockup = (html: string): void => {
    for (const phrase of mockupPhrases) {
      assert.equal(html.includes(phrase), false);
    }
  };

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const empty = await (await fetch(`${base}/cases`)).text();
    assertShell(empty, "Проекты");
    assert.equal(empty.includes("Проектов пока нет."), true);
    assert.match(empty, /<form method="post" action="\/customers">/);
    assert.match(empty, /<textarea name="characters"><\/textarea>/);
    assert.equal(empty.includes("по одному в строке"), true);
    assert.equal(empty.includes("Сначала заведите заказчика."), true);
    assert.equal(empty.includes('<form method="post" action="/cases">'), false);
    withoutMockup(empty);

    const blank = await fetch(`${base}/customers`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerName: "  ", title: "Касса", characters: "Анна" }),
    });
    assert.equal(blank.status, 303);
    assert.equal(blank.headers.get("location"), "/cases?error=incomplete");
    assert.equal(trainer.listCases().length, 0);
    assert.equal(trainer.listCustomers().length, 0);
    const blankPage = await (await fetch(`${base}${blank.headers.get("location")}`)).text();
    assertShell(blankPage, "Проекты");
    assert.equal(blankPage.includes("Проектов пока нет."), true);
    assert.equal(blankPage.includes("Укажите заказчика и название проекта."), true);
    assert.equal(blankPage.includes("Касса"), false);
    assert.match(blankPage, /<form method="post" action="\/customers">/);

    const created = await fetch(`${base}/customers`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Пустой склад", characters: " \n " }),
    });
    assert.equal(created.status, 303);
    const first = trainer.listCases()[0];
    assert.ok(first);
    assert.equal(created.headers.get("location"), `/cases/${first.id}`);
    assert.deepEqual(first.characters, []);
    assert.deepEqual(trainer.listCustomers(), [{ id: first.customerId, name: "Север" }]);
    const opened = await (await fetch(`${base}${created.headers.get("location")}`)).text();
    assert.equal(opened.includes("Голоса заказчика: заказчик"), true);
    assert.equal(opened.includes("Пустой склад"), true);

    const listed = await (await fetch(`${base}/cases`)).text();
    assert.equal(listed.includes("Проектов пока нет."), false);
    assert.equal(listed.includes("Пустой склад"), true);
    assert.equal(listed.includes(`/cases/${first.id}`), true);
    assert.match(listed, /<form method="post" action="\/cases">/);
    assert.match(listed, new RegExp(`<option value="${first.customerId}">Север</option>`));
    withoutMockup(listed);

    const untitled = await fetch(`${base}/cases`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerId: first.customerId, title: "   ", characters: "Анна" }),
    });
    assert.equal(untitled.status, 303);
    assert.equal(untitled.headers.get("location"), "/cases?error=incomplete");
    assert.equal(trainer.listCases().length, 1);
    const untitledPage = await (await fetch(`${base}${untitled.headers.get("location")}`)).text();
    assertShell(untitledPage, "Проекты");
    assert.equal(untitledPage.includes("Укажите заказчика и название проекта."), true);
    assert.equal(untitledPage.includes("Пустой склад"), true);

    const second = await fetch(`${base}/cases`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        customerId: first.customerId,
        title: "Касса",
        characters: "Анна\nБорис",
      }),
    });
    assert.equal(second.status, 303);
    const added = trainer.listCases().find((item) => item.title === "Касса");
    assert.ok(added);
    assert.equal(second.headers.get("location"), `/cases/${added.id}`);
    assert.equal(added.customerId, first.customerId);
    assert.deepEqual(added.characters, ["Анна", "Борис"]);
    assert.deepEqual(trainer.listCustomers(), [{ id: first.customerId, name: "Север" }]);
    const addedPage = await (await fetch(`${base}${second.headers.get("location")}`)).text();
    assert.equal(addedPage.includes("Голоса заказчика: Анна, Борис"), true);

    const both = await (await fetch(`${base}/cases`)).text();
    assert.equal(both.includes("Пустой склад"), true);
    assert.equal(both.includes("Касса"), true);
    assert.equal(both.includes("Север"), true);
    assert.equal((both.match(/<option /g) ?? []).length, 1);
    withoutMockup(both);

    const foreign = await fetch(`${base}/cases`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: new URLSearchParams({ customerId: first.customerId, title: "Чужой проект", characters: "" }),
    });
    assert.equal(foreign.status, 403);
    assert.equal(trainer.listCases().length, 2);
    assert.equal(trainer.listCustomers().length, 1);
  } finally {
    await close(server);
  }
});

test("страница проекта переключает слои досье кнопками", async () => {
  const trainer = start(tempDirectory());
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
    true,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({
    customerName: "Север",
    title: "Склад <script>",
    characters: ["Анна"],
  });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  const emptyCase = trainer.saveCase({ customerName: "Юг", title: "Касса", characters: ["Борис"] });
  assert.equal(emptyCase.ok, true);
  if (!emptyCase.ok) {
    return;
  }
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "факт <script>",
    serviceLayer: "ТЕКСТ-СЛУЖЕБНЫЙ",
    crib: "ТЕКСТ-ШПАРГАЛКА",
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) {
    return;
  }
  const otherApproved = trainer.approveDossier({
    caseId: emptyCase.caseRecord.id,
    material: "ЧУЖОЕ-ДОСЬЕ",
    serviceLayer: "",
    crib: "",
  });
  assert.equal(otherApproved.ok, true);
  if (!otherApproved.ok) {
    return;
  }
  const own = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  const other = trainer.openSession({
    caseId: emptyCase.caseRecord.id,
    dossierId: otherApproved.dossier.id,
    side: "заказчик",
    character: "Борис",
    role: "разработчик",
    executorId: "владелец",
    keyId,
  });
  assert.equal(own.ok, true);
  assert.equal(other.ok, true);
  if (!own.ok || !other.ok) {
    return;
  }
  const bare = trainer.saveCase({ customerName: "Запад", title: "Пустой", characters: [] });
  assert.equal(bare.ok, true);
  if (!bare.ok) {
    return;
  }
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const page = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(page.includes("Склад &lt;script&gt;"), true);
    assert.equal(page.includes("Склад <script>"), false);
    assert.equal(page.includes("Досье утверждено"), true);
    assert.equal(page.includes("Досье не утверждено"), false);
    assert.match(
      page,
      new RegExp(
        `<form method="get" action="/cases/${saved.caseRecord.id}" aria-label="Слои досье">[\\s\\S]*<button type="submit" name="layer" value="material" aria-pressed="true">Материал проекта</button>[\\s\\S]*<button type="submit" name="layer" value="serviceLayer" aria-pressed="false">Служебный слой</button>[\\s\\S]*<button type="submit" name="layer" value="crib" aria-pressed="false">Шпаргалка проекта</button>`,
      ),
    );
    assert.equal(page.includes("факт &lt;script&gt;"), true);
    assert.equal(page.includes("факт <script>"), false);
    assert.equal(page.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
    assert.equal(page.includes("ТЕКСТ-ШПАРГАЛКА"), false);
    assert.equal(page.includes("ЧУЖОЕ-ДОСЬЕ"), false);
    assert.equal(page.includes("Внедрение системы учёта"), false);
    assert.equal(page.includes(`/sessions/${own.session.id}`), true);
    assert.equal(page.includes(`/sessions/${other.session.id}`), false);
    assert.equal(page.includes('value="material" selected'), false);

    const service = await (await fetch(`${base}/cases/${saved.caseRecord.id}?layer=serviceLayer`)).text();
    assert.match(
      service,
      /<button type="submit" name="layer" value="serviceLayer" aria-pressed="true">Служебный слой<\/button>/,
    );
    assert.equal(service.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), true);
    assert.equal(service.includes("факт &lt;script&gt;"), false);
    assert.equal(service.includes("ТЕКСТ-ШПАРГАЛКА"), false);

    const crib = await (await fetch(`${base}/cases/${saved.caseRecord.id}?layer=crib`)).text();
    assert.equal(crib.includes("ТЕКСТ-ШПАРГАЛКА"), true);
    assert.equal(crib.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);
    assert.equal(crib.includes("факт &lt;script&gt;"), false);

    const invented = await (
      await fetch(`${base}/cases/${saved.caseRecord.id}?layer=${encodeURIComponent("<script>")}`)
    ).text();
    assert.match(
      invented,
      /<button type="submit" name="layer" value="material" aria-pressed="true">Материал проекта<\/button>/,
    );
    assert.equal(invented.includes("факт &lt;script&gt;"), true);
    assert.equal(invented.includes('value="<script>"'), false);
    assert.equal(invented.includes("ТЕКСТ-СЛУЖЕБНЫЙ"), false);

    const blank = await (await fetch(`${base}/cases/${bare.caseRecord.id}`)).text();
    assert.equal(blank.includes("Досье не утверждено"), true);
    assert.equal(blank.includes("Утверждённого досье ещё нет. Сессия не открывается."), true);
    assert.equal(blank.includes("Досье утверждено"), false);
    assert.equal(blank.includes('<form method="get"'), false);
    assert.equal(blank.includes("факт &lt;script&gt;"), false);
    assert.equal(blank.includes("Сессий этого проекта пока нет."), true);
    assert.equal(blank.includes(`/sessions/${own.session.id}`), false);
  } finally {
    await close(server);
  }
});

test("черновик с пустыми полями и ошибки сборки оставляют ввод, утверждение возвращает на проект", async () => {
  const calls: string[] = [];
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(call) {
      const text = call.messages[0]?.text ?? "";
      calls.push(text);
      if (text.includes("МЕТКА-ТАЙМАУТ")) {
        throw new ModelFailure("timeout");
      }
      if (text.includes("МЕТКА-МОДЕЛЬ")) {
        throw new ModelFailure("model");
      }
      yield JSON.stringify({
        material: "ЧЕРНОВИК-ИЗ-ФАЙЛА",
        serviceLayer: "",
        crib: "",
      });
    },
  });
  opened.push(trainer);
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
    true,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: [] });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const postDraft = (body: Record<string, string>) =>
      fetch(`${base}/cases/${saved.caseRecord.id}/draft`, {
        method: "POST",
        headers,
        body: new URLSearchParams(body),
      });

    const empty = await postDraft({ material: "", serviceLayer: "", crib: "", keyId });
    const emptyPage = await empty.text();
    assert.equal(empty.status, 200);
    assert.equal(calls.length, 0);
    assert.equal(emptyPage.includes("Вставьте текст хотя бы одного слоя и выберите ключ."), true);
    assert.equal(emptyPage.includes(`value="${keyId}" selected`), true);
    assert.match(emptyPage, /<textarea name="material"><\/textarea>/);
    assert.equal(emptyPage.includes("Утвердить досье"), false);
    assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);

    assert.ok(trainer.noteUnreadFile({ caseId: saved.caseRecord.id, name: "скан.pdf" }).ok);
    const unread = await postDraft({ material: "", serviceLayer: "", crib: "", keyId });
    const unreadPage = await unread.text();
    assert.equal(unread.status, 200);
    assert.equal(calls.length, 0);
    assert.equal(unreadPage.includes("Вставьте текст хотя бы одного слоя и выберите ключ."), true);
    assert.equal(unreadPage.includes("скан.pdf — не прочитан"), true);
    assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);

    assert.ok(
      trainer.addSourceFile({
        caseId: saved.caseRecord.id,
        name: "протокол.txt",
        layer: "material",
        extractedText: "ТЕКСТ-ПРОЧИТАННОГО-ФАЙЛА",
      }).ok,
    );
    const drafted = await postDraft({ material: "", serviceLayer: "", crib: "", keyId });
    const draftPage = await drafted.text();
    assert.equal(drafted.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.includes("ТЕКСТ-ПРОЧИТАННОГО-ФАЙЛА"), true);
    assert.equal(draftPage.includes("Черновик. Сессия его не читает"), true);
    assert.equal(draftPage.includes("ЧЕРНОВИК-ИЗ-ФАЙЛА"), true);
    assert.equal(draftPage.includes("Утверждённое досье"), false);
    assert.equal(draftPage.includes('name="keyId"'), false);
    assert.match(draftPage, new RegExp(`<form method="post" action="/cases/${saved.caseRecord.id}/approve">`));
    assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);

    const kept = "СОХРАНИТЬ-ПОЛЕ";
    const missing = await postDraft({ material: kept, serviceLayer: "СЛОЙ-2", crib: "СЛОЙ-3", keyId: "нет-ключа" });
    const missingPage = await missing.text();
    assert.equal(missingPage.includes("Проект или ключ не найдены."), true);
    assert.equal(missingPage.includes(`name="material">${kept}</textarea>`), true);
    assert.equal(missingPage.includes('name="serviceLayer">СЛОЙ-2</textarea>'), true);
    assert.equal(missingPage.includes('name="crib">СЛОЙ-3</textarea>'), true);
    assert.equal(missingPage.includes("Утвердить досье"), false);
    assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);

    const timed = await postDraft({ material: "МЕТКА-ТАЙМАУТ", serviceLayer: "", crib: "", keyId });
    const timedPage = await timed.text();
    assert.equal(timedPage.includes("Модель не ответила вовремя"), true);
    assert.equal(timedPage.includes('name="material">МЕТКА-ТАЙМАУТ</textarea>'), true);
    assert.equal(timedPage.includes(`value="${keyId}" selected`), true);
    assert.equal(timedPage.includes("Утвердить досье"), false);
    assert.equal(trainer.readApprovedDossier(saved.caseRecord.id), undefined);

    const model = await postDraft({ material: "МЕТКА-МОДЕЛЬ", serviceLayer: "", crib: "", keyId });
    const modelPage = await model.text();
    assert.equal(modelPage.includes("Вызов не дошёл до текста черновика."), true);
    assert.equal(modelPage.includes('name="material">МЕТКА-МОДЕЛЬ</textarea>'), true);
    assert.equal(modelPage.includes(`value="${keyId}" selected`), true);
    assert.equal(modelPage.includes("Утвердить досье"), false);

    trainer.close();
    const database = new DatabaseSync(join(directory, "store.sqlite"));
    const row = database.prepare("SELECT secret FROM keys WHERE id = ?").get(keyId) as { secret: string };
    const at = row.secret.length - 5;
    const flipped = `${row.secret.slice(0, at)}${row.secret[at] === "A" ? "B" : "A"}${row.secret.slice(at + 1)}`;
    database.prepare("UPDATE keys SET secret = ? WHERE id = ?").run(flipped, keyId);
    database.close();
    const again = openTrainer(directory, {
      async *complete() {
        yield "не должен вызваться";
      },
    });
    opened.push(again);
    const secretServer = await startWeb(again);
    try {
      const secretAddress = secretServer.address() as AddressInfo;
      const secretBase = `http://127.0.0.1:${secretAddress.port}`;
      const secretPage = await (
        await fetch(`${secretBase}/cases/${saved.caseRecord.id}/draft`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: secretBase },
          body: new URLSearchParams({ material: "СЕКРЕТ-ПОЛЕ", serviceLayer: "", crib: "", keyId }),
        })
      ).text();
      assert.equal(secretPage.includes("Секрет ключа не читается."), true);
      assert.equal(secretPage.includes('name="material">СЕКРЕТ-ПОЛЕ</textarea>'), true);
      assert.equal(secretPage.includes(`value="${keyId}" selected`), true);
      assert.equal(secretPage.includes("sk-ant"), false);
      assert.equal(secretPage.includes("Утвердить досье"), false);
      assert.equal(again.readApprovedDossier(saved.caseRecord.id), undefined);
    } finally {
      await close(secretServer);
    }
  } finally {
    await close(server);
  }

  const approveTrainer = start(tempDirectory());
  const project = approveTrainer.saveCase({ customerName: "Север", title: "Пустые слои", characters: [] });
  assert.equal(project.ok, true);
  if (!project.ok) {
    return;
  }
  const approveServer = await startWeb(approveTrainer);
  try {
    const address = approveServer.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const unknown = await fetch(`${base}/cases/${encodeURIComponent("нет-такого-проекта")}/approve`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ material: "чужое", serviceLayer: "", crib: "" }),
    });
    assert.equal(unknown.status, 404);

    const filler = "я".repeat(Math.ceil(TEXT_BODY_LIMIT / 3));
    const tooBig = await fetch(`${base}/cases/${project.caseRecord.id}/approve`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ material: filler, serviceLayer: "", crib: "" }),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(approveTrainer.readApprovedDossier(project.caseRecord.id), undefined);

    const emptyApprove = await fetch(`${base}/cases/${project.caseRecord.id}/approve`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ material: "", serviceLayer: "", crib: "" }),
    });
    assert.equal(emptyApprove.status, 200);
    const emptyApprovePage = await emptyApprove.text();
    assert.equal(emptyApprovePage.includes("Пустое досье не утверждается"), true);
    assert.equal(approveTrainer.readApprovedDossier(project.caseRecord.id), undefined);

    const approved = await fetch(`${base}/cases/${project.caseRecord.id}/approve`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ material: "Паллеты принимают поштучно.", serviceLayer: "", crib: "" }),
    });
    assert.equal(approved.status, 303);
    assert.equal(approved.headers.get("location"), `/cases/${project.caseRecord.id}`);
    assert.equal(approved.headers.get("location")?.includes("keyId"), false);
    const stored = approveTrainer.readApprovedDossier(project.caseRecord.id);
    assert.deepEqual(
      stored && { material: stored.material, serviceLayer: stored.serviceLayer, crib: stored.crib },
      { material: "Паллеты принимают поштучно.", serviceLayer: "", crib: "" },
    );
    const back = await (await fetch(`${base}/cases/${project.caseRecord.id}`)).text();
    assert.equal(back.includes("Досье утверждено"), true);
    assert.equal(back.includes("<pre>Паллеты принимают поштучно.</pre>"), true);
    assert.equal(back.includes("Утверждённого досье ещё нет"), false);
    assert.equal(back.includes('name="keyId"'), false);
  } finally {
    await close(approveServer);
  }
});

test("сессия держит досье, с которым её открыли, и реплика со script остаётся текстом", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete() {
      yield "Склад принимает паллеты.";
    },
  });
  opened.push(trainer);
  const secret = "sk-ant-api03-secret-WXYZ";
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }).ok,
    true,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "СТАРОЕ<script>",
    serviceLayer: "СЛУЖЕБНЫЙ-СЕКРЕТ",
    crib: "ШПАРГАЛКА-СЕССИИ",
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) {
    return;
  }
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.equal(openedSession.ok, true);
  if (!openedSession.ok) {
    return;
  }
  assert.equal(
    trainer.approveDossier({
      caseId: saved.caseRecord.id,
      material: "НОВОЕ-ДОСЬЕ",
      serviceLayer: "СЛУЖЕБНЫЙ-ПОЗЖЕ",
      crib: "",
    }).ok,
    true,
  );
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const page = await (await fetch(`${base}/sessions/${openedSession.session.id}`)).text();
    assert.match(page, /<section id="session-basis">[\s\S]*СТАРОЕ&lt;script&gt;/);
    assert.equal(page.includes("НОВОЕ-ДОСЬЕ"), false);
    assert.equal(page.includes("СЛУЖЕБНЫЙ-СЕКРЕТ"), false);
    assert.equal(page.includes("ШПАРГАЛКА-СЕССИИ"), false);
    assert.equal(page.includes(secret), false);
    assert.equal(page.includes("Сессия помнит ключ: Anthropic — claude-sonnet"), true);
    assert.equal(page.includes("Персонаж: Анна"), true);
    assert.equal(page.includes("Роль исполнителя: аналитик"), true);
    assert.equal(trainer.readSession(openedSession.session.id)?.dossierId, approved.dossier.id);

    const asked = await fetch(`${base}/sessions/${openedSession.session.id}/ask`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ line: "<script>alert(1)</script>" }),
    });
    const after = await asked.text();
    const transcript = after.match(/<ol id="transcript">[\s\S]*?<\/ol>/)?.[0] ?? "";
    assert.equal(transcript.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
    assert.equal(transcript.includes("<script>alert(1)</script>"), false);
    assert.equal(after.includes("<script>alert(1)</script>"), false);
    assert.equal(after.includes("НОВОЕ-ДОСЬЕ"), false);
    assert.equal(after.includes("СТАРОЕ&lt;script&gt;"), true);
  } finally {
    await close(server);
  }
});

test("отказ модели и таймаут видны отдельно от речи, реплика остаётся в поле", async () => {
  const calls: string[] = [];
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
    async *complete(call) {
      const line = (call.messages[0]?.text ?? "").split("Реплика исполнителя:\n").at(-1) ?? "";
      calls.push(line);
      if (line === "таймаут") {
        throw new ModelFailure("timeout");
      }
      if (line === "сбой") {
        yield "Срок ";
        throw new ModelFailure("model");
      }
      yield "речь персонажа";
    },
  });
  opened.push(trainer);
  const secret = "sk-ant-api03-secret-WXYZ";
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret,
    }).ok,
    true,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "Маржа подрядчика 12%.",
    crib: "Спросить про сроки.",
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) {
    return;
  }
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.equal(openedSession.ok, true);
  if (!openedSession.ok) {
    return;
  }
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const ask = (line: string, accept?: string) =>
      fetch(`${base}/sessions/${openedSession.session.id}/ask`, {
        method: "POST",
        headers: accept ? { ...headers, accept } : headers,
        body: new URLSearchParams({ line }),
      });

    const timed = await ask("таймаут");
    const timedPage = await timed.text();
    const timedTranscript = timedPage.match(/<ol id="transcript">[\s\S]*?<\/ol>/)?.[0] ?? "";
    assert.equal(timedPage.includes('<p class="error" id="speech-error">Модель не ответила вовремя.</p>'), true);
    assert.equal(timedTranscript.includes("Модель не ответила вовремя."), false);
    assert.equal(timedTranscript.includes("таймаут"), true);
    assert.match(timedPage, /<textarea name="line" required>таймаут<\/textarea>/);
    assert.equal(timedPage.includes("речь персонажа"), false);
    assert.equal(timedPage.includes(secret), false);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
    assert.equal(trainer.readReview(openedSession.session.id), undefined);

    for await (const event of trainer.openingQuestion(openedSession.session.id)) {
      assert.equal(event.kind, "speech");
    }
    const withQuestion = await (await fetch(`${base}/sessions/${openedSession.session.id}`)).text();
    assert.match(withQuestion, /<textarea name="line" required>таймаут<\/textarea>/);
    assert.equal(
      trainer.readTranscript(openedSession.session.id)?.filter((line) => line.kind === "вопрос").length,
      1,
    );

    const repeated = await ask("таймаут");
    const repeatedPage = await repeated.text();
    assert.equal(
      trainer.readTranscript(openedSession.session.id)?.filter((line) => line.text === "таймаут").length,
      1,
    );
    assert.match(repeatedPage, /<textarea name="line" required>таймаут<\/textarea>/);

    const streamed = await ask("сбой", "text/event-stream");
    const body = await streamed.text();
    assert.equal(streamed.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(body.includes("data: Срок"), true);
    assert.equal(body.includes("event: failure\ndata: Модель вернула ошибку."), true);
    const failedPage = await (await fetch(`${base}/sessions/${openedSession.session.id}`)).text();
    const failedTranscript = failedPage.match(/<ol id="transcript">[\s\S]*?<\/ol>/)?.[0] ?? "";
    assert.equal(failedTranscript.includes("Срок"), false);
    assert.equal(failedTranscript.includes("Модель вернула ошибку."), false);
    assert.equal(failedTranscript.includes("сбой"), true);
    assert.match(failedPage, /<textarea name="line" required>сбой<\/textarea>/);
    assert.match(failedPage, /if \(!response\.ok\) \{[\s\S]*?Ход не принят/);
    assert.match(failedPage, /await refreshTranscript\(\);/);
    assert.equal(calls.includes("таймаут"), true);
    assert.equal(calls.includes("сбой"), true);
    const answered = await ask("ещё раз");
    assert.equal(answered.status, 200);
    const answeredAgain = await ask("ещё раз");
    assert.equal(answeredAgain.status, 200);
    assert.equal(
      trainer.readTranscript(openedSession.session.id)?.filter((line) => line.text === "ещё раз").length,
      2,
    );
  } finally {
    await close(server);
  }
});

test("обрыв потока вопроса останавливает модель и оставляет реплику в поле", async () => {
  let signal: AbortSignal | undefined;
  const directory = tempDirectory();
  const trainer = openTrainer(directory, {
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
  opened.push(trainer);
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
    true,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внедрение склада", characters: ["Анна"] });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) {
    return;
  }
  const openedSession = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.equal(openedSession.ok, true);
  if (!openedSession.ok) {
    return;
  }
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    await new Promise<void>((resolve) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path: `/sessions/${openedSession.session.id}/ask`,
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: `http://127.0.0.1:${address.port}`,
            accept: "text/event-stream",
          },
        },
        (res) => {
          res.on("data", () => req.destroy());
          res.on("error", () => resolve());
          res.on("close", () => resolve());
        },
      );
      req.on("error", () => resolve());
      req.end(new URLSearchParams({ line: "Какой срок?" }).toString());
    });
    const stopped = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(signal?.aborted === true), 1000);
      const mark = (): void => {
        if (signal?.aborted) {
          clearTimeout(timer);
          resolve(true);
        }
      };
      if (signal) {
        signal.addEventListener("abort", mark, { once: true });
      }
      mark();
    });
    assert.equal(stopped, true);
    const page = await (await fetch(`http://127.0.0.1:${address.port}/sessions/${openedSession.session.id}`)).text();
    const transcript = page.match(/<ol id="transcript">[\s\S]*?<\/ol>/)?.[0] ?? "";
    assert.equal(transcript.includes("Срок"), false);
    assert.match(page, /<textarea name="line" required>Какой срок\?<\/textarea>/);
    assert.equal(trainer.readSession(openedSession.session.id)?.status, "open");
  } finally {
    await close(server);
  }
});

test("сессия не открывается без досье, без ключа и с чужим голосом", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(directory);
  opened.push(trainer);
  const bare = trainer.saveCase({ customerName: "Север", title: "Пустой склад", characters: ["Анна"] });
  assert.equal(bare.ok, true);
  if (!bare.ok) {
    return;
  }
  const saved = trainer.saveCase({ customerName: "Юг", title: "Внедрение склада", characters: ["Анна"] });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  assert.equal(
    trainer.approveDossier({
      caseId: saved.caseRecord.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "",
      crib: "",
    }).ok,
    true,
  );
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const withoutDossier = await (await fetch(`${base}/cases/${bare.caseRecord.id}`)).text();
    assert.equal(withoutDossier.includes("Утверждённого досье ещё нет. Сессия не открывается."), true);
    const refusedDossier = await fetch(`${base}/cases/${bare.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ side: "заказчик", character: "Анна", role: "аналитик", keyId: "нет" }),
    });
    assert.equal(refusedDossier.status, 404);
    assert.equal(trainer.listOpenSessions().length, 0);

    const withoutKey = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(withoutKey.includes("Сначала сохраните ключ."), true);
    assert.equal(withoutKey.includes("Открыть сессию"), false);
    const refusedKey = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ side: "заказчик", character: "Анна", role: "аналитик", keyId: "" }),
    });
    const refusedKeyPage = await refusedKey.text();
    assert.equal(refusedKeyPage.includes("Заполните проект, сторону, персонажа, роль исполнителя и ключ."), true);
    const missingKey = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ side: "заказчик", character: "Анна", role: "аналитик", keyId: "нет-ключа" }),
    });
    const missingKeyPage = await missingKey.text();
    assert.equal(missingKeyPage.includes("Проект, досье или ключ не найдены."), true);
    assert.equal(trainer.listOpenSessions().length, 0);

    assert.equal(
      trainer.saveKey({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }).ok,
      true,
    );
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);
    const wrongSide = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ side: "внутренняя команда", character: "Анна", role: "аналитик", keyId }),
    });
    const wrongSidePage = await wrongSide.text();
    assert.equal(wrongSidePage.includes("Выберите голос внутренней команды."), true);
    assert.equal(trainer.listOpenSessions().length, 0);

    const wrongRole = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ side: "заказчик", character: "Анна", role: "дирижёр", keyId }),
    });
    const wrongRolePage = await wrongRole.text();
    assert.equal(wrongRolePage.includes("Выберите роль исполнителя."), true);
    assert.equal(trainer.listOpenSessions().length, 0);
  } finally {
    await close(server);
  }
});

test("страницы нельзя встроить во фрейм, и браузер не угадывает тип", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;

    for (const path of ["/", "/keys"]) {
      const page = await fetch(`${base}${path}`);
      assert.equal(page.status, 200, path);
      assert.equal(page.headers.get("x-frame-options"), "DENY", path);
      assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'none'", path);
      assert.equal(page.headers.get("x-content-type-options"), "nosniff", path);
      await page.text();
    }

    assert.equal((await fetch(`${base}/нет-страницы`)).status, 404);
  } finally {
    await close(server);
  }
});

test("скринридер называет оболочку, а диалоги проекта и файла открываются с клавиатуры", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const overview = await (await fetch(base)).text();
    assertShell(overview, "Обзор");
    assert.match(overview, /<h1>Обзор<\/h1>/);
    assert.match(overview, /<nav class="crumb" aria-label="Крошка">Тренажёр \/ <strong>Обзор<\/strong><\/nav>/);
    const overviewNav = overview.match(/<nav aria-label="Разделы">([\s\S]*?)<\/nav>/)?.[1] ?? "";
    for (const label of SHELL_LABELS) {
      assert.match(overviewNav, new RegExp(`<span aria-hidden="true">[^<]+</span>${label}</a>`));
    }
    assert.match(overview, /<button type="button" class="primary" data-open="new-customer">Новый проект<\/button>/);
    assert.match(
      overview,
      /<dialog id="new-customer" aria-labelledby="new-customer-title">[\s\S]*<h2 id="new-customer-title">Новый проект<\/h2>[\s\S]*<button type="button" class="close" data-close aria-label="Закрыть">[\s\S]*<form method="post" action="\/customers">[\s\S]*<input name="customerName" required>[\s\S]*<input name="title" required>[\s\S]*<textarea name="characters"><\/textarea>[\s\S]*<button type="submit" class="primary">Завести заказчика и проект<\/button>/,
    );
    assert.match(overview, /dialog\.showModal\(\)/);
    assert.match(overview, /dialog\.close\(\)/);
    assert.equal(overview.includes('method="dialog"'), false);
    assert.equal(overview.includes("В примере форма не создаёт"), false);
    assert.equal(/<dialog[^>]*\sopen[\s>]/.test(overview), false);
    const narrow = overview.match(/@media \(max-width: 720px\) \{([\s\S]*?)\n    \}/)?.[1] ?? "";
    assert.equal(narrow.includes("white-space: nowrap"), false);
    assert.equal(narrow.includes("overflow: auto"), false);
    assert.match(narrow, /nav \{ display: flex; flex-wrap: wrap;/);
    assert.equal(narrow.includes("#ask"), false);
    assert.equal(narrow.includes("textarea"), false);
    assert.equal(narrow.includes("dialog"), false);

    const cases = await (await fetch(`${base}/cases`)).text();
    assert.match(cases, /<h1>Проекты<\/h1>/);
    assert.match(cases, /<nav class="crumb" aria-label="Крошка">Тренажёр \/ <strong>Проекты<\/strong><\/nav>/);
    assert.equal(cases.includes('action="/profile"'), false);
    assert.equal(cases.includes('<form method="post" action="/cases">'), false);
    assert.equal(cases.includes('tabindex="-1"'), false);

    const sessions = await (await fetch(`${base}/sessions`)).text();
    assert.match(sessions, /<h1>Сессия<\/h1>/);
    const reviews = await (await fetch(`${base}/reviews`)).text();
    assert.match(reviews, /<h1>Разбор<\/h1>/);
    const profile = await (await fetch(`${base}/profile`)).text();
    assert.match(profile, /<h1>Профиль<\/h1>/);
    assert.match(profile, /<button type="submit" class="primary">Сохранить профиль<\/button>/);
    assert.match(profile, /action="\/profile"/);
    assert.equal(profile.includes("disabled"), false);
    const keys = await (await fetch(`${base}/keys`)).text();
    assert.match(keys, /<h1>Ключи<\/h1>/);
    assert.match(keys, /<button type="submit" class="primary">Сохранить ключ<\/button>/);
    assert.equal(keys.includes('id="new-customer"'), false);
    assert.equal(keys.includes('id="project-file"'), false);

    const created = await fetch(`${base}/customers`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Склад", characters: "Анна" }),
    });
    assert.equal(created.status, 303);
    const project = trainer.listCases()[0];
    assert.ok(project);
    const projectPage = await (await fetch(`${base}/cases/${project.id}`)).text();
    assert.match(projectPage, /<h1>Север — Склад<\/h1>/);
    assert.equal(projectPage.includes('role="tab"'), false);
    assert.match(projectPage, /<button type="button" data-open="project-file">Добавить файл<\/button>/);
    assert.match(
      projectPage,
      new RegExp(
        `<dialog id="project-file" aria-labelledby="project-file-title">[\\s\\S]*<form method="post" action="/cases/${project.id}/file" enctype="multipart/form-data">[\\s\\S]*<input name="file" type="file" required>[\\s\\S]*<select name="layer">[\\s\\S]*</form>`,
      ),
    );
    assert.equal(projectPage.includes('method="dialog"'), false);

    const listed = await (await fetch(`${base}/cases`)).text();
    assert.match(listed, /<button type="button" data-open="new-case">Ещё один проект<\/button>/);
    assert.match(
      listed,
      new RegExp(
        `<dialog id="new-case" aria-labelledby="new-case-title">[\\s\\S]*<form method="post" action="/cases">[\\s\\S]*<option value="${project.customerId}">Север</option>`,
      ),
    );

    assert.equal(
      trainer.saveKey({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }).ok,
      true,
    );
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);
    const approved = trainer.approveDossier({
      caseId: project.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "",
      crib: "",
    });
    assert.ok(approved.ok);
    if (!approved.ok) {
      return;
    }
    const layered = await (await fetch(`${base}/cases/${project.id}`)).text();
    assert.match(layered, /<button type="submit" name="layer" value="material" aria-pressed="true">Материал проекта<\/button>/);
    assert.match(layered, /<button type="submit" name="layer" value="serviceLayer"/);
    assert.match(layered, /<button type="submit" name="layer" value="crib"/);
    assert.equal(layered.includes('role="tab"'), false);
    const opened = trainer.openSession({
      caseId: project.id,
      dossierId: approved.dossier.id,
      side: "заказчик",
      character: "Анна",
      role: "аналитик",
      executorId: "владелец",
      keyId,
    });
    assert.ok(opened.ok);
    if (!opened.ok) {
      return;
    }
    const sessionPage = await (await fetch(`${base}/sessions/${opened.session.id}`)).text();
    assert.match(sessionPage, /<h1>Север — Склад<\/h1>/);
    assert.match(sessionPage, /<form id="ask" method="post" action="\/sessions\/[^"]+\/ask">[\s\S]*<textarea name="line" required>/);
    assert.match(sessionPage, /<label>Ответ\s*<textarea name="line" required>/);
    assert.match(sessionPage, /<button type="submit" class="primary">Ответить<\/button>/);
    assert.equal(sessionPage.includes(">Спросить</button>"), false);
    assert.match(sessionPage, /thinking\.textContent = voiceLabel \+ " думает"/);
    assert.match(sessionPage, /thinking\.hidden = thinkingWait === 0/);
    assert.match(sessionPage, /const optimistic = remember\("Исполнитель", text, "реплика"\);\s*field\.value = "";/);
    assert.match(sessionPage, /if \(field\.value === ""\) \{\s*field\.value = typed;/);
    assert.match(sessionPage, /const state = await reconcile\(\);\s*if \(state === "kept"\) return;/);
    assert.match(sessionPage, /<div id="live" aria-live="polite"><\/div>/);
    assert.equal(sessionPage.includes('tabindex="-1"'), false);
  } finally {
    await close(server);
  }
});

test("неизвестные страницы и действия возвращают 404 после проверок запроса", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    for (const path of ["/нет-страницы", "/cases/project/unknown", "/sessions/session/unknown"]) {
      const page = await fetch(base + path);
      assert.equal(page.status, 404, path);
      assert.equal(await page.text(), "");

      const form = await fetch(base + path, {
        method: "POST",
        headers: { origin: base },
        body: new URLSearchParams({ title: "Новый проект" }),
      });
      assert.equal(form.status, 404, path);
      assert.equal(await form.text(), "");
    }
    const outside = await fetch(`${base}/нет-страницы`, {
      method: "POST",
      headers: { origin: "https://example.test" },
      body: new URLSearchParams({ title: "Новый проект" }),
    });
    assert.equal(outside.status, 403);
    const oversized = await fetch(`${base}/нет-страницы`, {
      method: "POST",
      headers: { origin: base },
      body: "x".repeat(TEXT_BODY_LIMIT + 1),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(trainer.listCases(), []);
  } finally {
    await close(server);
  }
});

test("битый процент в адресе проекта и сессии отвечает 404", async () => {
  const trainer = start(tempDirectory());
  const saved = trainer.saveCase({ customerName: "Север", title: "Битый адрес", characters: [] });
  assert.equal(saved.ok, true);
  if (!saved.ok) {
    return;
  }
  const server = await startWeb(trainer);
  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;

    for (const path of ["/cases/%", "/cases/%zz", "/cases/%2", "/cases/%E0%A4%A"]) {
      const broken = await fetch(`${base}${path}`);
      assert.equal(broken.status, 404, path);
      await broken.text();
    }
    for (const path of ["/sessions/%", "/sessions/%zz"]) {
      const broken = await fetch(`${base}${path}`);
      assert.equal(broken.status, 404, path);
      await broken.text();
    }

    const normal = await fetch(`${base}/cases/${saved.caseRecord.id}`);
    assert.equal(normal.status, 200);
    await normal.text();
  } finally {
    await close(server);
  }
});

test("заказчик и проект заводятся без ложной ошибки, пустое досье не утверждается", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const created = await fetch(`${base}/customers`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Внедрение склада", characters: "" }),
    });
    assert.equal(created.status, 303);
    const location = created.headers.get("location") ?? "";
    assert.match(location, /^\/cases\/[^/?]+$/);
    assert.equal(location.includes("error="), false);

    const projectId = location.slice("/cases/".length);
    const project = await (await fetch(`${base}${location}`)).text();
    assert.equal(project.includes("Внедрение склада"), true);
    assert.equal(project.includes("Укажите заказчика и название проекта."), false);

    const emptyName = await fetch(`${base}/customers`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerName: "  ", title: "Пустой заказчик" }),
    });
    assert.equal(emptyName.status, 303);
    assert.equal(emptyName.headers.get("location"), "/cases?error=incomplete");
    assert.equal(trainer.listCases().length, 1);
    const errorPage = await (await fetch(`${base}/cases?error=incomplete`)).text();
    assert.equal(errorPage.includes("Укажите заказчика и название проекта."), true);

    const emptyApprove = await fetch(`${base}/cases/${projectId}/approve`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ material: "", serviceLayer: "", crib: " " }),
    });
    assert.notEqual(emptyApprove.status, 404);
    const emptyPage = await emptyApprove.text();
    assert.equal(emptyPage.includes("Пустое досье не утверждается"), true);
    assert.equal(trainer.readApprovedDossier(projectId), undefined);

    const filled = await fetch(`${base}/cases/${projectId}/approve`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ material: "Склад принимает паллеты.", serviceLayer: "", crib: "" }),
    });
    assert.equal(filled.status, 303);
    assert.equal(filled.headers.get("location"), `/cases/${projectId}`);
    assert.equal(trainer.readApprovedDossier(projectId)?.material, "Склад принимает паллеты.");
  } finally {
    await close(server);
  }
});

test("отказ сохранения по чужой причине не подписан как пустая форма", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb({
    ...trainer,
    saveCase() {
      return { ok: false as const, reason: "forbidden" as const };
    },
  });

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const refused = await fetch(`${base}/customers`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ customerName: "Север", title: "Внедрение склада" }),
    });
    assert.equal(refused.status, 303);
    assert.equal(refused.headers.get("location"), "/cases?error=forbidden");

    const page = await (await fetch(`${base}/cases?error=forbidden`)).text();
    assert.equal(page.includes("Проект создаёт владелец."), true);
    assert.equal(page.includes("Укажите заказчика и название проекта."), false);
    assert.equal(trainer.listCases().length, 0);
  } finally {
    await close(server);
  }
});

test("апостроф в тексте владельца не становится разметкой", async () => {
  const trainer = start(tempDirectory());
  const saved = trainer.saveCase({ customerName: "Север", title: "Апостроф", characters: [] });
  assert.ok(saved.ok);
  if (!saved.ok) {
    return;
  }
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Дон'т сломает разметку",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(approved.ok);

  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const page = await (await fetch(`http://127.0.0.1:${port}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(page.includes("Дон&#39;т сломает разметку"), true);
    assert.equal(page.includes("Дон'т"), false);
  } finally {
    await close(server);
  }
});

test("ответ 413 дочитывает тело, и следующая просьба идёт по тому же соединению", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });

  try {
    const { port } = server.address() as AddressInfo;
    const send = (body?: string) =>
      new Promise<{ status: number; localPort?: number }>((resolve, reject) => {
        const request = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: body === undefined ? "GET" : "POST",
            path: body === undefined ? "/" : "/cases",
            agent,
            headers:
              body === undefined
                ? {}
                : {
                    "content-type": "application/x-www-form-urlencoded",
                    "content-length": Buffer.byteLength(body),
                    origin: `http://127.0.0.1:${port}`,
                  },
          },
          (response) => {
            const localPort = response.socket?.localPort;
            response.resume();
            response.on("end", () => resolve({ status: response.statusCode ?? 0, localPort }));
          },
        );
        request.on("error", reject);
        request.end(body);
      });

    const big = `material=${"я".repeat(Math.ceil((TEXT_BODY_LIMIT * 3) / 2))}`;
    const tooBig = await send(big);
    assert.equal(tooBig.status, 413);

    const next = await send();
    assert.equal(next.status, 200);
    assert.equal(typeof tooBig.localPort, "number");
    assert.equal(next.localPort, tooBig.localPort);

    const small = await send("material=текст");
    assert.notEqual(small.status, 413);
  } finally {
    agent.destroy();
    await close(server);
  }
});

test("первый вопрос открывает только POST, GET модель не вызывает", async () => {
  let calls = 0;
  const trainer = openTrainer(tempDirectory(), {
    async *complete() {
      calls += 1;
      yield "Как принимаете паллеты?";
    },
  });
  opened.push(trainer);
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Первый вопрос", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(approved.ok);
  const session = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(session.ok);

  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const get = await fetch(`${base}/sessions/${session.session.id}/opening`);
    assert.equal(get.status, 404);
    await get.text();
    assert.equal(calls, 0);
    assert.deepEqual(trainer.readTranscript(session.session.id), []);

    const post = await fetch(`${base}/sessions/${session.session.id}/opening`, { method: "POST" });
    assert.equal(post.headers.get("content-type"), "text/event-stream; charset=utf-8");
    await post.text();
    assert.equal(calls, 1);
    assert.equal(trainer.readTranscript(session.session.id)?.filter((line) => line.kind === "вопрос").length, 1);

    const repeat = await fetch(`${base}/sessions/${session.session.id}/opening`, { method: "POST" });
    assert.equal(repeat.status, 200);
    await repeat.text();
    assert.equal(calls, 1);
    assert.equal(trainer.readTranscript(session.session.id)?.filter((line) => line.kind === "вопрос").length, 1);

    const missingPost = await fetch(`${base}/sessions/${encodeURIComponent("нет-такой-сессии")}/opening`, {
      method: "POST",
    });
    assert.equal(missingPost.status, 404);
    await missingPost.text();
    const missingGet = await fetch(`${base}/sessions/${encodeURIComponent("нет-такой-сессии")}/opening`);
    assert.equal(missingGet.status, 404);
    await missingGet.text();
    assert.equal(calls, 1);
  } finally {
    await close(server);
  }
});

test("веб открывает сессию внутренней команды и не пускает на неё голос заказчика", async () => {
  const trainer = start(tempDirectory());
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Внутренняя команда", characters: ["Анна"] });
  assert.ok(saved.ok);
  assert.ok(
    trainer.approveDossier({
      caseId: saved.caseRecord.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "Маржа подрядчика 12%.",
      crib: "",
    }).ok,
  );
  const server = await startWeb(trainer);

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };

    const page = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    assert.equal(page.includes("внутренняя команда"), true);
    assert.equal(page.includes("руководитель проекта"), true);
    assert.equal(page.includes("функциональный архитектор"), true);

    const opened = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        side: "внутренняя команда",
        character: "функциональный архитектор",
        role: "аналитик",
        keyId,
      }),
    });
    assert.equal(opened.status, 303);
    const session = trainer.listOpenSessions()[0];
    assert.ok(session);
    assert.equal(session.side, "внутренняя команда");
    assert.equal(session.character, "функциональный архитектор");
    assert.equal(new URL(opened.headers.get("location") ?? "", base).pathname, `/sessions/${session.id}`);

    const wrong = await fetch(`${base}/cases/${saved.caseRecord.id}/session`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        side: "внутренняя команда",
        character: "Анна",
        role: "разработчик",
        keyId,
      }),
    });
    assert.equal(wrong.status, 303);
    const wrongPage = await (await fetch(`${base}${wrong.headers.get("location") ?? ""}`)).text();
    assert.equal(wrongPage.includes("Выберите голос внутренней команды."), true);
    assert.equal(trainer.listOpenSessions().length, 1);
  } finally {
    await close(server);
  }
});

test("страница внутренней команды просит первый вопрос через POST", async () => {
  const calls: string[] = [];
  const trainer = openTrainer(tempDirectory(), {
    async *complete(call) {
      calls.push(call.messages[0]?.text ?? "");
      yield "Вопрос внутренней команды.";
    },
  });
  opened.push(trainer);
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  trainer.saveProfile({
    resume: "РЕЗЮМЕ-ПЕРВЫЙ-ВОПРОС",
    portfolio: "",
    cases: "",
  });
  const saved = trainer.saveCase({ customerName: "Север", title: "Первый вопрос команды", characters: ["Анна"] });
  assert.ok(saved.ok);
  assert.ok(
    trainer.writePreparation({
      caseId: saved.caseRecord.id,
      role: "аналитик",
      executorId: "владелец",
      note: "ПОДГОТОВКА-ПЕРВЫЙ-ВОПРОС",
    }).ok,
  );
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "МАТЕРИАЛ-ПЕРВОГО-ВОПРОСА",
    serviceLayer: "СЛУЖЕБНЫЙ-ПЕРВЫЙ-ВОПРОС",
    crib: "ШПАРГАЛКА-ПЕРВЫЙ-ВОПРОС",
  });
  assert.ok(approved.ok);
  const session = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "внутренняя команда",
    character: "руководитель проекта",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(session.ok);
  const sessionId = session.session.id;

  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const page = await (await fetch(`${base}/sessions/${sessionId}`)).text();
    assert.equal(page.includes("openFirst();"), true);
    assert.equal(calls.length, 0);
    assert.deepEqual(trainer.readTranscript(sessionId), []);

    const post = await fetch(`${base}/sessions/${sessionId}/opening`, { method: "POST" });
    assert.equal(post.status, 200);
    await post.text();
    assert.equal(calls.length, 1);
    const input = calls[0] ?? "";
    assert.equal(input.includes("аналитик"), true);
    assert.equal(input.includes("МАТЕРИАЛ-ПЕРВОГО-ВОПРОСА"), true);
    assert.equal(input.includes("СЛУЖЕБНЫЙ-ПЕРВЫЙ-ВОПРОС"), false);
    assert.equal(input.includes("ШПАРГАЛКА-ПЕРВЫЙ-ВОПРОС"), false);
    assert.equal(input.includes("РЕЗЮМЕ-ПЕРВЫЙ-ВОПРОС"), false);
    assert.equal(input.includes("ПОДГОТОВКА-ПЕРВЫЙ-ВОПРОС"), false);
    const questions = (trainer.readTranscript(sessionId) ?? []).filter((line) => line.kind === "вопрос");
    assert.deepEqual(
      questions.map((line) => [line.speaker, line.text]),
      [["персонаж", "Вопрос внутренней команды."]],
    );

    const again = await fetch(`${base}/sessions/${sessionId}/opening`, { method: "POST" });
    assert.equal(again.status, 200);
    await again.text();
    assert.equal(calls.length, 1);
    assert.equal(
      (trainer.readTranscript(sessionId) ?? []).filter((line) => line.kind === "вопрос").length,
      1,
    );

    const shown = await (await fetch(`${base}/sessions/${sessionId}`)).text();
    assert.equal(shown.includes("Вопрос внутренней команды."), true);
  } finally {
    await close(server);
  }
});

test("сбой персонажа оставляет реплику исполнителя и показывает её без перезагрузки", async () => {
  let calls = 0;
  const trainer = openTrainer(tempDirectory(), {
    async *complete() {
      calls += 1;
      if (calls === 1) {
        yield "Склад принимает паллеты.";
        return;
      }
      throw new ModelFailure("model");
    },
  });
  opened.push(trainer);
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Сбой реплики", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(approved.ok);
  const session = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(session.ok);

  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const ask = (line: string) =>
      fetch(`${base}/sessions/${session.session.id}/ask`, {
        method: "POST",
        headers: { ...headers, accept: "text/event-stream" },
        body: new URLSearchParams({ line }),
      });
    const transcriptOf = (page: string) => page.match(/<ol id="transcript">[\s\S]*?<\/ol>/)?.[0] ?? "";

    await (await ask("Первый вопрос")).text();
    const afterAnswer = await (await fetch(`${base}/sessions/${session.session.id}`)).text();
    const answered = transcriptOf(afterAnswer);
    assert.equal(answered.includes("Первый вопрос"), true);
    assert.equal(answered.includes("Склад принимает паллеты."), true);

    const failed = await ask("Второй вопрос");
    const failedBody = await failed.text();
    assert.equal(failedBody.includes("event: failure"), true);
    assert.equal(failedBody.includes("Склад принимает паллеты."), false);

    const stored = trainer.readTranscript(session.session.id) ?? [];
    assert.equal(
      stored.some((line) => line.text === "Второй вопрос"),
      true,
    );
    assert.equal(
      stored.some((line) => line.kind === "ответ" && line.text !== "Склад принимает паллеты."),
      false,
    );

    const afterFailure = await (await fetch(`${base}/sessions/${session.session.id}`)).text();
    const failedTranscript = transcriptOf(afterFailure);
    assert.equal(failedTranscript.includes("Второй вопрос"), true);
    assert.equal(failedTranscript.includes("Модель вернула ошибку."), false);
    assert.match(afterFailure, /if \(!response\.ok\) \{[\s\S]*?Ход не принят/);
    assert.match(afterFailure, /await refreshTranscript\(\);/);

    const before = (trainer.readTranscript(session.session.id) ?? []).length;
    await (await ask("   ")).text();
    assert.equal((trainer.readTranscript(session.session.id) ?? []).length, before);
  } finally {
    await close(server);
  }
});

test("страница различает отказ ключа, перегрузку и сбой модели", async () => {
  let calls = 0;
  const trainer = openTrainer(tempDirectory(), {
    async *complete() {
      calls += 1;
      if (calls === 1) throw new ModelFailure("model", "auth");
      if (calls === 2) throw new ModelFailure("model", "busy");
      throw new ModelFailure("model", "rejected");
    },
  });
  opened.push(trainer);
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Классы сбоев", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(approved.ok);
  const session = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(session.ok);

  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: base };
    const ask = (line: string, stream = false) =>
      fetch(`${base}/sessions/${session.session.id}/ask`, {
        method: "POST",
        redirect: stream ? "follow" : "manual",
        headers: stream ? { ...headers, accept: "text/event-stream" } : headers,
        body: new URLSearchParams({ line }),
      });

    const auth = await ask("ключ");
    assert.equal(auth.status, 303);
    const location = auth.headers.get("location") ?? "";
    assert.equal(location.includes("detail=auth"), true);
    const authPage = await (await fetch(`${base}${location}`)).text();
    assert.equal(authPage.includes("Секрет ключа не принят."), true);
    assert.equal(authPage.includes("Модель вернула ошибку."), false);

    const busy = await ask("перегрузка", true);
    const busyBody = await busy.text();
    assert.equal(busyBody.includes("Модель просит подождать"), true);
    assert.equal(busyBody.includes("Секрет ключа не принят."), false);

    const rejected = await ask("сбой", true);
    const rejectedBody = await rejected.text();
    assert.equal(rejectedBody.includes("Сбой на стороне модели."), true);
    assert.equal(rejectedBody.includes("Модель просит подождать"), false);
  } finally {
    await close(server);
  }
});

test("страница сессии показывает факты её собственного разбора", async () => {
  const reviews: string[] = [
    `Разбор этой сессии.\nХОД\n${JSON.stringify({
      gaps: ["Пробел-ВЕБ"],
      covered: [],
      watch: [],
      divergence: ["Расхождение-ВЕБ"],
      line: "Линия-ВЕБ",
      proposals: [{ layer: "material", text: "Правка-ВЕБ" }],
    })}`,
  ];
  const trainer = openTrainer(tempDirectory(), {
    async *complete() {
      yield reviews.shift() ?? "нет разбора";
    },
  });
  opened.push(trainer);
  assert.ok(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
    }).ok,
  );
  const keyId = trainer.listKeys()[0]?.id;
  assert.ok(keyId);
  const saved = trainer.saveCase({ customerName: "Север", title: "Итог разбора", characters: ["Анна"] });
  assert.ok(saved.ok);
  const approved = trainer.approveDossier({
    caseId: saved.caseRecord.id,
    material: "Склад принимает паллеты.",
    serviceLayer: "",
    crib: "",
  });
  assert.ok(approved.ok);
  const session = trainer.openSession({
    caseId: saved.caseRecord.id,
    dossierId: approved.dossier.id,
    side: "заказчик",
    character: "Анна",
    role: "аналитик",
    executorId: "владелец",
    keyId,
  });
  assert.ok(session.ok);
  const finished = await trainer.finishSession(session.session.id);
  assert.ok(finished.ok);

  const server = await startWeb(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const page = await (await fetch(`${base}/sessions/${session.session.id}`)).text();
    assert.equal(page.includes("Разбор этой сессии."), true);
    assert.equal(page.includes("Пробел-ВЕБ"), true);
    assert.equal(page.includes("Расхождение-ВЕБ"), true);
    assert.equal(page.includes("Линия-ВЕБ"), true);
    assert.equal(page.includes("Правка-ВЕБ"), true);
    assert.equal(page.includes("балл"), false);
  } finally {
    await close(server);
  }
});

test("изменение файлов требует пересборки и оставляет правки всех слоёв на странице", async () => {
  const trainer = openTrainer(tempDirectory(), {
    async *complete() {
      yield JSON.stringify({ material: "Черновик", serviceLayer: "", crib: "" });
    },
  });
  opened.push(trainer);
  assert.ok(trainer.saveKey({
    protocol: "anthropic", baseAddress: "https://api.anthropic.com", modelName: "test", secret: "test-secret",
  }).ok);
  const keyId = trainer.listKeys()[0].id;
  const project = trainer.saveCase({ customerName: "Север", title: "Склад" });
  assert.ok(project.ok);
  const caseId = project.caseRecord.id;
  const edits = { material: "Моя правка", serviceLayer: "Внутренний текст", crib: "Вопрос владельца" };
  const file = { caseId, name: "план.txt", layer: "material", extractedText: "Первый" };
  const server = await startWeb(trainer);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: Record<string, string>, stream = false) =>
      fetch(`${base}/cases/${caseId}/${path}`, {
        method: "POST", redirect: "manual", body: new URLSearchParams(body),
        headers: { origin: base, accept: stream ? "text/event-stream" : "text/html" },
      });
    async function build(stream = false) {
      const page = await (await post("draft", { keyId, ...edits }, stream)).text();
      if (stream) assert.match(page, /event: page/);
      const revision = page.match(/name="filesRevision" value="([a-f0-9]+)"/)?.[1];
      assert.ok(revision);
      return revision;
    }
    async function checkStale(filesRevision: string) {
      const response = await post("approve", { ...edits, filesRevision });
      assert.equal(response.status, 200);
      const page = await response.text();
      assert.match(page, /Файлы проекта изменились/);
      for (const [name, text] of Object.entries(edits)) {
        assert.ok(page.includes(`<textarea name="${name}">${text}</textarea>`));
      }
      assert.match(page, /Собрать черновик/);
      assert.doesNotMatch(page, /Утвердить досье/);
      assert.equal(trainer.listDossiers(caseId).length, 0);
    }

    const empty = await build();
    assert.ok(trainer.addSourceFile(file).ok);
    await checkStale(empty);
    const first = await build(true);
    assert.ok(trainer.addSourceFile({ ...file, extractedText: "Второй" }).ok);
    await checkStale(first);
    const changed = await build();
    assert.ok(trainer.deleteSourceFile({ fileId: trainer.listSourceFiles(caseId)[0].id }).ok);
    await checkStale(changed);
    assert.ok(trainer.addSourceFile(file).ok);
    const fresh = await build(true);
    assert.equal((await post("approve", { ...edits, filesRevision: fresh })).status, 303);
    assert.equal(trainer.readApprovedDossier(caseId)?.material, edits.material);

    const last = await build();
    assert.ok(trainer.deleteKey({ keyId }).ok);
    assert.ok(trainer.addSourceFile({ ...file, extractedText: "Последнее изменение" }).ok);
    const noKey = await (await post("approve", { ...edits, filesRevision: last })).text();
    assert.match(noKey, /Сначала сохраните ключ/);
    for (const text of Object.values(edits)) assert.ok(noKey.includes(text));
    assert.equal(trainer.listDossiers(caseId).length, 1);
  } finally {
    await close(server);
  }
});

test("предупреждение о поиске показывается только для неизвестного состава файлов", async () => {
  const directory = tempDirectory();
  const trainer = start(directory);
  const project = trainer.saveCase({ customerName: "Север", title: "До обновления" });
  assert.ok(project.ok);
  const caseId = project.caseRecord.id;
  const layers = { caseId, material: "Текст досье", serviceLayer: "", crib: "" };
  assert.ok(trainer.approveDossier(layers).ok);
  const database = new DatabaseSync(join(directory, "store.sqlite"));
  try {
    database.prepare("UPDATE dossiers SET files_revision = '' WHERE case_id = ?").run(caseId);
  } finally {
    database.close();
  }
  const server = await startWeb(trainer);
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/cases/${caseId}`;
    assert.match(await (await fetch(url)).text(), /только текст досье без поиска по файлам/);
    assert.ok(trainer.approveDossier(layers).ok);
    assert.doesNotMatch(await (await fetch(url)).text(), /без поиска по файлам/);
  } finally {
    await close(server);
  }
});

/** Прогоняет `showOpeningFailure` из отданной страницы на узком DOM. */
function linkedFailure(page: string, text: string): string {
  const start = page.indexOf("function showOpeningFailure");
  const end = page.indexOf("async function openFirst");
  assert.ok(start >= 0 && end > start);
  const openingBox = fakeElement();
  const document = {
    createElement: () => fakeElement(),
    createTextNode: (value: string) => ({ textContent: value, href: "", children: [] as FakeNode[] }),
  };
  const show = new Function(
    "openingBox",
    "document",
    `${page.slice(start, end)}\nreturn showOpeningFailure;`,
  )(openingBox, document) as (value: string) => void;
  show(text);
  assert.equal(openingBox.className, "error-box");
  return openingBox.children
    .map((child) => (child.href ? `<a href="${child.href}">${child.textContent}</a>` : child.textContent))
    .join("");
}

type FakeNode = {
  className: string;
  href: string;
  textContent: string;
  children: FakeNode[];
  append: (...nodes: FakeNode[]) => void;
};

function fakeElement(): FakeNode {
  const children: FakeNode[] = [];
  const node: FakeNode = {
    className: "",
    href: "",
    children,
    append(...nodes) {
      children.push(...nodes);
    },
    get textContent() {
      return children.map((child) => child.textContent).join("");
    },
    set textContent(value: string) {
      children.length = 0;
      if (value) children.push({ textContent: value, href: "", children: [], className: "", append() {} });
    },
  };
  return node;
}

test("следующий шаг ведёт ссылкой, а пустая сессия не красит завершение", async () => {
  const trainer = start(tempDirectory());
  const saved = trainer.saveCase({ customerName: "Север", title: "Склад", characters: ["Анна"] });
  assert.ok(saved.ok);
  const server = await startWeb(trainer);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const project = await (await fetch(`${base}/cases/${saved.caseRecord.id}`)).text();
    const keyStep = project.indexOf('<a class="primary" href="/keys">Сохранить ключ</a>');
    const portfolio = project.indexOf("портфолио уже отправлено");
    assert.ok(keyStep >= 0);
    assert.ok(portfolio > keyStep);
    assert.match(project, /<a href="\/keys">Сначала сохраните ключ\.<\/a>/);

    const sessions = await (await fetch(`${base}/sessions`)).text();
    assert.equal(sessions.includes("Сессий по проектам пока нет."), true);
    assert.match(sessions, new RegExp(`<a href="/cases/${saved.caseRecord.id}">Север — Склад</a>`));

    const roles = await (await fetch(`${base}/roles`)).text();
    assert.equal(/<a href="\/sessions"[^>]*aria-current/.test(roles), false);
    assert.equal(roles.includes("<strong>Сессия по роли</strong>"), true);
    assert.equal(roles.includes("Сохранить текст роли «аналитик»"), true);
    assert.equal((roles.match(/<details/g) ?? []).length, 5);
    assert.equal((roles.match(/<details open>/g) ?? []).length, 1);
    assert.match(roles, /<details open>\s*<summary>руководитель проекта<\/summary>/);

    const cases = await (await fetch(`${base}/cases`)).text();
    assert.equal(cases.includes("<h2>Новый заказчик</h2>"), false);
    assert.equal(cases.includes("<h2>Ещё один проект</h2>"), false);
    assert.match(cases, /Север — <a href="\/cases\/[^"]+">Склад<\/a>/);

    assert.ok(
      trainer.saveKey({
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      }).ok,
    );
    const keyId = trainer.listKeys()[0]?.id;
    assert.ok(keyId);
    const approved = trainer.approveDossier({
      caseId: saved.caseRecord.id,
      material: "Склад принимает паллеты.",
      serviceLayer: "",
      crib: "",
    });
    assert.ok(approved.ok);
    const opened = trainer.openSession({
      caseId: saved.caseRecord.id,
      dossierId: approved.dossier.id,
      side: "заказчик",
      character: "Анна",
      role: "аналитик",
      executorId: "владелец",
      keyId,
    });
    assert.ok(opened.ok);
    const page = await (await fetch(`${base}/sessions/${opened.session.id}`)).text();
    assert.match(page, /<button type="submit">Закончить сессию<\/button>/);
    assert.equal(page.includes('class="primary">Закончить сессию'), false);
    assert.match(page, /openingBox\.className = "error-box"/);
    assert.equal(
      linkedFailure(page, MODEL_DETAIL_TEXT.auth),
      'Секрет ключа не принят. Откройте <a href="/keys">страницу ключей</a> и запишите секрет заново.',
    );
    assert.equal(
      linkedFailure(page, "Проверьте адрес на странице ключей."),
      'Проверьте адрес на <a href="/keys">странице ключей</a>.',
    );
    assert.equal(linkedFailure(page, "Первый вопрос не открылся."), "Первый вопрос не открылся.");
    assert.match(page, /#3d4f49/);
    assert.match(page, /#c5d5ce/);
  } finally {
    await close(server);
  }
});

type RawResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};

function rawRequest(options: {
  secure?: boolean;
  port: number;
  path: string;
  method?: string;
  host?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const requestOptions = {
      hostname: "127.0.0.1",
      port: options.port,
      path: options.path,
      method: options.method ?? "GET",
      headers: {
        ...(options.host ? { host: options.host } : {}),
        ...(options.body !== undefined ? { "content-length": String(Buffer.byteLength(options.body)) } : {}),
        ...(options.headers ?? {}),
      },
    };
    const onResponse = (response: import("node:http").IncomingMessage): void => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    };
    const request = options.secure
      ? httpsRequest({ ...requestOptions, rejectUnauthorized: false }, onResponse)
      : httpRequest(requestOptions, onResponse);
    request.on("error", reject);
    request.end(options.body);
  });
}

function postForm(
  base: string,
  path: string,
  data: Record<string, string> | URLSearchParams,
  cookie?: string,
  origin?: string | null,
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (origin !== null) {
    headers.origin = origin ?? base;
  }
  if (cookie) {
    headers.cookie = cookie;
  }
  return fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams(data),
  });
}

async function loginRequest(base: string, login: string, password: string, origin?: string | null): Promise<Response> {
  return postForm(base, "/login", { login, password }, undefined, origin ?? base);
}

function cookieOf(response: Response): string {
  const raw = response.headers.get("set-cookie") ?? "";
  const first = raw.split(";")[0] ?? "";
  assert.match(first, /^entrance=/);
  return first;
}

async function loginCookie(base: string, login: string, password: string): Promise<string> {
  const response = await loginRequest(base, login, password);
  assert.equal(response.status, 303);
  return cookieOf(response);
}

async function bootstrap(base: string, login: string, password: string): Promise<Response> {
  return postForm(base, "/bootstrap", { login, password });
}

function entranceTrainer(directory = tempDirectory()) {
  const trainer = openTrainer(directory, undefined, undefined, { entrance: true });
  opened.push(trainer);
  return trainer;
}

function startEntranceServer(
  trainer: ReturnType<typeof openTrainer>,
  hostNames: string[] = ["127.0.0.1", "localhost"],
  tls?: { certPath: string; keyPath: string },
) {
  return startWeb(trainer, 0, { server: true, bindAddress: "127.0.0.1", hostNames, tls });
}

test("режим входа закрывает страницы без входа, а первый администратор заводится только с этого компьютера", async () => {
  const directory = tempDirectory();
  const trainer = entranceTrainer(directory);
  const server = await startEntranceServer(trainer, ["127.0.0.1", "localhost", "other.test"]);
  try {
    const { port, address } = server.address() as AddressInfo;
    assert.equal(address, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(`${base}/cases`)).status, 401);
    const blocked = await postForm(base, "/keys", {
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-ENTR",
    });
    assert.equal(blocked.status, 401);
    assert.equal(trainer.listKeys().length, 0);

    const loginPage = await fetch(`${base}/login`);
    assert.equal(loginPage.status, 200);
    assert.equal((await loginPage.text()).includes('action="/login"'), true);
    const bootstrapPage = await fetch(`${base}/bootstrap`);
    assert.equal(bootstrapPage.status, 200);
    assert.equal((await bootstrapPage.text()).includes('action="/bootstrap"'), true);

    const otherHost = await rawRequest({
      port,
      path: "/bootstrap",
      method: "POST",
      host: `other.test:${port}`,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: `http://other.test:${port}` },
      body: new URLSearchParams({ login: "evil", password: "evilpass1" }).toString(),
    });
    assert.equal(otherHost.status, 403);
    assert.equal(trainer.hasActingAdministrator(), false);
    assert.equal((await rawRequest({ port, path: "/bootstrap", host: `other.test:${port}` })).status, 403);

    const created = await bootstrap(base, "admin", "adminpass1");
    assert.equal(created.status, 303);
    assert.equal(created.headers.get("location"), "/login");
    assert.equal(trainer.hasActingAdministrator(), true);
    const admin = { login: "admin", role: "администратор" as const, executorId: "владелец" };
    assert.equal(trainer.listAccounts(admin)[0]?.executorId, "владелец");
    assert.equal((await bootstrap(base, "second", "secondpass")).status, 403);
    assert.equal(trainer.listAccounts(admin).length, 1);

    const wrong = await loginRequest(base, "admin", "wrongpass");
    const unknown = await loginRequest(base, "ghost", "adminpass1");
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    const wrongBody = await wrong.text();
    const unknownBody = await unknown.text();
    assert.equal(wrongBody, unknownBody);
    assert.equal(wrongBody.includes("wrongpass"), false);
    assert.equal(unknownBody.includes("adminpass1"), false);
    assert.equal(wrongBody.includes("scrypt"), false);
    assert.equal(wrong.headers.get("set-cookie"), null);
    assert.equal(unknown.headers.get("set-cookie"), null);

    const good = await loginRequest(base, "admin", "adminpass1");
    assert.equal(good.status, 303);
    assert.equal(good.headers.get("location"), "/");
    const setCookie = good.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^entrance=/);
    assert.equal(setCookie.includes("HttpOnly"), true);
    assert.equal(setCookie.includes("SameSite=Lax"), true);
    assert.equal(setCookie.includes("Path=/"), true);
    assert.equal(setCookie.includes("Secure"), false);
    const adminCookie = cookieOf(good);
    assert.equal((await fetch(base, { headers: { cookie: adminCookie } })).status, 200);

    const people = await fetch(`${base}/people`, { headers: { cookie: adminCookie } });
    assert.equal(people.status, 200);
    const peopleHtml = await people.text();
    const database = new DatabaseSync(join(directory, "store.sqlite"), { readOnly: true });
    let verifier = "";
    try {
      verifier = (
        database.prepare("SELECT secret_verifier FROM accounts WHERE login = 'admin'").get() as {
          secret_verifier: string;
        }
      ).secret_verifier;
    } finally {
      database.close();
    }
    assert.equal(peopleHtml.includes("adminpass1"), false);
    assert.equal(peopleHtml.includes(verifier), false);
    assert.equal(peopleHtml.includes("владелец"), true);

    const leaderCreated = await postForm(
      base,
      "/people",
      { login: "lead", password: "LeaderPass#1", role: "руководитель" },
      adminCookie,
    );
    assert.equal(leaderCreated.status, 303);
    const peopleAfter = await (await fetch(`${base}/people`, { headers: { cookie: adminCookie } })).text();
    assert.equal(peopleAfter.includes("lead"), true);
    assert.equal(peopleAfter.includes("LeaderPass#1"), false);

    const logout = await postForm(base, "/logout", {}, adminCookie);
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.get("location"), "/login");
    assert.equal((logout.headers.get("set-cookie") ?? "").includes("Max-Age=0"), true);
    assert.equal((await fetch(base, { headers: { cookie: adminCookie } })).status, 401);
  } finally {
    await close(server);
  }
});

test("администратор ведёт людей и ключи, руководитель не видит секрет ключа, отключённый не входит", async () => {
  const directory = tempDirectory();
  const trainer = entranceTrainer(directory);
  const server = await startEntranceServer(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await bootstrap(base, "admin", "adminpass1")).status, 303);
    const admin = { login: "admin", role: "администратор" as const, executorId: "владелец" };
    const adminCookie = await loginCookie(base, "admin", "adminpass1");

    const savedKey = await postForm(
      base,
      "/keys",
      {
        protocol: "anthropic",
        baseAddress: "https://api.anthropic.com",
        modelName: "claude-sonnet",
        secret: "sk-ant-api03-secret-WXYZ",
      },
      adminCookie,
    );
    assert.equal(savedKey.status, 303);
    const adminKeys = await (await fetch(`${base}/keys`, { headers: { cookie: adminCookie } })).text();
    assert.equal(adminKeys.includes("••••WXYZ"), true);
    assert.equal(adminKeys.includes("sk-ant-api03-secret-WXYZ"), false);
    const keyId = trainer.listKeys(admin)[0]?.id;
    assert.ok(keyId);

    assert.equal(
      (
        await postForm(
          base,
          "/people",
          { login: "lead", password: "leadpass1", role: "руководитель" },
          adminCookie,
        )
      ).status,
      303,
    );
    assert.equal(
      (
        await postForm(
          base,
          "/people",
          { login: "work", password: "workpass1", role: "исполнитель" },
          adminCookie,
        )
      ).status,
      303,
    );
    const accounts = trainer.listAccounts(admin);
    const leaderLogin = accounts.find((account) => account.login === "lead");
    const executorLogin = accounts.find((account) => account.login === "work");
    assert.ok(leaderLogin && executorLogin);
    assert.notEqual(leaderLogin.executorId, "владелец");
    assert.notEqual(executorLogin.executorId, "владелец");
    const leader = { login: "lead", role: "руководитель" as const, executorId: leaderLogin.executorId };
    const executor = { login: "work", role: "исполнитель" as const, executorId: executorLogin.executorId };

    const leaderCookie = await loginCookie(base, "lead", "leadpass1");
    const profile = await (await fetch(`${base}/profile`, { headers: { cookie: leaderCookie } })).text();
    assert.match(profile, /action="\/profile\/password"/);
    const short = await postForm(base, "/profile/password", { password: "😀😀😀😀" }, leaderCookie);
    assert.equal(short.headers.get("location"), "/profile?error=password");
    assert.equal((await loginRequest(base, "lead", "leadpass1")).status, 303);
    assert.equal((await postForm(base, "/profile/password", { password: "leadpass2" }, leaderCookie)).status, 303);
    assert.equal((await loginRequest(base, "lead", "leadpass2")).status, 303);
    assert.equal((await postForm(base, "/profile/password", { password: "leadpass1" }, leaderCookie)).status, 303);
    assert.ok(!(await (await fetch(`${base}/profile?error=password`, { headers: { cookie: leaderCookie } })).text()).includes("😀😀😀😀"));
    assert.equal((await fetch(`${base}/people/account?login=work`, { headers: { cookie: leaderCookie } })).status, 403);
    const card = await (await fetch(`${base}/people/account?login=work`, { headers: { cookie: adminCookie } })).text();
    assert.match(card, /Идентификатор исполнителя:/);
    assert.match(card, /name="login" value="work"/);
    assert.equal((await fetch(`${base}/people/account?login=unknown`, { headers: { cookie: adminCookie } })).status, 404);
    const ownCard = await (await fetch(`${base}/people/account?login=admin`, { headers: { cookie: adminCookie } })).text();
    assert.match(ownCard, /href="\/profile"/);
    assert.ok(!ownCard.includes('action="/people/account/password"'));
    const deniedRole = await postForm(base, "/people/account/role", { login: "admin", role: "исполнитель" }, adminCookie);
    assert.match(deniedRole.headers.get("location") ?? "", /error=lastAdmin/);
    assert.equal((await postForm(base, "/people/account/role", { login: "work", role: "руководитель" }, adminCookie)).status, 303);
    assert.equal(trainer.listAccounts(admin).find(account => account.login === "work")?.role, "руководитель");
    assert.equal((await postForm(base, "/people/account/role", { login: "work", role: "исполнитель" }, adminCookie)).status, 303);
    const leaderKeysPage = await fetch(`${base}/keys`, { headers: { cookie: leaderCookie } });
    assert.equal(leaderKeysPage.status, 200);
    const leaderKeysHtml = await leaderKeysPage.text();
    assert.equal(leaderKeysHtml.includes("WXYZ"), false);
    assert.equal(leaderKeysHtml.includes("sk-ant-api03-secret-WXYZ"), false);
    assert.equal(
      (
        await postForm(
          base,
          "/keys",
          {
            protocol: "anthropic",
            baseAddress: "https://api.anthropic.com",
            modelName: "второй",
            secret: "sk-ant-api03-secret-LEAD",
          },
          leaderCookie,
        )
      ).status,
      403,
    );
    assert.equal(trainer.listKeys(admin).length, 1);
    assert.equal((await fetch(`${base}/people`, { headers: { cookie: leaderCookie } })).status, 403);
    assert.equal(
      (await postForm(base, "/people", { login: "x", password: "password1", role: "исполнитель" }, leaderCookie))
        .status,
      403,
    );
    assert.equal(
      (
        await postForm(
          base,
          "/people/password",
          { login: "lead", password: "password2" },
          leaderCookie,
        )
      ).status,
      403,
    );
    assert.equal(
      (await postForm(base, "/people/disable", { login: "work" }, leaderCookie)).status,
      403,
    );

    const lastAdmin = await postForm(base, "/people/account/disable", { login: "admin" }, adminCookie);
    assert.equal(lastAdmin.status, 303);
    assert.equal(lastAdmin.headers.get("location"), "/people/account?login=admin&error=lastAdmin");
    assert.equal(trainer.listAccounts(admin).find((account) => account.login === "admin")?.state, "действует");
    assert.equal((await fetch(base, { headers: { cookie: adminCookie } })).status, 200);

    assert.equal(
      (
        await postForm(
          base,
          "/people",
          { login: "admin2", password: "admin2pass", role: "администратор" },
          adminCookie,
        )
      ).status,
      303,
    );
    const admin2 = trainer.listAccounts(admin).find((account) => account.login === "admin2");
    assert.ok(admin2);
    assert.notEqual(admin2.executorId, "владелец");
    const admin2Actor = { login: "admin2", role: "администратор" as const, executorId: admin2.executorId };
    let admin2Cookie = await loginCookie(base, "admin2", "admin2pass");
    const demoted = await postForm(base, "/people/account/role", { login: " admin2 ", role: "руководитель" }, admin2Cookie);
    assert.equal(demoted.status, 303);
    assert.equal(demoted.headers.get("location"), "/profile");
    assert.equal((await fetch(`${base}/profile`, { headers: { cookie: admin2Cookie } })).status, 200);
    assert.equal((await fetch(`${base}/people/account?login=admin2`, { headers: { cookie: admin2Cookie } })).status, 403);
    assert.equal(
      (await postForm(base, "/people/account/role", { login: "admin2", role: "администратор" }, adminCookie)).status,
      303,
    );
    const selfOff = await postForm(base, "/people/account/disable", { login: " admin2 " }, admin2Cookie);
    assert.equal(selfOff.status, 303);
    assert.equal(selfOff.headers.get("location"), "/login");
    assert.equal((selfOff.headers.get("set-cookie") ?? "").includes("Max-Age=0"), true);
    assert.equal((await fetch(base, { headers: { cookie: admin2Cookie } })).status, 401);
    assert.equal((await postForm(base, "/people/account/enable", { login: "admin2" }, adminCookie)).status, 303);
    admin2Cookie = await loginCookie(base, "admin2", "admin2pass");

    const executorCookie = await loginCookie(base, "work", "workpass1");
    assert.equal((await fetch(`${base}/people/account?login=lead`, { headers: { cookie: executorCookie } })).status, 403);
    assert.equal((await postForm(base, "/people/account/role", { login: "lead", role: "исполнитель" }, executorCookie)).status, 403);
    assert.equal((await postForm(base, "/people/disable", { login: "admin" }, admin2Cookie)).status, 303);
    assert.equal((await fetch(base, { headers: { cookie: adminCookie } })).status, 401);
    assert.equal((await loginRequest(base, "admin", "adminpass1")).status, 401);
    assert.equal((await postForm(base, "/people/disable", { login: "work" }, admin2Cookie)).status, 303);
    assert.equal((await fetch(base, { headers: { cookie: executorCookie } })).status, 401);
    assert.equal((await loginRequest(base, "work", "workpass1")).status, 401);
    assert.equal((await postForm(base, "/people/account/enable", { login: "work" }, admin2Cookie)).status, 303);
    assert.equal((await loginRequest(base, "work", "workpass1")).status, 303);
    assert.equal((await postForm(base, "/people/account/password", { login: "work", password: "workpass2" }, admin2Cookie)).status, 303);
    assert.equal((await loginRequest(base, "work", "workpass2")).status, 303);
    assert.equal((await postForm(base, "/people/account/disable", { login: "work" }, admin2Cookie)).status, 303);

    assert.equal(
      (
        await postForm(
          base,
          "/people/password",
          { login: "lead", password: "newleadpass" },
          admin2Cookie,
        )
      ).status,
      303,
    );
    assert.equal((await loginRequest(base, "lead", "leadpass1")).status, 401);
    const leaderNewCookie = await loginCookie(base, "lead", "newleadpass");
    assert.equal(
      (
        await postForm(
          base,
          "/sessions/role",
          { role: "аналитик", keyId, executorId: executor.executorId },
          leaderNewCookie,
        )
      ).status,
      303,
    );
    const openedRoleSession = trainer.listSessions(leader).at(-1);
    assert.equal(openedRoleSession?.executorId, leader.executorId);
    assert.equal(
      (
        await postForm(base, "/sessions/role", { role: "аналитик", keyId }, admin2Cookie)
      ).status,
      303,
    );
    const adminSession = trainer.listSessions(admin2Actor).at(-1);
    assert.equal(adminSession?.executorId, admin2.executorId);
  } finally {
    await close(server);
  }
});

test("все три роли открывают сессию по роли со своим идентификатором, форма его не подменяет", async () => {
  const directory = tempDirectory();
  const trainer = entranceTrainer(directory);
  const server = await startEntranceServer(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await bootstrap(base, "admin", "adminpass1")).status, 303);
    const admin = { login: "admin", role: "администратор" as const, executorId: "владелец" };
    const adminCookie = await loginCookie(base, "admin", "adminpass1");
    assert.equal(
      (
        await postForm(
          base,
          "/keys",
          {
            protocol: "anthropic",
            baseAddress: "https://api.anthropic.com",
            modelName: "claude-sonnet",
            secret: "sk-ant-api03-secret-ROLE",
          },
          adminCookie,
        )
      ).status,
      303,
    );
    const keyId = trainer.listKeys(admin)[0]?.id;
    assert.ok(keyId);
    assert.equal(
      (
        await postForm(
          base,
          "/people",
          { login: "lead", password: "leadpass1", role: "руководитель" },
          adminCookie,
        )
      ).status,
      303,
    );
    assert.equal(
      (
        await postForm(
          base,
          "/people",
          { login: "work", password: "workpass1", role: "исполнитель" },
          adminCookie,
        )
      ).status,
      303,
    );
    const accounts = trainer.listAccounts(admin);
    const leaderLogin = accounts.find((account) => account.login === "lead");
    const executorLogin = accounts.find((account) => account.login === "work");
    assert.ok(leaderLogin && executorLogin);
    assert.notEqual(leaderLogin.executorId, "владелец");
    assert.notEqual(executorLogin.executorId, "владелец");
    const adminId = "владелец";
    const leaderId = leaderLogin.executorId;
    const executorId = executorLogin.executorId;

    for (const [login, password, role, expected, cookie] of [
      ["admin", "adminpass1", "администратор", adminId, adminCookie],
      ["lead", "leadpass1", "руководитель", leaderId, await loginCookie(base, "lead", "leadpass1")],
      ["work", "workpass1", "исполнитель", executorId, await loginCookie(base, "work", "workpass1")],
    ] as const) {
      const posted = await postForm(
        base,
        "/sessions/role",
        { role: "аналитик", keyId, executorId: "чужой-идентификатор" },
        cookie,
      );
      assert.equal(posted.status, 303);
      const location = posted.headers.get("location") ?? "";
      assert.match(location, /^\/sessions\//);
      const sessionId = decodeURIComponent(location.slice("/sessions/".length));
      const actor = { login, role, executorId: expected };
      assert.equal(trainer.readSession(sessionId, actor)?.executorId, expected);
      if (login === "admin") {
        assert.equal(expected, "владелец");
      }
      if (login === "lead") {
        assert.equal(expected, leaderId);
      }
      if (login === "work") {
        assert.equal(expected, executorId);
      }
    }

    const executorCookie = await loginCookie(base, "work", "workpass1");
    assert.equal(
      (
        await postForm(
          base,
          "/profile",
          { resume: "ПРОФИЛЬ-ИСПОЛНИТЕЛЯ", portfolio: "", cases: "", executorId: leaderId },
          executorCookie,
        )
      ).status,
      303,
    );
    const executorActor = { login: "work", role: "исполнитель" as const, executorId };
    const leaderActor = { login: "lead", role: "руководитель" as const, executorId: leaderId };
    assert.equal(trainer.readProfile(executorId, executorActor)?.resume, "ПРОФИЛЬ-ИСПОЛНИТЕЛЯ");
    assert.equal(trainer.readProfile(leaderId, leaderActor)?.resume, "");
    const leaderProfile = await (await fetch(`${base}/profile`, { headers: { cookie: await loginCookie(base, "lead", "leadpass1") } })).text();
    assert.equal(leaderProfile.includes("ПРОФИЛЬ-ИСПОЛНИТЕЛЯ"), false);
  } finally {
    await close(server);
  }
});

test("руководитель ведёт проект и назначение, исполнитель проходит только назначенное", async () => {
  const directory = tempDirectory();
  const trainer = openTrainer(
    directory,
    {
      async *complete() {
        yield JSON.stringify({
          material: "ЧЕРНОВИК-АДМИНИСТРАТОРА",
          serviceLayer: "СЛУЖЕБНЫЙ-ЧЕРНОВИК",
          crib: "СПРОСИТЬ-АДМИНИСТРАТОРА",
        });
      },
    },
    undefined,
    { entrance: true },
  );
  opened.push(trainer);
  assert.ok(trainer.createFirstAdministrator({ login: "admin", password: "adminpass1" }).ok);
  const admin = { login: "admin", role: "администратор" as const, executorId: "владелец" };
  assert.equal(
    trainer.saveKey({
      protocol: "anthropic",
      baseAddress: "https://api.anthropic.com",
      modelName: "claude-sonnet",
      secret: "sk-ant-api03-secret-WXYZ",
      actor: admin,
    }).ok,
    true,
  );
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
  const leader = {
    login: "lead",
    role: "руководитель" as const,
    executorId: leaderAccount.account.executorId,
  };
  const executor = {
    login: "work",
    role: "исполнитель" as const,
    executorId: executorAccount.account.executorId,
  };
  const savedCase = trainer.saveCase({ customerName: "Север", title: "Склад", actor: leader });
  assert.ok(savedCase.ok);
  const caseId = savedCase.caseRecord.id;
  const approved = trainer.approveDossier({
    caseId,
    material: "МАТЕРИАЛ-ПРОЕКТА",
    serviceLayer: "МАРКЕР-СЛУЖЕБНОГО-СЛОЯ",
    crib: "Спросить про сроки.",
    actor: leader,
  });
  assert.ok(approved.ok);
  const dossierId = approved.dossier.id;
  assert.ok(
    trainer.addSourceFile({
      caseId,
      name: "служебный.txt",
      layer: "serviceLayer",
      extractedText: "СЛУЖЕБНЫЙ-ФАЙЛ-ПРОЕКТА",
      actor: leader,
    }).ok,
  );
  assert.ok(trainer.writePreparation({
    caseId,
    role: "аналитик",
    executorId: leader.executorId,
    note: "ПОДГОТОВКА-РУКОВОДИТЕЛЯ",
    actor: leader,
  }).ok);
  assert.ok(
    trainer.saveProfile({ resume: "ПРОФИЛЬ-РУКОВОДИТЕЛЯ", portfolio: "", cases: "", actor: leader }).ok,
  );
  assert.ok(
    trainer.saveProfile({ resume: "ПРОФИЛЬ-ИСПОЛНИТЕЛЯ", portfolio: "", cases: "", actor: executor }).ok,
  );

  const server = await startEntranceServer(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const adminCookie = await loginCookie(base, "admin", "adminpass1");
    const leaderCookie = await loginCookie(base, "lead", "leadpass1");
    const executorCookie = await loginCookie(base, "work", "workpass1");

    const createdByAdmin = await postForm(base, "/customers", { customerName: "Запад", title: "Первый" }, adminCookie);
    assert.equal(createdByAdmin.status, 303);
    const customer = trainer.listCustomers(admin).find(item => item.name === "Запад");
    assert.ok(customer);
    const first = trainer.listCases(admin).find(item => item.title === "Первый" && item.customerId === customer.id);
    assert.ok(first);
    assert.equal((await postForm(base, "/cases", { customerId: customer.id, title: "Второй" }, adminCookie)).status, 303);
    assert.ok(trainer.listCases(admin).some(item => item.title === "Второй" && item.customerId === customer.id));
    const project = await (await fetch(`${base}/cases/${caseId}`, { headers: { cookie: adminCookie } })).text();
    for (const action of ["file", "draft", "assignment"]) assert.ok(project.includes(`/cases/${caseId}/${action}`));
    const drafted = await fetch(`${base}/cases/${first.id}/draft`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: adminCookie, origin: base },
      body: new URLSearchParams({ material: "материал", serviceLayer: "слой", crib: "шпаргалка", keyId }),
    });
    const draftPage = await drafted.text();
    assert.equal(drafted.status, 200);
    assert.equal(draftPage.includes("ЧЕРНОВИК-АДМИНИСТРАТОРА"), true);
    assert.equal(draftPage.includes("Утвердить досье"), true);
    assert.equal(draftPage.includes(`/cases/${first.id}/approve`), true);
    assert.equal((await postForm(base, "/customers", { customerName: "Нет", title: "Нет" }, executorCookie)).status, 403);
    assert.equal((await postForm(base, "/cases", { customerId: customer.id, title: "Нет" }, executorCookie)).status, 403);
    const executorCases = await (await fetch(`${base}/cases`, { headers: { cookie: executorCookie } })).text();
    assert.equal(executorCases.includes("Склад"), false);
    const unassignedPage = await fetch(`${base}/cases/${caseId}`, { headers: { cookie: executorCookie } });
    assert.equal(unassignedPage.status, 404);
    assert.equal((await unassignedPage.text()).includes("МАТЕРИАЛ-ПРОЕКТА"), false);
    const refusedSession = await postForm(
      base,
      `/cases/${caseId}/session`,
      { side: "заказчик", character: "заказчик", role: "аналитик", keyId },
      executorCookie,
    );
    assert.equal(refusedSession.status, 404);
    assert.deepEqual(trainer.listSessions(executor), []);

    const assigned = await postForm(
      base,
      `/cases/${caseId}/assignment`,
      { executorId: executor.executorId, act: "assign" },
      leaderCookie,
    );
    assert.equal(assigned.status, 303);
    assert.deepEqual(trainer.listAssignments(caseId, leader), [
      { executorId: executor.executorId, caseId },
    ]);
    assert.equal(
      (
        await postForm(
          base,
          `/cases/${caseId}/assignment`,
          { executorId: executor.executorId, act: "assign" },
          adminCookie,
        )
      ).status,
      303,
    );

    assert.ok(trainer.writePreparation({
      caseId,
      role: "аналитик",
      executorId: executor.executorId,
      note: "ПОДГОТОВКА-ИСПОЛНИТЕЛЯ",
      actor: executor,
    }).ok);
    assert.ok(trainer.writePreparation({
      caseId,
      role: "аналитик",
      executorId: leader.executorId,
      note: "ПОДГОТОВКА-РУКОВОДИТЕЛЯ",
      actor: leader,
    }).ok);

    const assignedPage = await fetch(`${base}/cases/${caseId}`, { headers: { cookie: executorCookie } });
    assert.equal(assignedPage.status, 200);
    const assignedHtml = await assignedPage.text();
    assert.equal(assignedHtml.includes("МАТЕРИАЛ-ПРОЕКТА"), true);
    assert.equal(assignedHtml.includes("МАРКЕР-СЛУЖЕБНОГО-СЛОЯ"), false);
    assert.equal(assignedHtml.includes("СЛУЖЕБНЫЙ-ФАЙЛ-ПРОЕКТА"), false);
    assert.equal(assignedHtml.includes("Служебный слой"), false);
    const serviceLayerQuery = await (
      await fetch(`${base}/cases/${caseId}?layer=serviceLayer`, { headers: { cookie: executorCookie } })
    ).text();
    assert.equal(serviceLayerQuery.includes("МАРКЕР-СЛУЖЕБНОГО-СЛОЯ"), false);

    const openedSession = await postForm(
      base,
      `/cases/${caseId}/session`,
      {
        side: "заказчик",
        character: "заказчик",
        role: "аналитик",
        keyId,
        executorId: leader.executorId,
      },
      executorCookie,
    );
    assert.equal(openedSession.status, 303);
    const sessionLocation = openedSession.headers.get("location") ?? "";
    assert.match(sessionLocation, /^\/sessions\//);
    const executorSessionId = decodeURIComponent(sessionLocation.slice("/sessions/".length));
    assert.equal(trainer.readSession(executorSessionId, executor)?.executorId, executor.executorId);
    const sessionPage = await fetch(`${base}/sessions/${executorSessionId}`, { headers: { cookie: executorCookie } });
    assert.equal(sessionPage.status, 200);
    const sessionHtml = await sessionPage.text();
    assert.equal(sessionHtml.includes("МАТЕРИАЛ-ПРОЕКТА"), true);
    assert.equal(sessionHtml.includes("МАРКЕР-СЛУЖЕБНОГО-СЛОЯ"), false);

    assert.equal(
      (
        await postForm(
          base,
          `/cases/${caseId}/approve`,
          { material: "ЧУЖОЕ-ДОСЬЕ", serviceLayer: "", crib: "" },
          executorCookie,
        )
      ).status,
      403,
    );
    assert.equal(trainer.readApprovedDossier(caseId, leader)?.material, "МАТЕРИАЛ-ПРОЕКТА");
    assert.equal((await postForm(base, "/cases", { customerId: savedCase.caseRecord.customerId, title: "Чужой" }, executorCookie)).status, 403);
    assert.equal((await postForm(base, "/customers", { customerName: "Юг", title: "Касса" }, executorCookie)).status, 403);
    assert.equal((await postForm(base, "/keys", { protocol: "anthropic", baseAddress: "x", modelName: "y", secret: "z" }, executorCookie)).status, 403);
    assert.equal(
      (await postForm(base, `/cases/${caseId}/assignment`, { executorId: executor.executorId, act: "revoke" }, executorCookie)).status,
      403,
    );

    const adminOpen = await postForm(
      base,
      `/cases/${caseId}/session`,
      { side: "заказчик", character: "заказчик", role: "разработчик", keyId },
      adminCookie,
    );
    assert.equal(adminOpen.status, 303);
    const adminSessionId = decodeURIComponent((adminOpen.headers.get("location") ?? "").slice("/sessions/".length));
    assert.equal(trainer.readSession(adminSessionId, admin)?.executorId, "владелец");
    const leaderOpen = await postForm(
      base,
      `/cases/${caseId}/session`,
      { side: "заказчик", character: "заказчик", role: "технический архитектор", keyId },
      leaderCookie,
    );
    assert.equal(leaderOpen.status, 303);
    const leaderSessionId = decodeURIComponent((leaderOpen.headers.get("location") ?? "").slice("/sessions/".length));
    assert.equal(trainer.readSession(leaderSessionId, leader)?.executorId, leader.executorId);

    const foreignPage = await fetch(`${base}/sessions/${executorSessionId}`, {
      headers: { cookie: leaderCookie },
    });
    assert.equal(foreignPage.status, 404);
    assert.equal(trainer.readTranscript(executorSessionId, leader), undefined);
    assert.equal(trainer.readProfile(executor.executorId, leader), undefined);
    assert.equal(trainer.readPreparation(caseId, "аналитик", executor.executorId, leader), undefined);
    assert.deepEqual(trainer.readPreparationEntries(caseId, "аналитик", executor.executorId, leader), []);
    assert.equal(trainer.readPreparation(caseId, "аналитик", leader.executorId, leader)?.notes[0], "ПОДГОТОВКА-РУКОВОДИТЕЛЯ");
    const leaderProject = await (await fetch(`${base}/cases/${caseId}`, { headers: { cookie: leaderCookie } })).text();
    const leaderServiceLayer = await (
      await fetch(`${base}/cases/${caseId}?layer=serviceLayer`, { headers: { cookie: leaderCookie } })
    ).text();
    assert.equal(leaderServiceLayer.includes("МАРКЕР-СЛУЖЕБНОГО-СЛОЯ"), true);
    assert.equal(leaderProject.includes("ПОДГОТОВКА-ИСПОЛНИТЕЛЯ"), false);
    assert.equal(leaderProject.includes("WXYZ"), false);
    const leaderKeys = await (await fetch(`${base}/keys`, { headers: { cookie: leaderCookie } })).text();
    assert.equal(leaderKeys.includes("WXYZ"), false);
    const executorProfile = await (await fetch(`${base}/profile`, { headers: { cookie: executorCookie } })).text();
    assert.equal(executorProfile.includes("ПРОФИЛЬ-ИСПОЛНИТЕЛЯ"), true);
    assert.equal(executorProfile.includes("ПРОФИЛЬ-РУКОВОДИТЕЛЯ"), false);

    const revoked = await postForm(
      base,
      `/cases/${caseId}/assignment`,
      { executorId: executor.executorId, act: "revoke" },
      leaderCookie,
    );
    assert.equal(revoked.status, 303);
    assert.equal(trainer.readSession(executorSessionId, executor)?.status, "open");
    assert.equal(
      (await fetch(`${base}/sessions/${executorSessionId}`, { headers: { cookie: executorCookie } })).status,
      200,
    );
    const secondOpen = await postForm(
      base,
      `/cases/${caseId}/session`,
      { side: "заказчик", character: "заказчик", role: "функциональный архитектор", keyId },
      executorCookie,
    );
    assert.equal(secondOpen.status, 404);
    assert.equal(trainer.listSessions(executor).length, 1);
  } finally {
    await close(server);
  }
});

test("обычный запуск слушает только этот компьютер и не спрашивает пароль", async () => {
  const trainer = start(tempDirectory());
  const server = await startWeb(trainer);
  try {
    const { port, address } = server.address() as AddressInfo;
    assert.equal(address, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(base)).status, 200);
    assert.equal((await fetch(`${base}/login`)).status, 404);
    assert.equal(await statusWithHost(base, `evil.example:${port}`, "GET"), 403);
  } finally {
    await close(server);
  }
  const forced = await startWeb(trainer, 0, {
    server: false,
    bindAddress: "0.0.0.0",
    hostNames: ["127.0.0.1", "localhost"],
  });
  try {
    const { port, address } = forced.address() as AddressInfo;
    assert.equal(address, "127.0.0.1");
    assert.equal((await fetch(`http://127.0.0.1:${port}`)).status, 200);
  } finally {
    await close(forced);
  }
});

test("режим входа принимает только имена Host из списка, а чужой адрес привязки без TLS отвергается", async () => {
  const trainer = entranceTrainer();
  assert.ok(trainer.createFirstAdministrator({ login: "admin", password: "adminpass1" }).ok);
  const server = await startEntranceServer(trainer, ["allowed.test"]);
  try {
    const { port } = server.address() as AddressInfo;
    assert.equal((await rawRequest({ port, path: "/login", host: `127.0.0.1:${port}` })).status, 403);
    assert.equal((await rawRequest({ port, path: "/login", host: `allowed.test:${port}` })).status, 200);
    assert.equal((await rawRequest({ port, path: "/login", host: `evil.test:${port}` })).status, 403);
  } finally {
    await close(server);
  }
  await assert.rejects(
    startWeb(trainer, 0, { server: true, bindAddress: "0.0.0.0", hostNames: ["allowed.test"] }),
    /HTTPS/,
  );
  await assert.rejects(
    startWeb(trainer, 0, {
      server: true,
      bindAddress: "192.168.1.10",
      hostNames: ["allowed.test"],
      tls: { certPath: "нет-ключа" },
    }),
    /HTTPS/,
  );
  await assert.rejects(
    startWeb(trainer, 0, {
      server: true,
      bindAddress: "192.168.1.10",
      hostNames: ["127.0.0.1", "localhost"],
      tls: { certPath: "cert", keyPath: "key" },
    }),
    /Host/,
  );
  await assert.rejects(
    startWeb(trainer, 0, {
      server: true,
      bindAddress: "192.168.1.10",
      hostNames: ["[::1]"],
      tls: { certPath: "cert", keyPath: "key" },
    }),
    /Host/,
  );
  await assert.rejects(
    startWeb(trainer, 0, {
      server: true,
      bindAddress: "192.168.1.10",
      hostNames: ["localhost:4173"],
      tls: { certPath: "cert", keyPath: "key" },
    }),
    /Host/,
  );
  await assert.rejects(
    startWeb(trainer, 0, {
      server: true,
      bindAddress: "127.0.0.1",
      hostNames: ["127.0.0.1"],
      tls: { certPath: "только-сертификат" },
    }),
    /HTTPS/,
  );
  const ordinary = start(tempDirectory());
  await assert.rejects(startWeb(ordinary, 0, { server: true, bindAddress: "127.0.0.1" }), /обычного запуска/);
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("203.0.113.8"), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test("HTTPS даёт Secure cookie, проверяет схему Origin и принимает пароль", async () => {
  const directory = tempDirectory();
  const { cert, key } = selfSignedCertificate();
  const certPath = join(directory, "cert.pem");
  const keyPath = join(directory, "key.pem");
  writeFileSync(certPath, cert);
  writeFileSync(keyPath, key);
  const trainer = entranceTrainer(directory);
  assert.ok(trainer.createFirstAdministrator({ login: "admin", password: "adminpass1" }).ok);
  const server = await startEntranceServer(trainer, ["127.0.0.1", "localhost"], { certPath, keyPath });
  try {
    const { port, address } = server.address() as AddressInfo;
    assert.equal(address, "127.0.0.1");
    const body = new URLSearchParams({ login: "admin", password: "adminpass1" }).toString();
    const good = await rawRequest({
      secure: true,
      port,
      path: "/login",
      method: "POST",
      host: `127.0.0.1:${port}`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: `https://127.0.0.1:${port}`,
      },
      body,
    });
    assert.equal(good.status, 303);
    const cookies = good.headers["set-cookie"];
    const setCookie = Array.isArray(cookies) ? (cookies[0] ?? "") : (cookies ?? "");
    assert.match(setCookie, /^entrance=/);
    assert.equal(setCookie.includes("HttpOnly"), true);
    assert.equal(setCookie.includes("SameSite=Lax"), true);
    assert.equal(setCookie.includes("Path=/"), true);
    assert.equal(setCookie.includes("Secure"), true);
    const cookie = setCookie.split(";")[0] ?? "";
    const home = await rawRequest({
      secure: true,
      port,
      path: "/",
      host: `127.0.0.1:${port}`,
      headers: { cookie },
    });
    assert.equal(home.status, 200);

    const wrongScheme = await rawRequest({
      secure: true,
      port,
      path: "/login",
      method: "POST",
      host: `127.0.0.1:${port}`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: `http://127.0.0.1:${port}`,
      },
      body,
    });
    assert.equal(wrongScheme.status, 403);
    assert.equal(wrongScheme.headers["set-cookie"], undefined);
    const foreignOrigin = await rawRequest({
      secure: true,
      port,
      path: "/login",
      method: "POST",
      host: `127.0.0.1:${port}`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.test",
      },
      body,
    });
    assert.equal(foreignOrigin.status, 403);
    const otherPort = await rawRequest({
      secure: true,
      port,
      path: "/login",
      method: "POST",
      host: `127.0.0.1:${port}`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://127.0.0.1:1",
      },
      body,
    });
    assert.equal(otherPort.status, 403);
    assert.equal(otherPort.headers["set-cookie"], undefined);
    const foreignHost = await rawRequest({
      secure: true,
      port,
      path: "/login",
      method: "POST",
      host: `evil.test:${port}`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: `https://evil.test:${port}`,
      },
      body,
    });
    assert.equal(foreignHost.status, 403);

    const missingOrigin = await rawRequest({
      secure: true,
      port,
      path: "/login",
      method: "POST",
      host: `127.0.0.1:${port}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    assert.equal(missingOrigin.status, 303);
    const missingCookie = missingOrigin.headers["set-cookie"];
    assert.equal(
      (Array.isArray(missingCookie) ? (missingCookie[0] ?? "") : (missingCookie ?? "")).includes("Secure"),
      true,
    );
  } finally {
    await close(server);
  }
});


function themeTokens(html: string, theme: "light" | "dark"): Record<string, string> {
  const block =
    theme === "light"
      ? html.match(/:root, \[data-theme="light"\] \{([^}]+)\}/)?.[1]
      : html.match(/\[data-theme="dark"\] \{([^}]+)\}/)?.[1];
  assert.ok(block);
  const tokens: Record<string, string> = {};
  for (const name of ["ink", "muted", "surface", "bg", "soft", "accent", "error"]) {
    const value = block.match(new RegExp(`--${name}: (#[0-9a-fA-F]{6})`))?.[1];
    assert.ok(value);
    tokens[name] = value;
  }
  return tokens;
}

test("entrance pages share shell themes and accessible contrast", () => {
  const login = renderLogin();
  const bootstrap = renderBootstrap();
  assert.match(login, /Тренажёр \/ <strong>Вход<\/strong>/);
  assert.match(bootstrap, /Тренажёр \/ <strong>Первый администратор<\/strong>/);
  assert.equal(login.includes("<strong>Профиль</strong>"), false);
  assert.equal(bootstrap.includes("<strong>Профиль</strong>"), false);
  for (const html of [login, bootstrap]) {
    assert.match(html, /Тренажёр/);
    assert.match(html, /class="card/);
    assert.match(html, /id="theme-toggle"/);
    assert.doesNotMatch(html, /<nav aria-label="Разделы">/);
    assert.ok(!html.includes("#6555e8"));
    assert.match(html, /body \{ margin: 0; background: var\(--bg\); color: var\(--ink\);/);
    assert.match(html, /nav a \{[^}]*color: var\(--muted\)/);
    assert.match(html, /nav a\[aria-current="page"\] \{ color: var\(--accent\); background: var\(--soft\); \}/);
    assert.match(html, /button\.danger \{[^}]*color: var\(--error\);/);
    assert.match(html, /label \{[^}]*color: var\(--muted\)/);
    assert.match(html, /dialog \{[^}]*color: var\(--ink\); background: var\(--surface\);/);
    assert.match(html, /\.error \{ color: var\(--error\); \}/);
    assert.match(html, /localStorage\.getItem\("theme"\) \|\| \(matchMedia\("\(prefers-color-scheme: dark\)"\)\.matches \? "dark" : "light"\)/);
    assert.match(html, /localStorage\.setItem\("theme", theme\)/);
    assert.match(html, /let themeChoice = ""/);
    assert.match(html, /if \(!themeChoice\) document\.documentElement\.dataset\.theme = event\.matches \? "dark" : "light"/);
    assert.doesNotMatch(html, /addEventListener\("change", event => \{\s*try \{ if \(!localStorage\.getItem\("theme"\)\)/);
    for (const theme of ["light", "dark"] as const) {
      const tokens = themeTokens(html, theme);
      assert.ok(contrastRatio(tokens.ink, tokens.bg) >= 4.5);
      assert.ok(contrastRatio(tokens.ink, tokens.surface) >= 4.5);
      assert.ok(contrastRatio(tokens.muted, tokens.surface) >= 4.5);
      assert.ok(contrastRatio(tokens.muted, tokens.bg) >= 4.5);
      assert.ok(contrastRatio(tokens.accent, tokens.soft) >= 4.5);
      assert.ok(contrastRatio(tokens.error, tokens.surface) >= 4.5);
    }
  }
});

test("oversized password change leaves the old password", async () => {
  const trainer = entranceTrainer();
  const server = await startEntranceServer(trainer);
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await bootstrap(base, "admin", "adminpass1")).status, 303);
    const adminCookie = await loginCookie(base, "admin", "adminpass1");
    const longLogin = "w".repeat(80);
    assert.equal(
      (await postForm(base, "/people", { login: longLogin, password: "workpass1", role: "исполнитель" }, adminCookie))
        .status,
      303,
    );
    const huge = "a".repeat(70_000);
    assert.equal((await postForm(base, "/profile/password", { password: huge }, adminCookie)).status, 413);
    assert.equal((await loginRequest(base, "admin", "adminpass1")).status, 303);
    const fitted = "p".repeat(65_441);
    const profileBody = new URLSearchParams({ password: fitted }).toString();
    const loginBody = new URLSearchParams({ login: longLogin, password: fitted }).toString();
    assert.ok(Buffer.byteLength(profileBody) <= 64 * 1024);
    assert.ok(Buffer.byteLength(loginBody) > 64 * 1024);
    const workCookie = await loginCookie(base, longLogin, "workpass1");
    assert.equal((await postForm(base, "/profile/password", { password: fitted }, workCookie)).status, 413);
    assert.equal((await loginRequest(base, longLogin, "workpass1")).status, 303);
    assert.equal(
      (await postForm(base, "/people/account/password", { login: longLogin, password: fitted }, adminCookie)).status,
      413,
    );
    assert.equal((await loginRequest(base, longLogin, "workpass1")).status, 303);
    assert.equal(
      (await postForm(base, "/people/account/password", { login: longLogin, password: huge }, adminCookie)).status,
      413,
    );
    assert.equal((await loginRequest(base, longLogin, "workpass1")).status, 303);
    assert.equal(
      (await postForm(base, "/people/password", { login: longLogin, password: fitted }, adminCookie)).status,
      413,
    );
    assert.equal((await loginRequest(base, longLogin, "workpass1")).status, 303);
  } finally {
    await close(server);
  }
});

test("people labels role, state and executor identifier", () => {
  const actor = { login: "admin", role: "администратор" as const, executorId: "владелец" };
  const html = renderPeople([{...actor, state: "действует"}], actor);
  assert.match(html, /Роль:.*Администратор/);
  assert.match(html, /Состояние:.*Действует/);
  assert.match(html, /Идентификатор исполнителя:.*владелец/);
  assert.ok(!html.includes("администратор действует владелец"));
});

test("people list has no password change form", () => {
  const actor = { login: "admin", role: "администратор" as const, executorId: "владелец" };
  const html = renderPeople([{...actor, state: "действует"}], actor);
  assert.ok(!html.includes('action="/people/password"'));
});
