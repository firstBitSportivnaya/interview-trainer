import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";

import { acceptProjectFile } from "./project-file.ts";

import {
  ACCOUNT_ERROR,
  APPROVE_ERROR,
  ASSIGNMENT_ERROR,
  BOOTSTRAP_ERROR,
  CASE_ERROR,
  casePath,
  DELETE_ERROR,
  DELETED_NOTICE,
  DRAFT_ERROR,
  draftFailureText,
  FILE_ERROR,
  INTERNAL_VOICES,
  KEY_ERROR,
  LAYER_LABEL,
  MODEL_DETAIL_TEXT,
  PROXY_ERROR,
  ROLE_SESSION_ERROR,
  ROLE_TEXT_ERROR,
  renderBootstrap,
  renderCase,
  renderCases,
  renderDraft,
  renderKeys,
  renderLogin,
  renderOverview,
  renderPeople,
  renderAccount,
  renderProfilePage,
  renderReviewIndex,
  renderRoles,
  renderSession,
  renderSessionIndex,
  SESSION_ERROR,
  sessionFailureText,
  SPEECH_ERROR,
  speechFailureText,
  type CaseAction,
  type SessionAction,
  type Trainer,
} from "./web-pages.ts";

import {
  type AccountRole,
  customerVoices,
  DRAFT_LIMIT,
  type EntranceActor,
  OWNER_EXECUTOR_ID,
  type CaseRecord,
  type DossierLayerName,
  type DossierLayers,
  type SpeechEvent,
} from "./trainer.ts";

const KEY_BODY_LIMIT = 64 * 1024;
/** Байт на знак в теле формы: три байта UTF-8, каждый как `%XX`. Плюс имена полей. */
const FORM_CHAR_BYTES = 9;
const FORM_OVERHEAD = 512;
/** Тело утверждения вмещает любой черновик, который ядро согласилось показать. */
export const TEXT_BODY_LIMIT = DRAFT_LIMIT * FORM_CHAR_BYTES + FORM_OVERHEAD;
/** Файл клиента не кодируется как форма. Предел черновика к нему не применяется. */
export const FILE_BODY_LIMIT = 64 * 1024 * 1024;

/** Способ запуска установки. Решение ADR-0026: обычный запуск и режим входа. */
export type InstallationMode = {
  server?: boolean;
  bindAddress?: string;
  hostNames?: readonly string[];
  tls?: { certPath?: string; keyPath?: string };
};

type ChannelConfig = {
  entrance: boolean;
  tls: boolean;
  hostNames: readonly string[];
  listenHost: string;
};

const LOGIN_REFUSED = "Неверный логин или пароль.";

function characterLines(value: string): string[] {
  return value.split(/\r\n|\n|\r/);
}

function layersFrom(fields: URLSearchParams): DossierLayers {
  return {
    material: fields.get("material") ?? "",
    serviceLayer: fields.get("serviceLayer") ?? "",
    crib: fields.get("crib") ?? "",
  };
}

function chosenLayer(value: string | null): DossierLayerName {
  if (value === "material" || value === "serviceLayer" || value === "crib") {
    return value;
  }
  return "material";
}

function draftLines(trainer: Trainer, caseId: string, paste?: DossierLayers, actor?: EntranceActor): string {
  const files = trainer.listSourceFiles(caseId, actor);
  return (Object.entries(LAYER_LABEL) as [DossierLayerName, string][])
    .map(([layer, label]) => {
      const own = files.filter((file) => file.layer === layer);
      const pasted = (paste?.[layer] ?? "").trim().length;
      const fromFiles = own.reduce((sum, file) => sum + file.textUnits, 0);
      const names = own.length === 0 ? "файлов нет" : own.map((file) => file.name).join(", ");
      return `${label}: ${names}. Вставленный текст ${pasted} знаков, файлы ${fromFiles} знаков.`;
    })
    .join("\n");
}

function sse(response: ServerResponse, name: string, data: string): void {
  const lines = data.split("\n").map((line) => `data: ${line}`).join("\n");
  response.write(`event: ${name}\n${lines}\n\n`);
}

async function streamDraft(
  response: ServerResponse,
  trainer: Trainer,
  item: CaseRecord,
  paste: DossierLayers & { keyId: string },
  actor?: EntranceActor,
): Promise<void> {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  sse(response, "status", draftLines(trainer, item.id, paste, actor));
  sse(response, "status", "Жду ответ модели.");
  try {
    const drafted = await trainer.draftDossier(
      { caseId: item.id, ...paste, ...(actor ? { actor } : {}) },
      (received) => {
      sse(response, "progress", `Ответ модели: ${received} знаков.`);
      },
    );
    if (!drafted.ok) {
      const baseAddress = trainer.listKeys(actor).find((key) => key.id === paste.keyId)?.baseAddress;
      sse(response, "failure", draftFailureText(drafted, baseAddress));
      response.end();
      return;
    }
    sse(response, "page", renderDraft(item, drafted.draft, undefined, actor));
    response.end();
  } catch {
    if (!response.writableEnded) {
      sse(response, "failure", DRAFT_ERROR.model);
      response.end();
    }
  }
}

/**
 * Читает тело запроса и не держит в памяти больше заданного предела.
 * После превышения остаток дочитывается и выбрасывается: соединение остаётся годным,
 * иначе ответ 413 уходил бы в оборванный сокет.
 */
async function readRawBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (overflow) {
      continue;
    }
    size += buffer.length;
    if (size > limit) {
      overflow = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buffer);
  }
  if (overflow) {
    throw new Error("body too large");
  }
  return Buffer.concat(chunks);
}

type UploadedForm = {
  fields: Map<string, string>;
  filename?: string;
  bytes: Buffer;
};

/** Разбирает одну форму с файлом. Чужой разборщик не подключается. */
function parseMultipart(body: Buffer, contentType: string): UploadedForm | undefined {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary) return undefined;
  const delimiter = Buffer.from(`--${boundary}`);
  const fields = new Map<string, string>();
  let filename: string | undefined;
  let bytes = Buffer.alloc(0);
  let start = body.indexOf(delimiter);
  while (start >= 0) {
    let cursor = start + delimiter.length;
    if (body.subarray(cursor, cursor + 2).toString("utf8") === "--") break;
    if (body.subarray(cursor, cursor + 2).toString("utf8") === "\r\n") cursor += 2;
    const headerEnd = body.indexOf("\r\n\r\n", cursor);
    if (headerEnd < 0) return undefined;
    const headers = body.subarray(cursor, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    const next = body.indexOf(delimiter, dataStart);
    if (next < 0) return undefined;
    const dataEnd = body.subarray(next - 2, next).toString("utf8") === "\r\n" ? next - 2 : next;
    const data = body.subarray(dataStart, dataEnd);
    const name = /name="([^"]*)"/.exec(headers)?.[1] ?? "";
    const fileName = partFilename(headers);
    if (fileName !== undefined) {
      filename = fileName;
      bytes = Buffer.from(data);
    } else if (name) {
      fields.set(name, data.toString("utf8"));
    }
    start = next;
  }
  return { fields, filename, bytes };
}

function partFilename(headers: string): string | undefined {
  const encoded = /filename\*=UTF-8''([^;\r\n]+)/i.exec(headers)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return undefined;
    }
  }
  const quoted = /filename="([^"]*)"/.exec(headers)?.[1];
  if (quoted !== undefined) return quoted;
  return undefined;
}

/** Кладёт файл страницы через чтение проекта. Слой берётся только из поля владельца. */
async function receiveProjectFile(
  trainer: Trainer,
  response: ServerResponse,
  caseId: string,
  raw: Buffer,
  contentType: string,
  actor?: EntranceActor,
): Promise<void> {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    response.writeHead(404);
    response.end();
    return;
  }
  const form = contentType.toLowerCase().includes("multipart/form-data") ? parseMultipart(raw, contentType) : undefined;
  const name = form?.filename?.trim() ?? "";
  if (!form || !name) {
    redirect(response, `${casePath(item.id)}?fileError=incomplete`);
    return;
  }
  const saved = await acceptProjectFile(trainer, {
    caseId: item.id,
    name,
    bytes: Uint8Array.from(form.bytes),
    layer: form.fields.get("layer") ?? "",
    ...(actor ? { actor } : {}),
  });
  if (!saved.ok) {
    redirect(response, `${casePath(item.id)}?fileError=${saved.reason}`);
    return;
  }
  if (saved.ready && !saved.filed) {
    redirect(response, `${casePath(item.id)}?fileError=layer`);
    return;
  }
  redirect(response, casePath(item.id));
}

/** Заголовки страницы. Встроить её во фрейм и угадать тип содержимого нельзя. */
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
} as const;

function sendHtml(response: ServerResponse, html: string, status = 200): void {
  response.writeHead(status, PAGE_HEADERS);
  response.end(html);
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, { location });
  response.end();
}

function knownProxyError(reason: string | null): string | undefined {
  if (reason === "address" || reason === "forbidden") {
    return PROXY_ERROR[reason];
  }
  return undefined;
}

function knownKeyError(reason: string | null): string | undefined {
  if (reason === "incomplete" || reason === "protocol" || reason === "forbidden") {
    return KEY_ERROR[reason];
  }
  return undefined;
}

function knownCaseError(reason: string | null): string | undefined {
  if (reason === "incomplete" || reason === "missing" || reason === "forbidden") {
    return CASE_ERROR[reason];
  }
  return undefined;
}

function knownSpeechError(reason: string | null, detail: string | null): string | undefined {
  if (reason === "model" && detail !== null && detail in MODEL_DETAIL_TEXT) {
    return MODEL_DETAIL_TEXT[detail as keyof typeof MODEL_DETAIL_TEXT];
  }
  if (reason === "timeout" || reason === "model" || reason === "missing" || reason === "secret") {
    return SPEECH_ERROR[reason];
  }
  return undefined;
}

function knownSessionError(reason: string | null): string | undefined {
  if (
    reason === "incomplete" ||
    reason === "missing" ||
    reason === "role" ||
    reason === "side" ||
    reason === "open" ||
    reason === "assignment" ||
    reason === "character" ||
    reason === "voice"
  ) {
    return SESSION_ERROR[reason];
  }
  return undefined;
}

function knownRoleSessionError(reason: string | null): string | undefined {
  if (reason === "role" || reason === "missing" || reason === "incomplete") {
    return ROLE_SESSION_ERROR[reason];
  }
  return undefined;
}

function knownRoleTextError(reason: string | null): string | undefined {
  if (reason === "role" || reason === "forbidden") {
    return ROLE_TEXT_ERROR[reason];
  }
  return undefined;
}

function knownFileError(reason: string | null): string | undefined {
  if (reason === "size") {
    return `Файл больше ${FILE_BODY_LIMIT / (1024 * 1024)} МиБ. Страница его не принимает.`;
  }
  if (reason === "layer" || reason === "incomplete" || reason === "missing" || reason === "forbidden") {
    return FILE_ERROR[reason];
  }
  return undefined;
}

function knownAssignmentError(reason: string | null): string | undefined {
  if (reason === "incomplete" || reason === "missing" || reason === "forbidden") {
    return ASSIGNMENT_ERROR[reason];
  }
  return undefined;
}

function knownDraftError(reason: string | null): string | undefined {
  if (
    reason === "incomplete" ||
    reason === "missing" ||
    reason === "timeout" ||
    reason === "model" ||
    reason === "secret" ||
    reason === "limit" ||
    reason === "shape"
  ) {
    return DRAFT_ERROR[reason];
  }
  return undefined;
}

function knownDeleteError(reason: string | null): string | undefined {
  if (
    reason === "missing" ||
    reason === "forbidden" ||
    reason === "referenced" ||
    reason === "sessions" ||
    reason === "current" ||
    reason === "used" ||
    reason === "open" ||
    reason === "secret" ||
    reason === "confirm"
  ) {
    return DELETE_ERROR[reason];
  }
  return undefined;
}

function knownDeleted(value: string | null): string | undefined {
  return value !== null && Object.hasOwn(DELETED_NOTICE, value) ? DELETED_NOTICE[value] : undefined;
}

/** Страницу открывают только с этого компьютера, по адресу, который реально слушает сервер. */
function allowsHost(host: string | string[] | undefined, port: number): boolean {
  if (typeof host !== "string") {
    return false;
  }
  const value = host.trim().toLowerCase();
  return value === `127.0.0.1:${port}` || value === `localhost:${port}`;
}

/** Свой Origin и запрос без Origin проходят. Чужой Origin запись не делает. */
function allowsFormPost(origin: string | string[] | undefined, port: number): boolean {
  if (origin === undefined) {
    return true;
  }
  if (Array.isArray(origin)) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const originPort = url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
  return (
    url.protocol === "http:" &&
    originPort === String(port) &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  );
}

function hostNameOf(value: string): string | undefined {
  const text = value.trim().toLowerCase();
  if (!text) {
    return undefined;
  }
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    return end > 1 ? text.slice(1, end) : undefined;
  }
  const colon = text.lastIndexOf(":");
  return colon >= 0 ? text.slice(0, colon) : text;
}

function allowedHostName(hostName: string | undefined, hostNames: readonly string[]): boolean {
  if (!hostName) {
    return false;
  }
  return hostNames.some((item) => {
    const normalized = item.trim().toLowerCase();
    if (!normalized) {
      return false;
    }
    return normalized === hostName || hostNameOf(normalized) === hostName;
  });
}

/** Режим входа: Host обязан совпадать со списком имён, заданным при запуске. */
function allowsEntranceHost(host: string | string[] | undefined, hostNames: readonly string[]): boolean {
  if (typeof host !== "string") {
    return false;
  }
  return allowedHostName(hostNameOf(host), hostNames);
}

/** Свой Origin и запрос без Origin проходят. Схема и порт Origin должны совпадать с сокетом. */
function allowsEntranceFormPost(
  origin: string | string[] | undefined,
  hostNames: readonly string[],
  tls: boolean,
  port: number,
): boolean {
  if (origin === undefined) {
    return true;
  }
  if (Array.isArray(origin)) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const expected = tls ? "https:" : "http:";
  const originPort = url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
  return (
    url.protocol === expected &&
    originPort === String(port) &&
    allowedHostName(hostNameOf(url.hostname), hostNames)
  );
}

function isLoopbackHost(host: string | string[] | undefined): boolean {
  if (typeof host !== "string") {
    return false;
  }
  const name = hostNameOf(host);
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

/** Адрес сокета, а не заголовок Host. 127.0.0.0/8 и ::1 — этот компьютер. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  const normalized = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  if (normalized === "::1") {
    return true;
  }
  const parts = normalized.split(".");
  if (parts.length !== 4 || parts[0] !== "127") {
    return false;
  }
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function entranceToken(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie;
  if (!header) {
    return undefined;
  }
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "entrance") {
      const value = rest.join("=").trim();
      return value || undefined;
    }
  }
  return undefined;
}

function entranceCookie(token: string, secure: boolean): string {
  return `entrance=${token}; HttpOnly; SameSite=Lax; Path=/${secure ? "; Secure" : ""}`;
}

function clearedEntranceCookie(secure: boolean): string {
  return `entrance=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** Сегмент адреса. Битый процент — не найденная страница, а не сбой. */
function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function caseTarget(pathname: string): { id: string; action?: CaseAction } | undefined {
  const match = pathname.match(
    /^\/cases\/([^/]+)(?:\/(draft|approve|session|file|portfolio|preparation|assignment|delete|file-delete|dossier-delete))?$/,
  );
  const id = match?.[1];
  if (!id) {
    return undefined;
  }
  const action = match?.[2];
  if (
    action !== undefined &&
    action !== "draft" &&
    action !== "approve" &&
    action !== "session" &&
    action !== "file" &&
    action !== "portfolio" &&
    action !== "preparation" &&
    action !== "assignment" &&
    action !== "delete" &&
    action !== "file-delete" &&
    action !== "dossier-delete"
  ) {
    return undefined;
  }
  const decoded = decodeSegment(id);
  if (decoded === undefined) {
    return undefined;
  }
  return { id: decoded, action };
}

function sessionTarget(pathname: string): { id: string; action?: SessionAction } | undefined {
  const match = pathname.match(/^\/sessions\/([^/]+)(?:\/(opening|ask|finish))?$/);
  const id = match?.[1];
  if (!id) {
    return undefined;
  }
  const action = match?.[2];
  if (action !== undefined && action !== "opening" && action !== "ask" && action !== "finish") {
    return undefined;
  }
  const decoded = decodeSegment(id);
  if (decoded === undefined) {
    return undefined;
  }
  return { id: decoded, action };
}

function wantsStream(accept: string | string[] | undefined): boolean {
  const value = Array.isArray(accept) ? accept.join(",") : (accept ?? "");
  return value.includes("text/event-stream");
}

/** Пишет речь кусками. Отказ модели остаётся отдельным событием, не репликой. */
async function writeSpeech(
  response: ServerResponse,
  events: AsyncIterable<SpeechEvent>,
  signal: AbortSignal,
): Promise<void> {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  const iterator = events[Symbol.asyncIterator]();
  try {
    while (!signal.aborted && !response.destroyed) {
      const step = await iterator.next();
      if (step.done || signal.aborted || response.destroyed) {
        break;
      }
      const event = step.value;
      const payload =
        event.kind === "speech"
          ? `${event.text.split("\n").map((line) => `data: ${line}`).join("\n")}\n\n`
          : `event: failure\ndata: ${speechFailureText(event).replaceAll("\n", " ")}\n\n`;
      response.write(payload);
    }
    if (!signal.aborted && !response.writableEnded && !response.destroyed) {
      response.write("event: done\ndata: pause\n\n");
      response.end();
    }
  } finally {
    await iterator.return?.();
  }
}

/**
 * Отдаёт поток речи и обрывает модель, когда клиент закрыл соединение.
 * Обычное завершение соединение закрывает само и модель повторно не обрывает.
 */
async function speak(
  request: IncomingMessage,
  response: ServerResponse,
  eventsFor: (signal: AbortSignal) => AsyncIterable<SpeechEvent>,
): Promise<void> {
  const controller = new AbortController();
  const stop = (): void => {
    if (!response.writableEnded) {
      controller.abort();
    }
  };
  request.on("aborted", stop);
  response.on("close", stop);
  try {
    await writeSpeech(response, eventsFor(controller.signal), controller.signal);
  } finally {
    request.off("aborted", stop);
    response.off("close", stop);
  }
}

function refuse(request: IncomingMessage, response: ServerResponse, status: number): void {
  request.resume();
  response.writeHead(status);
  response.end();
}

function showOverview(trainer: Trainer, response: ServerResponse, _url: URL, actor?: EntranceActor): void {
  sendHtml(response, renderOverview(trainer, actor));
}

function showKeys(trainer: Trainer, response: ServerResponse, url: URL, actor?: EntranceActor): void {
  sendHtml(
    response,
    renderKeys(
      trainer.listKeys(actor),
      trainer.proxyPreview(actor),
      knownKeyError(url.searchParams.get("error")),
      knownProxyError(url.searchParams.get("proxyError")),
      knownDeleteError(url.searchParams.get("deleteError")),
      knownDeleted(url.searchParams.get("deleted")),
      actor,
    ),
  );
}

function showCases(trainer: Trainer, response: ServerResponse, url: URL, actor?: EntranceActor): void {
  sendHtml(
    response,
    renderCases(
      trainer,
      knownCaseError(url.searchParams.get("error")),
      knownDeleteError(url.searchParams.get("deleteError")),
      knownDeleted(url.searchParams.get("deleted")),
      actor,
    ),
  );
}

function showSessions(trainer: Trainer, response: ServerResponse, _url: URL, actor?: EntranceActor): void {
  sendHtml(response, renderSessionIndex(trainer, actor));
}

function showRoles(trainer: Trainer, response: ServerResponse, url: URL, actor?: EntranceActor): void {
  const saved = url.searchParams.get("roleSaved") === "1" ? "Текст роли сохранён." : undefined;
  sendHtml(
    response,
    renderRoles(
      trainer,
      knownRoleSessionError(url.searchParams.get("error")),
      knownRoleTextError(url.searchParams.get("textError")),
      saved,
      actor,
    ),
  );
}

function showReviews(trainer: Trainer, response: ServerResponse, _url: URL, actor?: EntranceActor): void {
  sendHtml(response, renderReviewIndex(trainer, actor));
}

function showProfile(trainer: Trainer, response: ServerResponse, url: URL, actor?: EntranceActor): void {
  sendHtml(response, renderProfilePage(trainer, actor, knownAccountError(url.searchParams.get("error"))));
}

function showCase(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  url: URL,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  sendHtml(
    response,
    renderCase(
      trainer,
      item,
      knownDraftError(url.searchParams.get("error")),
      undefined,
      knownSessionError(url.searchParams.get("sessionError")),
      knownFileError(url.searchParams.get("fileError")),
      knownAssignmentError(url.searchParams.get("assignmentError")),
      chosenLayer(url.searchParams.get("layer")),
      knownDeleteError(url.searchParams.get("deleteError")),
      knownDeleted(url.searchParams.get("deleted")),
      actor,
    ),
  );
}

function showSession(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  sessionId: string,
  url: URL,
  actor?: EntranceActor,
): void {
  const open = trainer.readSession(sessionId, actor);
  if (!open) {
    refuse(request, response, 404);
    return;
  }
  const key = trainer.listKeys(actor).find((item) => item.id === open.keyId);
  const message = sessionFailureText(url.searchParams.get("error"), url.searchParams.get("detail"), key?.baseAddress);
  sendHtml(
    response,
    renderSession(
      trainer,
      open,
      message,
      knownSpeechError(url.searchParams.get("speech"), url.searchParams.get("detail")),
      actor,
    ),
  );
}

function saveProxyForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const act = fields.get("act");
  if (act === "clear") {
    const cleared = trainer.clearProxy(actor ? { actor } : undefined);
    redirect(response, cleared.ok ? "/keys" : `/keys?proxyError=${cleared.reason}`);
    return;
  }
  const saved = trainer.saveProxy({
    proxyUrl: fields.get("proxyUrl") ?? "",
    ...(actor ? { actor } : {}),
  });
  redirect(response, saved.ok ? "/keys" : `/keys?proxyError=${saved.reason}`);
}

function saveKeyForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const saved = trainer.saveKey({
    protocol: fields.get("protocol") ?? "",
    baseAddress: fields.get("baseAddress") ?? "",
    modelName: fields.get("modelName") ?? "",
    secret: fields.get("secret") ?? "",
    ...(actor ? { actor } : {}),
  });
  redirect(response, saved.ok ? "/keys" : `/keys?error=${saved.reason}`);
}

function saveProfileForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const saved = trainer.saveProfile({
    resume: fields.get("resume") ?? "",
    portfolio: fields.get("portfolio") ?? "",
    cases: fields.get("cases") ?? "",
    ...(actor ? { actor } : {}),
  });
  if (!saved.ok) {
    response.writeHead(403);
    response.end();
    return;
  }
  redirect(response, "/profile");
}

function saveRoleTextForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const saved = trainer.saveRoleText({
    role: fields.get("role") ?? "",
    text: fields.get("text") ?? "",
    ...(actor ? { actor } : {}),
  });
  redirect(response, saved.ok ? "/roles?roleSaved=1" : `/roles?textError=${saved.reason}`);
}

function openRoleSessionForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const opened = trainer.openRoleSession({
    role: fields.get("role") ?? "",
    configuration: fields.get("configuration") ?? "",
    knowledgeArea: fields.get("knowledgeArea") ?? "",
    mustAsk: characterLines(fields.get("mustAsk") ?? ""),
    executorId: actor ? actor.executorId : OWNER_EXECUTOR_ID,
    keyId: fields.get("keyId") ?? "",
    ...(actor ? { actor } : {}),
  });
  redirect(
    response,
    opened.ok
      ? `/sessions/${encodeURIComponent(opened.session.id)}`
      : `/roles?error=${opened.reason}`,
  );
}

function saveCustomerForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const saved = trainer.saveCase({
    customerName: fields.get("customerName") ?? "",
    title: fields.get("title") ?? "",
    characters: characterLines(fields.get("characters") ?? ""),
    ...(actor ? { actor } : {}),
  });
  redirect(response, saved.ok ? casePath(saved.caseRecord.id) : `/cases?error=${saved.reason}`);
}

function saveCaseForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const saved = trainer.addCase({
    customerId: fields.get("customerId") ?? "",
    title: fields.get("title") ?? "",
    characters: characterLines(fields.get("characters") ?? ""),
    ...(actor ? { actor } : {}),
  });
  redirect(response, saved.ok ? casePath(saved.caseRecord.id) : `/cases?error=${saved.reason}`);
}

/** Удаление проходит только с подтверждением: форма несёт confirm=1. */
function confirmed(fields: URLSearchParams): boolean {
  return fields.get("confirm") === "1";
}

function deleteCustomerForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  if (!confirmed(fields)) {
    redirect(response, "/cases?deleteError=confirm");
    return;
  }
  const deleted = trainer.deleteCustomer({
    customerId: fields.get("customerId") ?? "",
    ...(actor ? { actor } : {}),
  });
  redirect(response, deleted.ok ? "/cases?deleted=customer" : `/cases?deleteError=${deleted.reason}`);
}

function deleteKeyForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  if (!confirmed(fields)) {
    redirect(response, "/keys?deleteError=confirm");
    return;
  }
  const deleted = trainer.deleteKey({
    keyId: fields.get("keyId") ?? "",
    ...(actor ? { actor } : {}),
  });
  if (!deleted.ok) {
    redirect(response, `/keys?deleteError=${deleted.reason}`);
    return;
  }
  redirect(response, `/keys?deleted=${deleted.removed === "secret" ? "key-secret" : "key"}`);
}

function setPortfolioForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  const sent = fields.get("sent");
  if (sent === "1" || sent === "0") {
    trainer.setPortfolioSent(item.id, sent === "1", actor);
  }
  redirect(response, casePath(item.id));
}

function saveAssignmentForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  const executorId = fields.get("executorId") ?? "";
  const act = fields.get("act");
  if (act === "assign") {
    const assigned = trainer.assignExecutor({
      executorId,
      caseId: item.id,
      ...(actor ? { actor } : {}),
    });
    redirect(
      response,
      assigned.ok ? casePath(item.id) : `${casePath(item.id)}?assignmentError=${assigned.reason}`,
    );
    return;
  }
  if (act === "revoke") {
    const revoked = trainer.revokeAssignment({
      executorId,
      caseId: item.id,
      ...(actor ? { actor } : {}),
    });
    redirect(
      response,
      revoked.ok ? casePath(item.id) : `${casePath(item.id)}?assignmentError=${revoked.reason}`,
    );
    return;
  }
  redirect(response, casePath(item.id));
}

function savePreparationForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  const entry = trainer.readPreparationEntry((fields.get("entryId") ?? "").trim(), actor);
  const act = fields.get("act");
  const expectedExecutor = actor ? actor.executorId : "владелец";
  if (entry && entry.caseId === item.id && entry.executorId === expectedExecutor) {
    if (act === "dismiss") {
      trainer.dismissPreparation(entry.id, actor);
    }
    if (act === "accept") {
      const accepted = trainer.acceptProposal(entry.id, actor);
      if (!accepted.ok) {
        refuse(request, response, accepted.reason === "forbidden" ? 403 : 404);
        return;
      }
    }
  }
  redirect(response, casePath(item.id));
}

function deleteCaseForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  if (!confirmed(fields)) {
    redirect(response, `${casePath(item.id)}?deleteError=confirm`);
    return;
  }
  const deleted = trainer.deleteCase({ caseId: item.id, ...(actor ? { actor } : {}) });
  if (deleted.ok) {
    redirect(response, "/cases?deleted=project");
    return;
  }
  redirect(
    response,
    deleted.reason === "missing"
      ? "/cases?deleteError=missing"
      : `${casePath(item.id)}?deleteError=${deleted.reason}`,
  );
}

function deleteFileForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  if (!confirmed(fields)) {
    redirect(response, `${casePath(item.id)}?deleteError=confirm`);
    return;
  }
  const fileId = fields.get("fileId") ?? "";
  if (!trainer.listSourceFiles(item.id, actor).some((file) => file.id === fileId)) {
    redirect(response, `${casePath(item.id)}?deleteError=missing`);
    return;
  }
  const deleted = trainer.deleteSourceFile({ fileId, ...(actor ? { actor } : {}) });
  redirect(
    response,
    deleted.ok ? `${casePath(item.id)}?deleted=file` : `${casePath(item.id)}?deleteError=${deleted.reason}`,
  );
}

function deleteDossierForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  if (!confirmed(fields)) {
    redirect(response, `${casePath(item.id)}?deleteError=confirm`);
    return;
  }
  const dossierId = fields.get("dossierId") ?? "";
  if (!trainer.listDossiers(item.id, actor).some((dossier) => dossier.id === dossierId)) {
    redirect(response, `${casePath(item.id)}?deleteError=missing`);
    return;
  }
  const deleted = trainer.deleteDossier({ dossierId, ...(actor ? { actor } : {}) });
  redirect(
    response,
    deleted.ok ? `${casePath(item.id)}?deleted=dossier` : `${casePath(item.id)}?deleteError=${deleted.reason}`,
  );
}

async function draftDossierForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): Promise<void> {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  const paste = { ...layersFrom(fields), keyId: fields.get("keyId") ?? "" };
  if (wantsStream(request.headers.accept)) {
    await streamDraft(response, trainer, item, paste, actor);
    return;
  }
  const drafted = await trainer.draftDossier({ caseId: item.id, ...paste, ...(actor ? { actor } : {}) });
  if (!drafted.ok) {
    const baseAddress = trainer.listKeys(actor).find((key) => key.id === paste.keyId)?.baseAddress;
    sendHtml(response, renderCase(trainer, item, draftFailureText(drafted, baseAddress), paste, undefined, undefined, undefined, "material", undefined, undefined, actor));
    return;
  }
  sendHtml(response, renderDraft(item, drafted.draft, undefined, actor));
}

function approveDossierForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  if (!item) {
    refuse(request, response, 404);
    return;
  }
  const layers = layersFrom(fields);
  const filesRevision = fields.get("filesRevision") ?? undefined;
  const approved = trainer.approveDossier({
    caseId: item.id,
    ...layers,
    filesRevision: filesRevision ?? (trainer.listSourceFiles(item.id, actor).length ? "" : undefined),
    ...(actor ? { actor } : {}),
  });
  if (!approved.ok) {
    if (approved.reason === "missing") {
      refuse(request, response, 404);
      return;
    }
    if (approved.reason === "filesChanged") {
      const message = "Файлы проекта изменились. Правки сохранены в полях ниже. Соберите черновик заново и проверьте его перед утверждением.";
      sendHtml(response, renderCase(trainer, item, message, { ...layers, keyId: "" }, undefined, undefined, undefined, "material", undefined, undefined, actor));
      return;
    }
    sendHtml(response, renderDraft(item, { ...layers, filesRevision }, APPROVE_ERROR[approved.reason], actor));
    return;
  }
  redirect(response, casePath(item.id));
}

function openSessionForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  caseId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): void {
  const item = trainer.readCase(caseId, actor);
  const dossier = item ? trainer.readApprovedDossier(item.id, actor) : undefined;
  if (!item || !dossier) {
    refuse(request, response, 404);
    return;
  }
  const side = (fields.get("side") ?? "").trim();
  if (side !== "заказчик" && side !== "внутренняя команда") {
    redirect(response, `${casePath(item.id)}?sessionError=side`);
    return;
  }
  const character = (fields.get("character") ?? "").trim();
  const voices: readonly string[] = side === "заказчик" ? customerVoices(item.characters) : INTERNAL_VOICES;
  if (!voices.includes(character)) {
    redirect(response, `${casePath(item.id)}?sessionError=${side === "заказчик" ? "character" : "voice"}`);
    return;
  }
  const opened = trainer.openSession({
    caseId: item.id,
    dossierId: dossier.id,
    side,
    character,
    role: fields.get("role") ?? "",
    executorId: actor ? actor.executorId : OWNER_EXECUTOR_ID,
    keyId: fields.get("keyId") ?? "",
    ...(actor ? { actor } : {}),
  });
  redirect(response, opened.ok ? `/sessions/${encodeURIComponent(opened.session.id)}` : `${casePath(item.id)}?sessionError=${opened.reason}`);
}

async function startOpeningQuestion(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  sessionId: string,
  _fields: URLSearchParams,
  actor?: EntranceActor,
): Promise<void> {
  const open = trainer.readSession(sessionId, actor);
  if (!open) {
    refuse(request, response, 404);
    return;
  }
  await speak(request, response, (signal) => trainer.openingQuestion(open.id, signal, actor));
}

async function finishSessionForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  sessionId: string,
  _fields: URLSearchParams,
  actor?: EntranceActor,
): Promise<void> {
  const current = trainer.readSession(sessionId, actor);
  if (!current) {
    refuse(request, response, 404);
    return;
  }
  const finished = await trainer.finishSession(current.id, actor);
  const detail = !finished.ok && finished.reason === "model" && finished.detail ? `&detail=${finished.detail}` : "";
  redirect(
    response,
    finished.ok || finished.reason === "finished"
      ? `/sessions/${encodeURIComponent(current.id)}`
      : `/sessions/${encodeURIComponent(current.id)}?error=${finished.reason}${detail}`,
  );
}

async function replyForm(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  sessionId: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
): Promise<void> {
  const open = trainer.readSession(sessionId, actor);
  if (!open) {
    refuse(request, response, 404);
    return;
  }
  const line = fields.get("line") ?? "";
  if (wantsStream(request.headers.accept)) {
    await speak(request, response, (signal) => trainer.reply(open.id, line, signal, actor));
    return;
  }
  let failureReason: "timeout" | "model" | "missing" | "secret" | undefined;
  let failureDetail: string | undefined;
  for await (const event of trainer.reply(open.id, line, undefined, actor)) {
    if (event.kind === "failure") {
      failureReason = event.reason;
      failureDetail = event.detail;
    }
  }
  const query = failureReason
    ? `?speech=${failureReason}${failureDetail ? `&detail=${failureDetail}` : ""}`
    : "";
  redirect(response, `/sessions/${encodeURIComponent(open.id)}${query}`);
}

function knownAccountError(reason: string | null): string | undefined {
  return reason !== null && Object.hasOwn(ACCOUNT_ERROR, reason)
    ? ACCOUNT_ERROR[reason as keyof typeof ACCOUNT_ERROR]
    : undefined;
}

function knownBootstrapError(reason: string | null): string | undefined {
  return reason !== null && Object.hasOwn(BOOTSTRAP_ERROR, reason)
    ? BOOTSTRAP_ERROR[reason as keyof typeof BOOTSTRAP_ERROR]
    : undefined;
}

function showPeople(
  trainer: Trainer,
  response: ServerResponse,
  url: URL,
  actor: EntranceActor,
): void {
  sendHtml(
    response,
    renderPeople(trainer.listAccounts(actor), actor, knownAccountError(url.searchParams.get("error")) ?? knownBootstrapError(url.searchParams.get("error"))),
  );
}

function redirectPeople(response: ServerResponse, reason?: string): void {
  redirect(response, reason ? `/people?error=${reason}` : "/people");
}

function savePersonForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor: EntranceActor,
): void {
  const created = trainer.createAccount({
    actor,
    login: fields.get("login") ?? "",
    password: fields.get("password") ?? "",
    role: fields.get("role") ?? "",
  });
  redirectPeople(response, created.ok ? undefined : created.reason);
}

function changePasswordForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor: EntranceActor,
): void {
  const changed = trainer.changePassword({
    actor,
    login: fields.get("login") ?? "",
    password: fields.get("password") ?? "",
  });
  redirectPeople(response, changed.ok ? undefined : changed.reason);
}

function disableAccountForm(
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor: EntranceActor,
): void {
  const disabled = trainer.disableAccount({ actor, login: fields.get("login") ?? "" });
  redirectPeople(response, disabled.ok ? undefined : disabled.reason);
}

function showLogin(response: ServerResponse): void {
  sendHtml(response, renderLogin());
}

async function handleLogin(
  request: IncomingMessage,
  response: ServerResponse,
  trainer: Trainer,
  config: ChannelConfig,
): Promise<void> {
  let raw: Buffer;
  try {
    raw = await readRawBody(request, KEY_BODY_LIMIT);
  } catch {
    response.writeHead(413);
    response.end();
    return;
  }
  const fields = new URLSearchParams(raw.toString("utf8"));
  const opened = trainer.openEntrance({
    login: fields.get("login") ?? "",
    password: fields.get("password") ?? "",
  });
  if (!opened.ok) {
    sendHtml(response, renderLogin(LOGIN_REFUSED), 401);
    return;
  }
  response.writeHead(303, {
    location: "/",
    "set-cookie": entranceCookie(opened.token, config.tls),
  });
  response.end();
}

function showBootstrap(request: IncomingMessage, response: ServerResponse, trainer: Trainer): void {
  if (!isLoopbackHost(request.headers.host) || trainer.hasActingAdministrator()) {
    refuse(request, response, 403);
    return;
  }
  sendHtml(response, renderBootstrap());
}

async function handleBootstrap(
  request: IncomingMessage,
  response: ServerResponse,
  trainer: Trainer,
): Promise<void> {
  if (!isLoopbackHost(request.headers.host) || trainer.hasActingAdministrator()) {
    refuse(request, response, 403);
    return;
  }
  let raw: Buffer;
  try {
    raw = await readRawBody(request, KEY_BODY_LIMIT);
  } catch {
    response.writeHead(413);
    response.end();
    return;
  }
  const fields = new URLSearchParams(raw.toString("utf8"));
  const created = trainer.createFirstAdministrator({
    login: fields.get("login") ?? "",
    password: fields.get("password") ?? "",
  });
  if (!created.ok) {
    sendHtml(response, renderBootstrap(BOOTSTRAP_ERROR[created.reason]), 400);
    return;
  }
  response.writeHead(303, { location: "/login" });
  response.end();
}

type PageHandler = (trainer: Trainer, response: ServerResponse, url: URL, actor?: EntranceActor) => void;

const pages = new Map<string, PageHandler>([
  ["/", showOverview],
  ["/keys", showKeys],
  ["/cases", showCases],
  ["/sessions", showSessions],
  ["/roles", showRoles],
  ["/reviews", showReviews],
  ["/profile", showProfile],
]);

function handleGet(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  actor: EntranceActor | undefined,
  config: ChannelConfig,
): void {
  if (config.entrance && url.pathname === "/people/account") {
    if (!actor || actor.role !== "администратор") return refuse(request, response, 403);
    const account = trainer.listAccounts(actor).find(item => item.login === url.searchParams.get("login"));
    if (!account) return refuse(request, response, 404);
    return sendHtml(response, renderAccount(account, actor, knownAccountError(url.searchParams.get("error"))));
  }
  if (config.entrance && url.pathname === "/people") {
    if (!actor || actor.role !== "администратор") {
      return refuse(request, response, 403);
    }
    return showPeople(trainer, response, url, actor);
  }
  const page = pages.get(url.pathname);
  if (page) {
    return page(trainer, response, url, actor);
  }
  const target = caseTarget(url.pathname);
  if (target && target.action === undefined) {
    return showCase(trainer, request, response, target.id, url, actor);
  }
  const session = sessionTarget(url.pathname);
  if (session && session.action === undefined) {
    return showSession(trainer, request, response, session.id, url, actor);
  }
  refuse(request, response, 404);
}

type FormHandler = (
  trainer: Trainer,
  response: ServerResponse,
  fields: URLSearchParams,
  actor?: EntranceActor,
) => void;

const forms = new Map<string, FormHandler>([
  ["/proxy", saveProxyForm],
  ["/keys", saveKeyForm],
  ["/keys/delete", deleteKeyForm],
  ["/profile", saveProfileForm],
  ["/customers", saveCustomerForm],
  ["/customers/delete", deleteCustomerForm],
  ["/cases", saveCaseForm],
  ["/roles", saveRoleTextForm],
  ["/sessions/role", openRoleSessionForm],
]);

type ScopedFormHandler = (
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  id: string,
  fields: URLSearchParams,
  actor?: EntranceActor,
) => void | Promise<void>;

const caseForms: Record<Exclude<CaseAction, "file">, ScopedFormHandler> = {
  portfolio: setPortfolioForm,
  assignment: saveAssignmentForm,
  preparation: savePreparationForm,
  draft: draftDossierForm,
  approve: approveDossierForm,
  session: openSessionForm,
  delete: deleteCaseForm,
  "file-delete": deleteFileForm,
  "dossier-delete": deleteDossierForm,
};

const sessionForms: Record<SessionAction, ScopedFormHandler> = {
  opening: startOpeningQuestion,
  finish: finishSessionForm,
  ask: replyForm,
};

const ALL_ACCOUNT_ROLES: readonly AccountRole[] = ["администратор", "руководитель", "исполнитель"];
const ADMIN_ONLY: readonly AccountRole[] = ["администратор"];
const LEADER_ONLY: readonly AccountRole[] = ["администратор", "руководитель"];

function postAllowedRoles(pathname: string, target: ReturnType<typeof caseTarget>): readonly AccountRole[] | undefined {
  if (
    pathname === "/proxy" ||
    pathname === "/keys" ||
    pathname === "/keys/delete" ||
    pathname === "/roles" ||
    pathname === "/people" ||
    pathname.startsWith("/people/account/") ||
    pathname === "/people/password" ||
    pathname === "/people/disable"
  ) {
    return ADMIN_ONLY;
  }
  if (pathname === "/profile" || pathname === "/profile/password" || pathname === "/sessions/role") {
    return ALL_ACCOUNT_ROLES;
  }
  if (pathname === "/customers" || pathname === "/customers/delete" || pathname === "/cases") {
    return LEADER_ONLY;
  }
  if (target?.action) {
    if (
      target.action === "portfolio" ||
      target.action === "assignment" ||
      target.action === "draft" ||
      target.action === "approve" ||
      target.action === "delete" ||
      target.action === "file" ||
      target.action === "file-delete" ||
      target.action === "dossier-delete"
    ) {
      return LEADER_ONLY;
    }
    if (target.action === "preparation" || target.action === "session") {
      return ALL_ACCOUNT_ROLES;
    }
    return undefined;
  }
  const session = sessionTarget(pathname);
  if (session?.action) {
    return ALL_ACCOUNT_ROLES;
  }
  return undefined;
}

async function handlePost(
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  actor: EntranceActor | undefined,
  config: ChannelConfig,
): Promise<void> {
  const target = caseTarget(pathname);
  if (config.entrance) {
    const allowed = postAllowedRoles(pathname, target);
    if (!allowed || !actor || !allowed.includes(actor.role)) {
      return refuse(request, response, 403);
    }
  }
  const limit =
    target?.action === "file"
      ? FILE_BODY_LIMIT
      : pathname === "/keys" ||
          pathname === "/keys/delete" ||
          pathname === "/people" ||
          pathname === "/people/password" ||
          pathname === "/people/disable" ||
          pathname === "/people/account/password" ||
          pathname === "/profile/password"
        ? KEY_BODY_LIMIT
        : TEXT_BODY_LIMIT;
  let raw: Buffer;
  try {
    raw = await readRawBody(request, limit);
  } catch {
    if (target?.action === "file") {
      redirect(response, `${casePath(target.id)}?fileError=size`);
      return;
    }
    response.writeHead(413);
    response.end();
    return;
  }

  if (target?.action === "file") {
    return receiveProjectFile(trainer, response, target.id, raw, request.headers["content-type"] ?? "", actor);
  }
  const fields = new URLSearchParams(raw.toString("utf8"));

  if (config.entrance && actor) {
    if (pathname === "/profile/password" || pathname === "/people/account/password" || pathname === "/people/password") {
      const login = pathname === "/profile/password" ? actor.login : (fields.get("login") ?? "").trim();
      const encoded = new URLSearchParams({ login, password: fields.get("password") ?? "" }).toString();
      if (Buffer.byteLength(encoded) > KEY_BODY_LIMIT) {
        response.writeHead(413); response.end(); return;
      }
    }
    if (["/people/account/role", "/people/account/password", "/people/account/disable", "/people/account/enable"].includes(pathname)) {
      const login = (fields.get("login") ?? "").trim();
      const result = pathname.endsWith("/role") ? trainer.changeRole({ actor, login, role: fields.get("role") ?? "" })
        : pathname.endsWith("/password") ? trainer.changePassword({ actor, login, password: fields.get("password") ?? "" })
        : pathname.endsWith("/disable") ? trainer.disableAccount({ actor, login }) : trainer.enableAccount({ actor, login });
      if (result.ok && login === actor.login) {
        if (pathname.endsWith("/disable")) {
          const token = entranceToken(request);
          if (token) trainer.endEntrance(token);
          response.writeHead(303, { location: "/login", "set-cookie": clearedEntranceCookie(config.tls) });
          response.end(); return;
        }
        if (pathname.endsWith("/role") && fields.get("role") !== "администратор") return redirect(response, "/profile");
      }
      return redirect(response, `/people/account?login=${encodeURIComponent(login)}${result.ok ? "" : `&error=${result.reason}`}`);
    }
    if (pathname === "/profile/password") {
      const changed = trainer.changePassword({ actor, login: actor.login, password: fields.get("password") ?? "" });
      return redirect(response, changed.ok ? "/profile" : `/profile?error=${changed.reason}`);
    }
    if (pathname === "/people") {
      return savePersonForm(trainer, response, fields, actor);
    }
    if (pathname === "/people/password") {
      return changePasswordForm(trainer, response, fields, actor);
    }
    if (pathname === "/people/disable") {
      return disableAccountForm(trainer, response, fields, actor);
    }
  }
  const form = forms.get(pathname);
  if (form) {
    return form(trainer, response, fields, actor);
  }
  if (target?.action) {
    return caseForms[target.action](trainer, request, response, target.id, fields, actor);
  }
  const session = sessionTarget(pathname);
  if (session?.action) {
    return sessionForms[session.action](trainer, request, response, session.id, fields, actor);
  }
  refuse(request, response, 404);
}

/** Проверяет адрес установки и направляет запрос на страницу или действие формы. */
async function handle(
  server: Server,
  trainer: Trainer,
  request: IncomingMessage,
  response: ServerResponse,
  config: ChannelConfig,
): Promise<void> {
  const address = server.address();
  const listenPort = address && typeof address === "object" ? address.port : undefined;
  if (listenPort === undefined) {
    return refuse(request, response, 403);
  }
  if (!config.entrance) {
    if (!allowsHost(request.headers.host, listenPort)) {
      return refuse(request, response, 403);
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET") {
      return handleGet(trainer, request, response, url, undefined, config);
    }
    if (request.method !== "POST") {
      return refuse(request, response, 404);
    }
    if (!allowsFormPost(request.headers.origin, listenPort)) {
      return refuse(request, response, 403);
    }
    return handlePost(trainer, request, response, url.pathname, undefined, config);
  }

  if (!allowsEntranceHost(request.headers.host, config.hostNames)) {
    return refuse(request, response, 403);
  }
  if (request.method === "POST" && !allowsEntranceFormPost(request.headers.origin, config.hostNames, config.tls, listenPort)) {
    return refuse(request, response, 403);
  }
  const url = new URL(request.url ?? "/", config.tls ? "https://127.0.0.1" : "http://127.0.0.1");

  if (url.pathname === "/login") {
    if (request.method === "GET") {
      return showLogin(response);
    }
    if (request.method === "POST") {
      return handleLogin(request, response, trainer, config);
    }
    return refuse(request, response, 404);
  }
  if (url.pathname === "/bootstrap") {
    if (!isLoopbackAddress(request.socket?.remoteAddress) || !isLoopbackHost(request.headers.host)) {
      return refuse(request, response, 403);
    }
    if (request.method === "GET") {
      return showBootstrap(request, response, trainer);
    }
    if (request.method === "POST") {
      return handleBootstrap(request, response, trainer);
    }
    return refuse(request, response, 404);
  }

  const token = entranceToken(request);
  const actor = token ? trainer.resumeEntrance(token) : undefined;
  if (!actor) {
    return refuse(request, response, 401);
  }
  if (url.pathname === "/logout") {
    if (request.method !== "POST") {
      return refuse(request, response, 404);
    }
    if (token) {
      trainer.endEntrance(token);
    }
    response.writeHead(303, {
      location: "/login",
      "set-cookie": clearedEntranceCookie(config.tls),
    });
    response.end();
    return;
  }
  if (request.method === "GET") {
    return handleGet(trainer, request, response, url, actor, config);
  }
  if (request.method !== "POST") {
    return refuse(request, response, 404);
  }
  return handlePost(trainer, request, response, url.pathname, actor, config);
}

/**
 * Веб-адаптер ядра.
 * Обычный запуск слушает только 127.0.0.1 и не проверяет пароль.
 * Режим входа проверяет субъекта и принимает Host и Origin только из списка имён.
 * Открывает сессию стороны заказчика и отдаёт речь модели потоком.
 */
export function startWeb(trainer: Trainer, port = 0, mode?: InstallationMode): Promise<Server> {
  return listen(trainer, port, mode);
}

/** Слушает сокет. Отказ до listen — отказ обещания, а не синхронный бросок. */
function remoteHostNamed(hostNames: readonly string[]): boolean {
  return hostNames.some((item) => {
    const raw = item.trim().toLowerCase();
    if (!raw) {
      return false;
    }
    const name = hostNameOf(raw);
    const loopback = (value: string | undefined): boolean =>
      value === "127.0.0.1" || value === "localhost" || value === "::1";
    return !loopback(raw) && !loopback(name);
  });
}

async function listen(trainer: Trainer, port: number, mode?: InstallationMode): Promise<Server> {
  const entrance = mode !== undefined && mode.server !== false;
  if (entrance && !trainer.inEntranceMode()) {
    throw new Error("Режим входа нельзя слушать ядром обычного запуска.");
  }
  const bindAddress = entrance ? (mode?.bindAddress?.trim() || "127.0.0.1") : "127.0.0.1";
  const certPath = entrance ? (mode?.tls?.certPath?.trim() || undefined) : undefined;
  const keyPath = entrance ? (mode?.tls?.keyPath?.trim() || undefined) : undefined;
  const certSet = Boolean(certPath);
  const keySet = Boolean(keyPath);
  if (entrance && certSet !== keySet) {
    throw new Error("Режим входа принимает сертификат и ключ канала только вместе: чужой адрес слушает только HTTPS.");
  }
  const hasTls = certSet && keySet;
  const loopback = bindAddress === "127.0.0.1" || bindAddress === "::1" || bindAddress === "localhost";
  if (entrance && !loopback && !hasTls) {
    throw new Error("Режим входа слушает не этот компьютер только по HTTPS: задайте сертификат и ключ канала.");
  }
  const hostNames = entrance
    ? mode?.hostNames && mode.hostNames.length > 0
      ? mode.hostNames
      : loopback
        ? ["127.0.0.1", "localhost"]
        : []
    : [];
  if (entrance && !loopback && !remoteHostNamed(hostNames)) {
    throw new Error("Режим входа на чужом адресе требует имя Host не с этого компьютера.");
  }
  const config: ChannelConfig = { entrance, tls: hasTls, hostNames, listenHost: bindAddress };
  let server: Server;
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    handle(server, trainer, request, response, config).catch(() => {
      if (response.headersSent || response.writableEnded) {
        response.destroy();
        return;
      }
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end("Не удалось записать.");
    });
  };
  if (hasTls) {
    const cert = readFileSync(certPath!);
    const key = readFileSync(keyPath!);
    server = createHttpsServer({ cert, key }, handler);
  } else {
    server = createServer(handler);
  }

  return await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindAddress, () => resolve(server));
  });
}
