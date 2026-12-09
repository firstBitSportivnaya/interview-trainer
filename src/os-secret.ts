/**
 * Секрет ключа средствами ОС.
 * Windows пишет в хранилище свёрток DPAPI текущей учётной записи.
 * macOS пишет в хранилище только ссылку, а сам секрет кладёт в keychain.
 * Linux ADR-0007 не называет: ветка свёртки включается только флагом проверки
 * INTERVIEW_TRAINER_LINUX_SEAL и установкой не используется. Чужой свёрток секретом не становится.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const DPAPI_PREFIX = "sealed:dpapi:";
const KEYCHAIN_PREFIX = "sealed:keychain:";
const LINUX_PREFIX = "sealed:linux:";
/**
 * Флаг проверки. ADR-0007 называет только Windows и macOS:
 * установка на Linux этим путём секрет не пишет.
 */
const LINUX_FLAG = "INTERVIEW_TRAINER_LINUX_SEAL";
/**
 * Путь ключа свёртки проверки. У установки ключ один на учётную запись; проверка
 * задаёт свой, потому что файлы проверки идут параллельно: удалённый или подменённый
 * общий ключ ломает свёртку соседнего файла.
 */
const LINUX_KEY_PATH = "INTERVIEW_TRAINER_LINUX_SEAL_KEY";
const CAPACITY = 65_536;

/** Ветка Linux доступна только проверке, которая включила флаг. */
function linuxSealEnabled(): boolean {
  return process.platform === "linux" && process.env[LINUX_FLAG] === "1";
}

/** Ключ свёртки по умолчанию лежит в каталоге временных файлов учётной записи. */
function linuxKeyPath(): string {
  return process.env[LINUX_KEY_PATH] ?? join(tmpdir(), "interview-trainer-seal.key");
}

type SecretWorker = {
  worker: Worker;
  shared: SharedArrayBuffer;
  meta: Int32Array;
};

let active: SecretWorker | undefined;

function ensureWorker(): SecretWorker {
  if (active) {
    return active;
  }
  const shared = new SharedArrayBuffer(8 + CAPACITY);
  const meta = new Int32Array(shared, 0, 2);
  const spawned = new Worker(new URL("./os-secret-worker.mjs", import.meta.url), {
    workerData: shared,
    execArgv: [],
  });
  spawned.unref();
  const session: SecretWorker = { worker: spawned, shared, meta };
  const drop = () => {
    if (active?.worker === spawned) {
      active = undefined;
    }
  };
  spawned.on("error", drop);
  spawned.on("exit", drop);
  active = session;
  return session;
}

function stopWorker(): void {
  const current = active;
  active = undefined;
  if (!current) {
    return;
  }
  try {
    Atomics.store(current.meta, 0, 0);
    current.worker.postMessage({ op: "QUIT", payload: "" });
    Atomics.wait(current.meta, 0, 0, 2_000);
  } catch {
    // Процесс и так завершается: секрет в эту ошибку не попадает.
  }
  void current.worker.terminate();
}

process.once("beforeExit", stopWorker);

/** Ответ средств ОС. undefined — отказ, и этот отказ секретом не становится. */
function exchange(op: "SEAL" | "OPEN" | "DELETE", payload: string): string | undefined {
  const current = ensureWorker();
  Atomics.store(current.meta, 0, 0);
  current.worker.postMessage({ op, payload });
  Atomics.wait(current.meta, 0, 0, 30_000);
  if (active !== current || Atomics.load(current.meta, 0) !== 1) {
    stopWorker();
    throw new Error("Средства ОС не ответили.");
  }
  const length = Atomics.load(current.meta, 1);
  const text = Buffer.from(new Uint8Array(current.shared, 8, length)).toString("utf8");
  if (text.startsWith("OK ")) {
    return text.slice(3);
  }
  if (text === "ERR") {
    return undefined;
  }
  throw new Error("Средства ОС не ответили.");
}

function isMissing(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === code;
}

/** Ключ свёртки этой учётной записи. Соседний процесс не подменяет уже созданный файл. */
function linuxAccountKey(): Buffer {
  const keyPath = linuxKeyPath();
  try {
    return readFileSync(keyPath);
  } catch (error) {
    if (!isMissing(error, "ENOENT")) {
      throw error;
    }
  }
  const key = randomBytes(32);
  const temporary = `${keyPath}.${randomUUID()}`;
  writeFileSync(temporary, key, { mode: 0o600 });
  try {
    linkSync(temporary, keyPath);
  } catch (error) {
    unlinkSync(temporary);
    if (isMissing(error, "EEXIST")) {
      return readFileSync(keyPath);
    }
    throw error;
  }
  unlinkSync(temporary);
  chmodSync(keyPath, 0o600);
  return key;
}

function sealLinux(secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", linuxAccountKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return LINUX_PREFIX + Buffer.concat([iv, tag, encrypted]).toString("base64");
}

function openLinux(stored: string): string | undefined {
  try {
    const raw = Buffer.from(stored.slice(LINUX_PREFIX.length), "base64");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", linuxAccountKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

function requirePlatform(): "win32" | "darwin" {
  if (process.platform === "win32" || process.platform === "darwin") {
    return process.platform;
  }
  throw new Error("Секрет ключа шифруется только на Windows и macOS.");
}

/** Колонка хранилища уже свёрнута средствами ОС, а не лежит открытым текстом. */
export function isSealedSecret(stored: string): boolean {
  return stored.startsWith(DPAPI_PREFIX) || stored.startsWith(KEYCHAIN_PREFIX) || stored.startsWith(LINUX_PREFIX);
}

/**
 * Сворачивает секрет для записи в хранилище.
 * На macOS учётная запись keychain новая на каждый секрет: чужой каталог с тем же id ключа её не затирает.
 */
export function sealSecret(secret: string): string {
  if (linuxSealEnabled()) {
    return sealLinux(secret);
  }
  const platform = requirePlatform();
  const secretB64 = Buffer.from(secret, "utf8").toString("base64");
  if (platform === "win32") {
    const blob = exchange("SEAL", secretB64);
    if (!blob) {
      throw new Error("Средства ОС не сохранили секрет.");
    }
    return DPAPI_PREFIX + blob;
  }
  const account = randomUUID();
  const accountB64 = Buffer.from(account, "utf8").toString("base64");
  const saved = exchange("SEAL", `${accountB64} ${secretB64}`);
  if (saved === undefined) {
    throw new Error("Средства ОС не сохранили секрет.");
  }
  return KEYCHAIN_PREFIX + account;
}

/**
 * Читает секрет, свёрнутый этой учётной записью.
 * Чужой или испорченный свёрток возвращает undefined и не становится секретом.
 */
export function openSecret(stored: string): string | undefined {
  if (stored.startsWith(LINUX_PREFIX)) {
    return linuxSealEnabled() ? openLinux(stored) : undefined;
  }
  const platform = process.platform;
  if (platform === "win32" && stored.startsWith(DPAPI_PREFIX)) {
    const opened = exchange("OPEN", stored.slice(DPAPI_PREFIX.length));
    if (!opened) {
      return undefined;
    }
    return Buffer.from(opened, "base64").toString("utf8");
  }
  if (platform === "darwin" && stored.startsWith(KEYCHAIN_PREFIX)) {
    const opened = exchange("OPEN", stored.slice(KEYCHAIN_PREFIX.length));
    if (!opened) {
      return undefined;
    }
    return Buffer.from(opened, "base64").toString("utf8");
  }
  return undefined;
}

/**
 * Убирает секрет, который лежит вне хранилища.
 * macOS держит секрет в keychain, а в колонке только ссылку: без удаления item
 * секрет остаётся на машине после того, как запись убрали.
 * Windows и Linux держат свёрток в самой колонке: убрать её — и секрета нет.
 * false — средства ОС не ответили; вызывающий оставляет ссылку и повторяет.
 */
export function removeSecret(stored: string): boolean {
  if (stored === "") {
    return true;
  }
  if (!stored.startsWith(KEYCHAIN_PREFIX)) {
    return true;
  }
  if (process.platform !== "darwin") {
    return true;
  }
  try {
    return exchange("DELETE", stored.slice(KEYCHAIN_PREFIX.length)) !== undefined;
  } catch {
    return false;
  }
}
