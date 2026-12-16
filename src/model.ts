import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";

import type { Protocol } from "./trainer.ts";

/** Потолок короткой реплики. Протокол требует предел. */
export const REPLY_TOKENS = 4096;
/** Потолок разбора, отдельно от короткой реплики. */
export const REVIEW_TOKENS = 8192;
/**
 * Потолок черновика.
 * Один токен на знак вмещает DRAFT_LIMIT (64 КиБ знаков). Общий потолок реплики этого не вмещает.
 */
export const DRAFT_TOKENS = 64 * 1024;
const ANTHROPIC_VERSION = "2023-06-01";
/** Пауза между кусками, после которой вызов — сбой. Не срок всего ответа. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** Незавершённый кадр длиннее этого отбрасывается. Предел — 64 КиБ. */
const FRAME_LIMIT = 64 * 1024;
/** Сколько раз повторять просьбу подождать. 401 не повторяется. */
const BUSY_ATTEMPTS = 3;

/**
 * Класс сбоя без текста поставщика.
 * В речь и в досье попадает только этот класс, не тело ответа.
 */
export type ModelFailureDetail = "unreachable" | "proxy" | "auth" | "name" | "busy" | "large" | "rejected" | "cut";

/** Сбой вызова. Текст поставщика сюда не кладётся, чтобы он не стал речью. */
export class ModelFailure extends Error {
  readonly reason: "timeout" | "model";
  readonly detail?: ModelFailureDetail;
  /** Статус ответа, если сбой пришёл от протокола. В журнал идёт только число. */
  readonly status?: number;

  constructor(reason: "timeout" | "model", detail?: ModelFailureDetail, status?: number) {
    super(reason);
    this.name = "ModelFailure";
    this.reason = reason;
    this.detail = detail;
    this.status = status;
  }
}

/** Реплика диалога, которую порт передаёт модели. */
export type ModelMessage = {
  role: "user" | "assistant";
  text: string;
};

/** Вызов модели тем ключом, который помнит сессия. */
export type ModelCall = {
  protocol: Protocol;
  baseAddress: string;
  modelName: string;
  secret: string;
  messages: readonly ModelMessage[];
  /** Потолок вывода этого вызова. Нет поля — потолок короткой реплики. */
  maxTokens?: number;
  /** HTTP-прокси этого вызова. Нет поля — прямое соединение с базовым адресом. */
  proxyUrl?: string;
};

/**
 * Один порт к модели.
 * Проверка подставляет записанную модель. Живые адаптеры сидят за тем же портом.
 */
export type ModelPort = {
  complete(call: ModelCall, signal: AbortSignal): AsyncIterable<string>;
};

export type LiveModelOptions = {
  /** Пауза между кусками, миллисекунды. */
  timeoutMs?: number;
};

type ModelBody = {
  model: string;
  stream: true;
  messages: Array<{ role: ModelMessage["role"]; content: string }>;
  max_tokens?: number;
};

/** Кусок речи, конец протокола или обрыв по потолку длины. */
type StreamPiece = {
  text?: string;
  done?: boolean;
  truncated?: boolean;
};

/**
 * Живой порт: родной протокол Anthropic и протокол, совместимый с OpenAI.
 * Базовый адрес — корень без пути метода, например https://api.anthropic.com.
 * Куски речи отдаются по мере прихода. Таймаут и ошибка — ModelFailure, не текст.
 */
export function liveModel(options: LiveModelOptions = {}): ModelPort {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    complete(call, signal) {
      if (call.protocol !== "anthropic" && call.protocol !== "openai-compatible") {
        return rejectedProtocol();
      }
      const messages = call.messages.map((message) => ({ role: message.role, content: message.text }));
      const maxTokens = call.maxTokens ?? REPLY_TOKENS;
      if (call.protocol === "anthropic") {
        return withFailureLog(
          streamReply(
            endpoint(call.baseAddress, "/v1/messages"),
            {
              "x-api-key": call.secret,
              "anthropic-version": ANTHROPIC_VERSION,
            },
            { model: call.modelName, max_tokens: maxTokens, stream: true, messages },
            anthropicPiece,
            timeoutMs,
            signal,
            call.proxyUrl,
          ),
          call.protocol,
        );
      }
      return withFailureLog(
        streamReply(
          endpoint(call.baseAddress, "/v1/chat/completions"),
          { authorization: `Bearer ${call.secret}` },
          { model: call.modelName, max_tokens: maxTokens, stream: true, messages },
          openaiPiece,
          timeoutMs,
          signal,
          call.proxyUrl,
        ),
        call.protocol,
      );
    },
  };
}

/**
 * Строка журнала сбоя: время, протокол и что случилось.
 * Секрета, тела ответа и текста досье здесь нет — только число или класс.
 */
function failureLogLine(protocol: Protocol, failure: ModelFailure): string {
  const what =
    failure.status !== undefined
      ? `HTTP ${failure.status}`
      : failure.reason === "timeout"
        ? "timeout"
        : (failure.detail ?? "model");
  return `${new Date().toISOString()} ${protocol} ${what}`;
}

/** Одна строка в stderr на сбой вызова. Успешный вызов строку не пишет. */
async function* withFailureLog(stream: AsyncIterable<string>, protocol: Protocol): AsyncGenerator<string> {
  try {
    yield* stream;
  } catch (error) {
    if (error instanceof ModelFailure) {
      console.error(failureLogLine(protocol, error));
    }
    throw error;
  }
}

async function* rejectedProtocol(): AsyncGenerator<string> {
  throw new ModelFailure("model");
}

/** Пауза из Retry-After: секунды или дата. Нет значения — повтора нет. */
function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

/** Ждёт паузу или отмену вызова. Простой вызова паузу не обрывает: отмена не сбой. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    if (signal.aborted) {
      finish();
      return;
    }
    timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function endpoint(baseAddress: string, path: string): string {
  return `${baseAddress.trim().replace(/\/+$/, "")}${path}`;
}

/** Отмена вызывающего кода обрывает поток. Таймаут и прочий сбой становятся отказом порта. */
function failureFor(error: unknown, caller: AbortSignal, timeout: AbortSignal): ModelFailure | undefined {
  if (error instanceof ModelFailure) return error;
  if (caller.aborted && !timeout.aborted) return undefined;
  if (timeout.aborted) return new ModelFailure("timeout");
  return new ModelFailure("model");
}

/** Сбрасываемый предел тишины. activity отмечает пришедший кусок. */
function idleAbort(timeoutMs: number): { signal: AbortSignal; activity: () => void; stop: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    activity() {
      clearTimeout(timer);
      if (controller.signal.aborted) return;
      timer = setTimeout(() => controller.abort(), timeoutMs);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

async function* streamReply(
  url: string,
  headers: Record<string, string>,
  body: ModelBody,
  readPiece: (data: string) => StreamPiece,
  timeoutMs: number,
  caller: AbortSignal,
  proxyUrl?: string,
): AsyncGenerator<string> {
  const idle = idleAbort(timeoutMs);
  const signal = AbortSignal.any([caller, idle.signal]);
  try {
    let response: Response;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const payload = JSON.stringify(body);
        response = proxyUrl
          ? await proxyFetch(url, headers, payload, signal, proxyUrl)
          : await fetch(url, {
              method: "POST",
              headers: { ...headers, "content-type": "application/json" },
              body: payload,
              signal,
            });
      } catch (error) {
        const failure = failureFor(error, caller, idle.signal);
        if (failure) {
          if (failure.detail) throw failure;
          if (proxyUrl && failure.reason === "model") throw new ModelFailure("model", "proxy");
          if (failure.reason === "model" && unreachable(error)) throw new ModelFailure("model", "unreachable");
          throw failure;
        }
        return;
      }

      if (response.status !== 429 || attempt >= BUSY_ATTEMPTS) break;
      const wait = retryAfterMs(response.headers.get("retry-after"));
      if (wait === undefined) break;
      await response.body?.cancel().catch(() => undefined);
      // Пауза перед повтором — не тишина вызова: простой считается заново после неё.
      idle.stop();
      await pause(wait, caller);
      if (caller.aborted) return;
      idle.activity();
    }

    idle.activity();
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!response.ok || !response.body || !contentType.includes("text/event-stream")) {
      const detail = await failureDetail(response);
      throw new ModelFailure("model", detail, response.status);
    }

    let stopped = false;
    try {
      for await (const data of sseData(response.body, idle.activity)) {
        const piece = readPiece(data);
        if (piece.truncated) {
          if (piece.text) yield piece.text;
          throw new ModelFailure("model", "cut");
        }
        if (piece.done) return;
        if (piece.text) yield piece.text;
      }
    } catch (error) {
      if (error instanceof ModelFailure) throw error;
      const failure = failureFor(error, caller, idle.signal);
      if (failure) throw failure;
      stopped = true;
    }
    if (!stopped) throw new ModelFailure("model");
  } finally {
    idle.stop();
  }
}

/** Код сетевого сбоя. Тело ответа сюда не входит: соединения ещё не было. */
function unreachable(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_SOCKET" ||
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EAI_AGAIN" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH"
  );
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  if ("code" in error && typeof error.code === "string") return error.code;
  const cause = "cause" in error ? error.cause : undefined;
  if (cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string") return cause.code;
  return "";
}

/** Класс отказа по статусу и типу ошибки. Текст сообщения в класс не входит. */
async function failureDetail(response: Response): Promise<ModelFailureDetail> {
  let type = "";
  let message = "";
  if (response.body) {
    try {
      const raw = (await response.text()).slice(0, 4000);
      const parsed = JSON.parse(raw) as { error?: { type?: unknown; message?: unknown } };
      const error = parsed.error;
      if (error && typeof error === "object") {
        if (typeof error.type === "string") type = error.type;
        if (typeof error.message === "string") message = error.message;
      }
    } catch {
      type = "";
    }
  }
  const status = response.status;
  if (status === 401 || status === 403 || type === "authentication_error" || type === "permission_error") {
    return "auth";
  }
  if (status === 404 || type === "not_found_error") return "name";
  if (
    status === 429 ||
    status === 503 ||
    status === 529 ||
    type === "rate_limit_error" ||
    type === "overloaded_error"
  ) {
    return "busy";
  }
  if (status === 413 || type === "request_too_large" || /prompt is too long|too many tokens/i.test(message)) {
    return "large";
  }
  return "rejected";
}

function readJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    throw new ModelFailure("model");
  }
}

function anthropicPiece(data: string): StreamPiece {
  const parsed = readJson(data);
  if (!parsed || typeof parsed !== "object") return {};
  const event = parsed as {
    type?: unknown;
    error?: unknown;
    delta?: { type?: unknown; text?: unknown; stop_reason?: unknown };
  };
  if (event.type === "message_stop") return { done: true };
  if (event.type === "message_delta" && event.delta?.stop_reason === "max_tokens") return { truncated: true };
  if (event.type === "error" || event.error !== undefined) throw new ModelFailure("model");
  if (event.type !== "content_block_delta" || event.delta?.type !== "text_delta") return {};
  if (typeof event.delta.text !== "string") throw new ModelFailure("model");
  return { text: event.delta.text };
}

function openaiPiece(data: string): StreamPiece {
  if (data === "[DONE]") return { done: true };
  const parsed = readJson(data);
  if (!parsed || typeof parsed !== "object") return {};
  const event = parsed as { error?: unknown; choices?: unknown };
  if (event.error !== undefined) throw new ModelFailure("model");
  if (!Array.isArray(event.choices)) return {};
  const choice = event.choices[0];
  if (!choice || typeof choice !== "object") return {};
  const record = choice as { delta?: unknown; finish_reason?: unknown };
  const truncated = record.finish_reason === "length";
  const delta = record.delta;
  let text: string | undefined;
  if (delta && typeof delta === "object") {
    const content = (delta as { content?: unknown }).content;
    if (typeof content === "string") text = content;
    else if (content !== undefined && content !== null) throw new ModelFailure("model");
  }
  if (truncated) return { text, truncated: true };
  if (!text) return {};
  return { text };
}

/** Достаёт поле data из потока server-sent events. Неполное событие ждёт следующий кусок. */
async function* sseData(body: ReadableStream<Uint8Array>, onActivity?: () => void): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        onActivity?.();
        buffer += decoder.decode(value, { stream: !done });
      } else if (done) {
        buffer += decoder.decode();
      }
      buffer = buffer.replaceAll("\r", "");
      let splitAt = buffer.indexOf("\n\n");
      while (splitAt !== -1) {
        const raw = buffer.slice(0, splitAt);
        if (raw.length > FRAME_LIMIT) throw new ModelFailure("model");
        const data = eventData(raw);
        buffer = buffer.slice(splitAt + 2);
        if (data !== undefined) yield data;
        splitAt = buffer.indexOf("\n\n");
      }
      if (buffer.length > FRAME_LIMIT) throw new ModelFailure("model");
      if (done) {
        if (buffer.trim()) {
          const data = eventData(buffer);
          if (data !== undefined) yield data;
        }
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function eventData(raw: string): string | undefined {
  const lines = raw
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => (line.startsWith("data: ") ? line.slice(6) : line.slice(5)));
  if (lines.length === 0) return undefined;
  return lines.join("\n");
}

type ProxyHead = { status: number; headers: Headers; rest: Buffer };

/** Вызов через HTTP-прокси. Пароль в ошибку не попадает. */
function proxyFetch(
  url: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  proxyUrl: string,
): Promise<Response> {
  const target = new URL(url);
  const proxy = new URL(proxyUrl);
  const port = proxy.port === "" ? (proxy.protocol === "https:" ? 443 : 80) : Number(proxy.port);
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      const code = errorCode(error);
      const wrapped = new TypeError("proxy");
      if (code) (wrapped as { cause?: unknown }).cause = { code };
      reject(wrapped);
    };
    if (signal.aborted) {
      fail(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }));
      return;
    }
    const socket =
      proxy.protocol === "https:"
        ? connectTls({ host: proxy.hostname, port, servername: proxy.hostname })
        : connectTcp({ host: proxy.hostname, port });
    const onAbort = () => socket.destroy();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("error", fail);
    const requestHeaders = {
      ...headers,
      "content-type": "application/json",
      host: target.host,
      "content-length": String(Buffer.byteLength(body)),
    };
    if (target.protocol === "https:") {
      const host = `${target.hostname}:${target.port || 443}`;
      const tunnel = readHead(socket);
      socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n${proxyAuthorization(proxy)}\r\n`);
      tunnel
        .then((head) => {
          if (head.status !== 200) {
            socket.destroy();
            reject(new ModelFailure("model", "proxy"));
            return;
          }
          if (head.rest.length > 0) socket.unshift(head.rest);
          const secure = connectTls({ socket, servername: target.hostname });
          secure.once("error", fail);
          secure.once("secureConnect", () => {
            const responseHead = readHead(secure);
            writeHttp(secure, target, requestHeaders, body, false);
            responseHead.then((parsed) => resolve(responseFrom(secure, parsed))).catch(fail);
          });
        })
        .catch(fail);
      return;
    }
    const headPromise = readHead(socket);
    writeHttp(socket, target, requestHeaders, body, true);
    headPromise.then((head) => resolve(responseFrom(socket, head))).catch(fail);
  });
}

function proxyAuthorization(proxy: URL): string {
  if (!proxy.username && !proxy.password) return "";
  const user = decodeURIComponent(proxy.username);
  const password = decodeURIComponent(proxy.password);
  const token = Buffer.from(`${user}:${password}`).toString("base64");
  return `Proxy-Authorization: Basic ${token}\r\n`;
}

function writeHttp(socket: Socket, target: URL, headers: Record<string, string>, body: string, absolute: boolean): void {
  const path = absolute ? target.href : `${target.pathname}${target.search}`;
  const lines = [`POST ${path} HTTP/1.1`];
  for (const [name, value] of Object.entries(headers)) {
    lines.push(`${name}: ${value}`);
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n${body}`);
}

function readHead(socket: Socket): Promise<ProxyHead> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const buffered = Buffer.concat(chunks);
      const split = buffered.indexOf("\r\n\r\n");
      if (split < 0) return;
      socket.off("data", onData);
      const raw = buffered.subarray(0, split).toString("latin1");
      const [start, ...headerLines] = raw.split("\r\n");
      const status = Number(start?.split(" ")[1] ?? 0);
      const headers = new Headers();
      for (const line of headerLines) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
      }
      resolve({ status, headers, rest: buffered.subarray(split + 4) });
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("end", () => reject(new TypeError("proxy")));
  });
}

function responseFrom(socket: Socket, head: ProxyHead): Response {
  let stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (head.rest.length > 0) controller.enqueue(head.rest);
      socket.on("data", (chunk: Buffer) => controller.enqueue(chunk));
      socket.on("end", () => controller.close());
      socket.on("error", (error) => controller.error(error));
    },
    cancel() {
      socket.destroy();
    },
  });
  // Туннель отдаёт сырой HTTP. fetch сам куски не снимает: граница куска внутри JSON рвёт разбор.
  const chunked = head.headers.get("transfer-encoding")?.toLowerCase().includes("chunked") === true;
  if (chunked) {
    head.headers.delete("transfer-encoding");
    head.headers.delete("content-length");
    stream = decodeChunked(stream);
  }
  return new Response(stream, { status: head.status, headers: head.headers });
}

/** Снимает transfer-encoding: chunked. Размер куска в кадр события не попадает. */
function decodeChunked(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader();
      let pending = Buffer.alloc(0);
      const pull = async (): Promise<boolean> => {
        const next = await reader.read();
        if (next.done) return false;
        pending = Buffer.concat([pending, Buffer.from(next.value)]);
        return true;
      };
      const line = async (): Promise<string | undefined> => {
        for (;;) {
          const split = pending.indexOf("\r\n");
          if (split !== -1) {
            const text = pending.subarray(0, split).toString("latin1");
            pending = pending.subarray(split + 2);
            return text;
          }
          if (!(await pull())) return undefined;
        }
      };
      const take = async (count: number): Promise<Buffer | undefined> => {
        while (pending.length < count) {
          if (!(await pull())) return undefined;
        }
        const out = Buffer.from(pending.subarray(0, count));
        pending = pending.subarray(count);
        return out;
      };
      try {
        for (;;) {
          const sizeLine = await line();
          if (sizeLine === undefined) throw new TypeError("chunk");
          const size = Number.parseInt(sizeLine.split(";")[0]?.trim() ?? "", 16);
          if (!Number.isFinite(size) || size < 0) throw new TypeError("chunk");
          if (size === 0) break;
          const data = await take(size);
          const crlf = await take(2);
          if (!data || crlf?.toString("latin1") !== "\r\n") throw new TypeError("chunk");
          controller.enqueue(data);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
  });
}


