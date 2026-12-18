import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

import { isSealedSecret, openSecret, sealSecret } from "./os-secret.ts";
import {
  ACCOUNT_ROLES,
  ACCOUNT_STATES,
  isProtocol,
  OWNER_EXECUTOR_ID,
  PERFORMER_ROLES,
  type Protocol,
  SIDES,
} from "./trainer-domain.ts";

export type StoredKey = {
  id: string;
  protocol: Protocol;
  baseAddress: string;
  modelName: string;
  secret: string;
};

export type Row = Record<string, SQLOutputValue>;

const PLAINTEXT_VACUUM = "plaintext-vacuum";
const LEGACY_KEYS = "keys.json";
/** Снимок keys.json, уже снятый с пути, куда пишет прежний процесс. */
const LEGACY_STAGING = "keys.json.migrating";
const STORE_FILE = "store.sqlite";
/** Текущая версия формы хранилища. Растёт вместе с шагом в списке `STORE_MIGRATIONS`. */
export const STORE_VERSION = 11;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_NOTADB = 26;

/** Собирает список SQL-литералов для CHECK. Значения каталога кавычек не содержат. */
function sqlTextList(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
}

/**
 * Текст роли и ход подготовки сессии по роли.
 * Ход по роли не связан с проектом: ключ — исполнитель, роль и уточнение.
 */
function roleTablesSql(roles: string): string {
  return `
    CREATE TABLE IF NOT EXISTS role_texts (
      role TEXT PRIMARY KEY CHECK (role IN (${roles})),
      body TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS role_preparation_notes (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN (${roles})),
      executor_id TEXT NOT NULL,
      configuration TEXT NOT NULL DEFAULT '',
      knowledge_area TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS role_preparation_notes_key
      ON role_preparation_notes(role, executor_id, configuration, knowledge_area);

    CREATE TABLE IF NOT EXISTS role_preparation_entries (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN (${roles})),
      executor_id TEXT NOT NULL,
      configuration TEXT NOT NULL DEFAULT '',
      knowledge_area TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK (kind IN ('gap', 'watch', 'divergence', 'line')),
      body TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'closed'))
    ) STRICT;

    CREATE INDEX IF NOT EXISTS role_preparation_entries_key
      ON role_preparation_entries(role, executor_id, configuration, knowledge_area);
  `;
}

/** Учётные записи и входы режима входа. Сверки пароля и знака входа на страницу не отдаются. */
function accountTablesSql(): string {
  return `
    CREATE TABLE IF NOT EXISTS accounts (
      login TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN (${sqlTextList(ACCOUNT_ROLES)})),
      state TEXT NOT NULL CHECK (state IN (${sqlTextList(ACCOUNT_STATES)})),
      secret_verifier TEXT NOT NULL,
      executor_id TEXT NOT NULL UNIQUE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS entrances (
      account_login TEXT NOT NULL REFERENCES accounts(login),
      token_verifier TEXT PRIMARY KEY,
      ended TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS entrances_account
      ON entrances(account_login);
  `;
}

/** Схема хранилища. Повторный запуск не трогает уже записанные строки. */
function schemaSql(): string {
  const roles = sqlTextList(PERFORMER_ROLES);
  const sides = sqlTextList(SIDES);
  return `
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id),
      title TEXT NOT NULL,
      portfolio_sent INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE TABLE IF NOT EXISTS case_characters (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      name TEXT NOT NULL,
      position INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS case_characters_case
      ON case_characters(case_id, position);

    CREATE TABLE IF NOT EXISTS profiles (
      executor_id TEXT PRIMARY KEY,
      resume TEXT NOT NULL,
      portfolio TEXT NOT NULL,
      cases_text TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dossiers (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      material TEXT NOT NULL,
      service_layer TEXT NOT NULL,
      crib TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE TABLE IF NOT EXISTS source_files (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      name TEXT NOT NULL,
      layer TEXT NOT NULL CHECK (layer IN ('material', 'serviceLayer', 'crib')),
      extracted_text TEXT NOT NULL,
      text_units INTEGER NOT NULL DEFAULT 0,
      recognized INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE INDEX IF NOT EXISTS source_files_case
      ON source_files(case_id);

    CREATE TABLE IF NOT EXISTS source_places (
      file_id TEXT NOT NULL REFERENCES source_files(id),
      position INTEGER NOT NULL,
      slide INTEGER NOT NULL CHECK (slide >= 1),
      PRIMARY KEY (file_id, position)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS unread_files (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      name TEXT NOT NULL
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS unread_files_case_name
      ON unread_files(case_id, name);

    CREATE TABLE IF NOT EXISTS keys (
      id TEXT PRIMARY KEY,
      protocol TEXT NOT NULL,
      base_address TEXT NOT NULL,
      model_name TEXT NOT NULL,
      secret TEXT NOT NULL,
      secret_tail TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE TABLE IF NOT EXISTS assignments (
      executor_id TEXT NOT NULL,
      case_id TEXT NOT NULL REFERENCES cases(id),
      PRIMARY KEY (executor_id, case_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS store_flags (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    ${accountTablesSql()}

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'project' CHECK (kind IN ('project', 'role')),
      case_id TEXT REFERENCES cases(id),
      dossier_id TEXT REFERENCES dossiers(id),
      side TEXT CHECK (side IS NULL OR side IN (${sides})),
      character_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN (${roles})),
      executor_id TEXT NOT NULL,
      key_id TEXT NOT NULL REFERENCES keys(id),
      status TEXT NOT NULL CHECK (status IN ('open', 'finished')),
      review TEXT,
      created_at TEXT NOT NULL DEFAULT '',
      review_facts TEXT NOT NULL DEFAULT '',
      configuration TEXT NOT NULL DEFAULT '',
      knowledge_area TEXT NOT NULL DEFAULT '',
      must_ask TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS sessions_one_open
      ON sessions(case_id, role, executor_id)
      WHERE status = 'open' AND case_id IS NOT NULL;

    ${roleTablesSql(roles)}

    CREATE TABLE IF NOT EXISTS session_files (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      name TEXT NOT NULL,
      layer TEXT NOT NULL CHECK (layer IN ('material', 'serviceLayer', 'crib')),
      extracted_text TEXT NOT NULL,
      recognized INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE INDEX IF NOT EXISTS session_files_session
      ON session_files(session_id);

    CREATE TABLE IF NOT EXISTS session_fragments (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      layer TEXT NOT NULL CHECK (layer IN ('material', 'serviceLayer')),
      body TEXT NOT NULL,
      vector TEXT NOT NULL,
      model_name TEXT NOT NULL
    ) STRICT;

    ${FRAGMENT_CACHE_SQL}

    CREATE INDEX IF NOT EXISTS session_fragments_session
      ON session_fragments(session_id);

    CREATE TABLE IF NOT EXISTS session_edges (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      layer TEXT NOT NULL CHECK (layer IN ('material', 'serviceLayer')),
      body TEXT NOT NULL,
      vector TEXT NOT NULL,
      model_name TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS session_edges_session
      ON session_edges(session_id);

    CREATE TABLE IF NOT EXISTS preparation_notes (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      role TEXT NOT NULL CHECK (role IN (${roles})),
      executor_id TEXT NOT NULL,
      note TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS preparation_entries (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      role TEXT NOT NULL CHECK (role IN (${roles})),
      executor_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('gap', 'watch', 'divergence', 'line', 'proposal')),
      body TEXT NOT NULL,
      layer TEXT CHECK (layer IS NULL OR layer IN ('material', 'serviceLayer')),
      status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'accepted'))
    ) STRICT;

    CREATE INDEX IF NOT EXISTS preparation_entries_triple
      ON preparation_entries(case_id, role, executor_id);

    CREATE TABLE IF NOT EXISTS transcript (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      ordinal INTEGER NOT NULL,
      speaker TEXT NOT NULL CHECK (speaker IN ('персонаж', 'исполнитель')),
      kind TEXT NOT NULL CHECK (kind IN ('вопрос', 'ответ', 'реплика')),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE INDEX IF NOT EXISTS transcript_session
      ON transcript(session_id, ordinal);

    ${LATE_INDEXES_SQL}
  `;
}

/**
 * Индексы, которых не было у хранилищ прежней формы.
 * Чтение проекта и хода подготовки шло запросом на каждую строку.
 */
const LATE_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS dossiers_case ON dossiers(case_id);
  CREATE INDEX IF NOT EXISTS preparation_notes_triple
    ON preparation_notes(case_id, role, executor_id);
`;

/**
 * Кэш векторов по хешу текста файла и имени модели.
 * Векторы чужой модели или изменившегося текста в поиск не входят.
 */
const FRAGMENT_CACHE_SQL = `
  CREATE TABLE IF NOT EXISTS fragment_cache (
    id TEXT PRIMARY KEY,
    text_hash TEXT NOT NULL,
    model_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('fragment', 'edge')),
    layer TEXT NOT NULL CHECK (layer IN ('material', 'serviceLayer')),
    body TEXT NOT NULL,
    vector TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS fragment_cache_key
    ON fragment_cache(text_hash, model_name, kind);
`;

/** Хвост секрета для показа. Пишется при сохранении: список ключей секрет не расшифровывает. */
export function keyTail(secret: string): string {
  return secret.length > 4 ? secret.slice(-4) : "";
}

export function tailPreview(tail: string): string {
  return tail ? `••••${tail}` : "••••";
}

export const PROXY_FLAG = "proxy";

/** Адрес прокси: http или https и хост. Логин в строке допустим, в предпросмотр не входит. */
export function proxyStored(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const url = new URL(trimmed);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}

/** Схема, хост и порт. Имя пользователя и пароль отбрасываются. */
export function visibleProxy(value: string): string | undefined {
  const stored = proxyStored(value);
  if (!stored) {
    return undefined;
  }
  const url = new URL(stored);
  const port = url.port ? `:${url.port}` : "";
  return `${url.protocol}//${url.hostname}${port}`;
}

/** Секрет из колонки. Открытый текст прошлого хранилища читается как есть, чужой свёрток — нет. */
export function revealSecret(stored: string): string | undefined {
  if (!isSealedSecret(stored)) {
    return stored;
  }
  return openSecret(stored);
}

function isStoredKey(value: unknown): value is StoredKey {
  if (!value || typeof value !== "object") {
    return false;
  }
  const key = value as StoredKey;
  return (
    typeof key.id === "string" &&
    isProtocol(key.protocol) &&
    typeof key.baseAddress === "string" &&
    typeof key.modelName === "string" &&
    typeof key.secret === "string"
  );
}

function isMissingFile(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

/** Файл есть, но это не база. Такую копию старт не открывает и не переписывает. */
function isNotDatabase(error: unknown): boolean {
  return !!error && typeof error === "object" && "errcode" in error && error.errcode === SQLITE_NOTADB;
}

export function isUniqueConstraint(error: unknown): boolean {
  return !!error && typeof error === "object" && "errcode" in error && error.errcode === SQLITE_CONSTRAINT_UNIQUE;
}

/** Берёт текстовую колонку. Число или NULL значит, что файл хранилища разошёлся со схемой. */
export function textColumn(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new Error("Запись хранилища повреждена");
  }
  return value;
}

/** Берёт целое. Текст или NULL значит, что файл хранилища разошёлся со схемой. */
export function integerColumn(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== "number") {
    throw new Error("Запись хранилища повреждена");
  }
  return value;
}

/**
 * Прежняя единственная строка профиля становится профилем владельца.
 * Проекты, досье, сессии и ключи этот перенос не трогает.
 */
function ensureProfileShape(database: DatabaseSync): void {
  const row = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_profile'")
    .get();
  if (!row) {
    return;
  }
  inTransaction(database, () => {
    database
      .prepare(
        `INSERT OR IGNORE INTO profiles (executor_id, resume, portfolio, cases_text)
         SELECT ?, resume, portfolio, cases_text FROM owner_profile`,
      )
      .run(OWNER_EXECUTOR_ID);
    database.exec("DROP TABLE owner_profile");
  });
}

/**
 * Прежний индекс фрагментов не знал имя модели.
 * Колонка добавляется пустой: старые векторы в текущий поиск не входят, строки сессий остаются.
 */
function ensureFragmentShape(database: DatabaseSync): void {
  const rows = database.prepare("PRAGMA table_info(session_fragments)").all() as Row[];
  if (rows.length === 0) {
    return;
  }
  const names = new Set(rows.map((row) => textColumn(row, "name")));
  if (!names.has("model_name")) {
    database.exec("ALTER TABLE session_fragments ADD COLUMN model_name TEXT NOT NULL DEFAULT ''");
  }
}

/**
 * Прежний файл не был распознан с картинки.
 * Колонка добавляется нулём: записанный текст остаётся, поиск его не теряет.
 */
function ensureRecognizedShape(database: DatabaseSync): void {
  for (const table of ["source_files", "session_files"]) {
    const rows = database.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    if (rows.length === 0) {
      continue;
    }
    const names = new Set(rows.map((row) => textColumn(row, "name")));
    if (!names.has("recognized")) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN recognized INTEGER NOT NULL DEFAULT 0`);
    }
  }
}

/** Прежнее хранилище без отметки портфолио получает колонку. Уже записанный проект остаётся без отметки. */
function ensureCaseShape(database: DatabaseSync): void {
  const rows = database.prepare("PRAGMA table_info(cases)").all() as Row[];
  const names = new Set(rows.map((row) => textColumn(row, "name")));
  if (!names.has("portfolio_sent")) {
    database.exec("ALTER TABLE cases ADD COLUMN portfolio_sent INTEGER NOT NULL DEFAULT 0");
  }
}

/**
 * Прежняя таблица сессий знает только открытую.
 * Перенос добавляет законченную и текст разбора. Строки сессий остаются.
 */
function ensureSessionShape(database: DatabaseSync): void {
  const row = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() as
    | Row
    | undefined;
  if (!row) {
    return;
  }
  const sql = textColumn(row, "sql");
  if (sql.includes("'finished'")) {
    return;
  }
  database.exec("PRAGMA foreign_keys = OFF");
  try {
    inTransaction(database, () => {
      database.exec(`
        CREATE TABLE sessions_next (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL REFERENCES cases(id),
          dossier_id TEXT NOT NULL REFERENCES dossiers(id),
          side TEXT NOT NULL CHECK (side IN (${sqlTextList(SIDES)})),
          character_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN (${sqlTextList(PERFORMER_ROLES)})),
          executor_id TEXT NOT NULL,
          key_id TEXT NOT NULL REFERENCES keys(id),
          status TEXT NOT NULL CHECK (status IN ('open', 'finished')),
          review TEXT
        ) STRICT;
        INSERT INTO sessions_next (
          id, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, review
        )
        SELECT id, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, NULL
        FROM sessions;
        DROP TABLE sessions;
        ALTER TABLE sessions_next RENAME TO sessions;
        CREATE UNIQUE INDEX sessions_one_open
          ON sessions(case_id, role, executor_id)
          WHERE status = 'open';
      `);
    });
  } finally {
    database.exec("PRAGMA foreign_keys = ON");
  }
}

/**
 * Прежняя сессия всегда проектная.
 * Перенос делает проект и досье необязательными и добавляет вид, уточнение и вопросы.
 * Строки сессий остаются.
 */
function ensureSessionKindShape(database: DatabaseSync): void {
  const rows = database.prepare("PRAGMA table_info(sessions)").all() as Row[];
  if (rows.length === 0) {
    return;
  }
  const names = new Set(rows.map((row) => textColumn(row, "name")));
  if (names.has("kind")) {
    return;
  }
  database.exec("PRAGMA foreign_keys = OFF");
  try {
    inTransaction(database, () => {
      database.exec(`
        CREATE TABLE sessions_next (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL DEFAULT 'project' CHECK (kind IN ('project', 'role')),
          case_id TEXT REFERENCES cases(id),
          dossier_id TEXT REFERENCES dossiers(id),
          side TEXT CHECK (side IS NULL OR side IN (${sqlTextList(SIDES)})),
          character_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN (${sqlTextList(PERFORMER_ROLES)})),
          executor_id TEXT NOT NULL,
          key_id TEXT NOT NULL REFERENCES keys(id),
          status TEXT NOT NULL CHECK (status IN ('open', 'finished')),
          review TEXT,
          created_at TEXT NOT NULL DEFAULT '',
          review_facts TEXT NOT NULL DEFAULT '',
          configuration TEXT NOT NULL DEFAULT '',
          knowledge_area TEXT NOT NULL DEFAULT '',
          must_ask TEXT NOT NULL DEFAULT ''
        ) STRICT;
        INSERT INTO sessions_next (
          id, kind, case_id, dossier_id, side, character_name, role, executor_id, key_id,
          status, review, created_at, review_facts, configuration, knowledge_area, must_ask
        )
        SELECT
          id, 'project', case_id, dossier_id, side, character_name, role, executor_id, key_id,
          status, review, created_at, review_facts, '', '', ''
        FROM sessions;
        DROP TABLE sessions;
        ALTER TABLE sessions_next RENAME TO sessions;
        CREATE UNIQUE INDEX sessions_one_open
          ON sessions(case_id, role, executor_id)
          WHERE status = 'open' AND case_id IS NOT NULL;
      `);
    });
  } finally {
    database.exec("PRAGMA foreign_keys = ON");
  }
}

/** Шаг миграции: номер версии после шага и перенос прежней формы. */
interface StoreMigration {
  readonly version: number;
  apply(database: DatabaseSync): void;
}

/**
 * Шаги по возрастанию номера. Шаг знает прежнюю форму и не угадывает её по подстроке в DDL.
 * Повторный запуск на текущей версии шагов не выполняет.
 */
const STORE_MIGRATIONS: readonly StoreMigration[] = [
  {
    version: 1,
    apply(database) {
      database.exec(schemaSql());
      ensureCaseShape(database);
      ensureSessionShape(database);
      ensureProfileShape(database);
      ensureFragmentShape(database);
      ensureRecognizedShape(database);
    },
  },
  {
    version: 2,
    apply(database) {
      addTextColumn(database, "dossiers", "created_at");
      addTextColumn(database, "sessions", "created_at");
      addTextColumn(database, "transcript", "created_at");
    },
  },
  {
    version: 3,
    apply(database) {
      database.exec(LATE_INDEXES_SQL);
    },
  },
  {
    version: 4,
    apply(database) {
      database.exec(FRAGMENT_CACHE_SQL);
    },
  },
  {
    version: 5,
    apply(database) {
      addTextColumn(database, "keys", "secret_tail");
    },
  },
  {
    version: 6,
    apply(database) {
      addTextColumn(database, "sessions", "review_facts");
    },
  },
  {
    version: 7,
    apply(database) {
      ensureSessionKindShape(database);
      database.exec(roleTablesSql(sqlTextList(PERFORMER_ROLES)));
    },
  },
  {
    version: 8,
    apply(database) {
      database.exec(roleTablesSql(sqlTextList(PERFORMER_ROLES)));
    },
  },
  {
    version: 9,
    apply(database) {
      // Пустая ревизия отличает старое досье от вычитанного досье без файлов.
      addTextColumn(database, "dossiers", "files_revision");
      database.exec(`
        CREATE TABLE IF NOT EXISTS dossier_files (
          dossier_id TEXT NOT NULL REFERENCES dossiers(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          layer TEXT NOT NULL CHECK (layer IN ('material', 'serviceLayer', 'crib')),
          extracted_text TEXT NOT NULL,
          recognized INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dossier_files_dossier ON dossier_files(dossier_id);
      `);
    },
  },
  {
    version: 10,
    apply(database) {
      const columns = database.prepare("PRAGMA table_info(source_files)").all() as Row[];
      if (columns.length === 0) {
        return;
      }
      const names = new Set(columns.map((row) => textColumn(row, "name")));
      if (!names.has("text_units")) {
        database.exec("ALTER TABLE source_files ADD COLUMN text_units INTEGER NOT NULL DEFAULT 0");
      }
      const files = database.prepare("SELECT id, extracted_text FROM source_files").all() as Row[];
      const update = database.prepare("UPDATE source_files SET text_units = ? WHERE id = ?");
      for (const row of files) {
        update.run(textColumn(row, "extracted_text").length, textColumn(row, "id"));
      }
    },
  },
  {
    version: 11,
    apply(database) {
      database.exec(accountTablesSql());
    },
  },
];

/**
 * Догоняет текстовую колонку. Уже записанные строки получают пустое значение:
 * текст на месте, время появится только у новых записей.
 */
function addTextColumn(database: DatabaseSync, table: string, column: string): void {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all() as Row[];
  if (rows.length === 0) {
    return;
  }
  const names = new Set(rows.map((row) => textColumn(row, "name")));
  if (!names.has(column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
  }
}

function storeVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get() as Row | undefined;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

function setStoreVersion(database: DatabaseSync, version: number): void {
  database.exec(`PRAGMA user_version = ${version}`);
}

/**
 * Копия файла до первого шага. Имя называет версию, с которой началась миграция.
 * Уже лежащую копию повторный старт не затирает. Открытый секрет в новой копии сворачивается.
 */
function backupStore(databaseFile: string, version: number): void {
  const backup = `${databaseFile}.v${version}.bak`;
  const temporary = `${backup}.partial`;
  if (existsSync(backup) && statSync(backup).isFile()) {
    removeStoreFile(temporary);
  } else {
    copyStoreExclusive(databaseFile, temporary, backup);
  }
  sealBackupPlaintext(backup);
}

/** Пишет копию во временный файл и только потом даёт ей имя. Оборванное копирование копию не оставляет. */
function copyStoreExclusive(databaseFile: string, temporary: string, backup: string): void {
  removeStoreFile(temporary);
  try {
    copyFileSync(databaseFile, temporary, constants.COPYFILE_EXCL);
    chmodSync(temporary, 0o600);
    renameSync(temporary, backup);
  } catch (error) {
    removeStoreFile(temporary);
    throw error;
  }
}

function removeStoreFile(path: string): void {
  if (existsSync(path) && statSync(path).isFile()) {
    unlinkSync(path);
  }
}

/** Сворачивает открытый секрет в копии-базе. Свёрнутую копию и файл, который базой не является, побайтно не трогает. */
function sealBackupPlaintext(backupFile: string): void {
  let keepsPlaintext = false;
  try {
    keepsPlaintext = backupKeepsPlaintext(backupFile);
  } catch (error) {
    if (isNotDatabase(error)) {
      return;
    }
    throw error;
  }
  if (!keepsPlaintext) {
    return;
  }
  const database = new DatabaseSync(backupFile);
  try {
    sealPlaintextSecrets(database);
    database.exec("VACUUM");
    if (tableExists(database, "store_flags")) {
      setVacuumPending(database, false);
    }
  } finally {
    database.close();
  }
  chmodSync(backupFile, 0o600);
}

function backupKeepsPlaintext(backupFile: string): boolean {
  const database = new DatabaseSync(backupFile, { readOnly: true });
  try {
    if (!tableExists(database, "keys")) {
      return false;
    }
    if (hasPlaintextSecret(database)) {
      return true;
    }
    return tableExists(database, "store_flags") && vacuumPending(database);
  } finally {
    database.close();
  }
}

function tableExists(database: DatabaseSync, name: string): boolean {
  return database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * Догоняет форму хранилища по номерам. Копия не легла — файл не трогаем.
 * Свежий файл копии не требует: терять в нём нечего.
 */
function migrateStore(database: DatabaseSync, databaseFile: string, existed: boolean): void {
  const from = storeVersion(database);
  const pending = STORE_MIGRATIONS.filter((migration) => migration.version > from).sort(
    (left, right) => left.version - right.version,
  );
  if (pending.length === 0) {
    return;
  }
  if (existed) {
    backupStore(databaseFile, from);
  }
  for (const migration of pending) {
    migration.apply(database);
    setStoreVersion(database, migration.version);
  }
}

/** Читает прежний список. Нет файла — переносить нечего. Битый файл не подменяем пустым списком. */
function readLegacyKeys(file: string): StoredKey[] | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`Список ключей повреждён: ${file}`);
  }
  if (!Array.isArray(parsed) || !parsed.every(isStoredKey)) {
    throw new Error(`Список ключей повреждён: ${file}`);
  }
  return parsed;
}

/** Выполняет несколько записей одним коммитом. Ошибка откатывает все. */
export function inTransaction(database: DatabaseSync, body: () => void): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    body();
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Исходная ошибка важнее сбоя отката.
    }
    throw error;
  }
}

/** Удаляет уже перенесённый снимок. Повторное открытие застаёт файл уже удалённым. */
function removeLegacyKeys(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if (isMissingFile(error)) {
      return;
    }
    throw error;
  }
}

/**
 * Забирает keys.json в снимок.
 * Прежний процесс нужно остановить до запуска: запись после переименования
 * создаёт новый keys.json, и его заберёт следующее открытие.
 */
function claimLegacy(legacy: string, staging: string): boolean {
  if (existsSync(staging)) {
    return true;
  }
  try {
    renameSync(legacy, staging);
    return true;
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }
    throw error;
  }
}

/** Возвращает снимок на прежний путь, если новый список туда ещё не встал. */
function restoreLegacy(legacy: string, staging: string): void {
  if (!existsSync(staging) || existsSync(legacy)) {
    return;
  }
  try {
    renameSync(staging, legacy);
  } catch (error) {
    if (isMissingFile(error)) {
      return;
    }
    throw error;
  }
}

function sameStoredKey(row: Row, key: StoredKey): boolean {
  const secret = revealSecret(textColumn(row, "secret"));
  return (
    secret !== undefined &&
    textColumn(row, "protocol") === key.protocol &&
    textColumn(row, "base_address") === key.baseAddress &&
    textColumn(row, "model_name") === key.modelName &&
    secret === key.secret
  );
}

/**
 * Переносит снимок.
 * Тот же id с теми же полями пропускается, чтобы повтор после уже сделанной записи дошёл до удаления снимка.
 * Тот же id с другим секретом откатывает перенос.
 */
function importKeys(database: DatabaseSync, keys: readonly StoredKey[]): void {
  const find = database.prepare("SELECT protocol, base_address, model_name, secret FROM keys WHERE id = ?");
  const insert = database.prepare(
    "INSERT INTO keys (id, protocol, base_address, model_name, secret, secret_tail) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const key of keys) {
    const row = find.get(key.id) as Row | undefined;
    if (row) {
      if (!sameStoredKey(row, key)) {
        throw new Error(`Ключ ${key.id} в списке расходится с хранилищем`);
      }
      continue;
    }
    insert.run(key.id, key.protocol, key.baseAddress, key.modelName, sealSecret(key.secret), keyTail(key.secret));
  }
}

function vacuumPending(database: DatabaseSync): boolean {
  const row = database.prepare("SELECT value FROM store_flags WHERE name = ?").get(PLAINTEXT_VACUUM);
  return row !== undefined;
}

function setVacuumPending(database: DatabaseSync, pending: boolean): void {
  if (pending) {
    database.prepare("INSERT OR REPLACE INTO store_flags (name, value) VALUES (?, 'pending')").run(PLAINTEXT_VACUUM);
    return;
  }
  database.prepare("DELETE FROM store_flags WHERE name = ?").run(PLAINTEXT_VACUUM);
}

/**
 * Пустая колонка — метка снятого секрета, а не открытый текст.
 * Такой ключ остаётся только ради названия в истории завершённых сессий.
 */
function isRemovedSecret(stored: string): boolean {
  return stored === "";
}

function hasPlaintextSecret(database: DatabaseSync): boolean {
  const rows = database.prepare("SELECT secret FROM keys").all() as Row[];
  return rows.some((row) => {
    const stored = textColumn(row, "secret");
    return !isRemovedSecret(stored) && !isSealedSecret(stored);
  });
}

/**
 * Есть ли колонка в таблице. Копия прежней формы бывает старше текущей,
 * и шаг миграции ещё не добавил в неё колонку.
 */
function hasColumn(database: DatabaseSync, table: string, column: string): boolean {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all() as Row[];
  return rows.some((row) => textColumn(row, "name") === column);
}

/** Сворачивает открытый секрет прошлого хранилища. Уже свёрнутую колонку не трогает. */
function sealPlaintextSecrets(database: DatabaseSync): void {
  const rows = database.prepare("SELECT id, secret FROM keys").all() as Row[];
  const keepsTail = hasColumn(database, "keys", "secret_tail");
  const update = keepsTail
    ? database.prepare("UPDATE keys SET secret = ?, secret_tail = ? WHERE id = ?")
    : database.prepare("UPDATE keys SET secret = ? WHERE id = ?");
  for (const row of rows) {
    const stored = textColumn(row, "secret");
    if (isRemovedSecret(stored) || isSealedSecret(stored)) {
      continue;
    }
    const id = textColumn(row, "id");
    const sealed = sealSecret(stored);
    if (keepsTail) {
      update.run(sealed, keyTail(stored), id);
    } else {
      update.run(sealed, id);
    }
  }
}

/** Переносит снимки, пока они есть. Расхождение или порча списка оставляют файл владельцу. */
function migrateLegacyKeys(database: DatabaseSync, directory: string): void {
  const legacy = join(directory, LEGACY_KEYS);
  const staging = join(directory, LEGACY_STAGING);
  for (;;) {
    if (!claimLegacy(legacy, staging)) {
      return;
    }

    let keys: StoredKey[];
    try {
      const read = readLegacyKeys(staging);
      if (read === undefined) {
        return;
      }
      keys = read;
    } catch (error) {
      restoreLegacy(legacy, staging);
      throw error;
    }

    try {
      inTransaction(database, () => importKeys(database, keys));
    } catch (error) {
      restoreLegacy(legacy, staging);
      throw error;
    }
    removeLegacyKeys(staging);
  }
}

export function readStoredKey(row: Row, file: string): StoredKey {
  const protocol = textColumn(row, "protocol");
  if (!isProtocol(protocol)) {
    throw new Error(`Список ключей повреждён: ${file}`);
  }
  return {
    id: textColumn(row, "id"),
    protocol,
    baseAddress: textColumn(row, "base_address"),
    modelName: textColumn(row, "model_name"),
    secret: textColumn(row, "secret"),
  };
}

const HELD_STORE_LOCKS = new Set<string>();

/** Живой процесс по номеру. Чужой EPERM значит, что процесс есть, но не наш. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    return code !== "ESRCH";
  }
}

function lockBody(): string {
  return `${process.pid}\n${randomBytes(16).toString("hex")}`;
}

function lockPid(content: string): number | undefined {
  const pid = Number.parseInt(content, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** Живой номер в файле блокировки. Нечитаемый файл не забираем. Повторно использованный номер от мёртвого владельца не отличаем. */
function lockHeld(lockFile: string): boolean {
  if (!existsSync(lockFile)) {
    return false;
  }
  let content = "";
  try {
    content = readFileSync(lockFile, "utf8");
  } catch {
    return true;
  }
  const pid = lockPid(content);
  return pid === undefined || processAlive(pid);
}

function claimLockFile(lockFile: string, body: string): boolean {
  let fd: number;
  try {
    fd = openSync(lockFile, "wx", 0o600);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "EEXIST") {
      return false;
    }
    throw error;
  }
  let written = false;
  try {
    writeFileSync(fd, body);
    written = true;
  } finally {
    try {
      closeSync(fd);
    } finally {
      if (!written) {
        try {
          unlinkSync(lockFile);
        } catch {
          // Пустой файл этой попытки не должен остаться занятым навсегда.
        }
      }
    }
  }
  return true;
}

/** Убирает мёртвую блокировку переименованием, чтобы не стереть файл, который успел создать другой процесс. */
function releaseDeadLock(lockFile: string): boolean {
  if (!existsSync(lockFile)) {
    return true;
  }
  let seen = "";
  try {
    seen = readFileSync(lockFile, "utf8");
  } catch {
    return false;
  }
  const pid = lockPid(seen);
  if (pid === undefined || processAlive(pid)) {
    return false;
  }
  const parked = `${lockFile}.${randomBytes(8).toString("hex")}`;
  try {
    renameSync(lockFile, parked);
  } catch {
    return false;
  }
  let moved = "";
  try {
    moved = readFileSync(parked, "utf8");
  } catch {
    return false;
  }
  if (moved !== seen) {
    try {
      if (!existsSync(lockFile)) {
        renameSync(parked, lockFile);
      }
    } catch {
      // Чужой файл не удаляем.
    }
    return false;
  }
  try {
    unlinkSync(parked);
  } catch {
    // Имя блокировки уже свободно.
  }
  return true;
}

function releaseOwnedLock(lockFile: string, body: string): void {
  try {
    if (readFileSync(lockFile, "utf8") !== body) {
      return;
    }
    unlinkSync(lockFile);
  } catch (error) {
    if (!isMissingFile(error)) {
      // Сбой снятия файла блокировки не должен скрывать закрытие хранилища.
    }
  }
}

function ordinaryLockDirectory(databaseFile: string): string {
  return `${resolve(databaseFile)}.ordinary`;
}

/** Живое обычное открытие. Мёртвые файлы снимаются, чтобы не держать хранилище после остановки. */
function ordinaryLockHeld(databaseFile: string): boolean {
  const directory = ordinaryLockDirectory(databaseFile);
  if (!existsSync(directory)) {
    return false;
  }
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return true;
  }
  let held = false;
  for (const name of names) {
    const lockFile = join(directory, name);
    if (lockHeld(lockFile)) {
      held = true;
      continue;
    }
    try {
      unlinkSync(lockFile);
    } catch {
      held = true;
    }
  }
  return held;
}

/**
 * Исключительная блокировка хранилища на процесс режима входа.
 * Файл создаётся с флагом wx, чтобы два процесса не прошли проверку оба.
 * Снятие удаляет только свой текст. Мёртвый номер можно забрать.
 * Набор в памяти ловит второй запуск в том же процессе ещё до чтения файла.
 */
function acquireStoreLock(databaseFile: string): () => void {
  const absolute = resolve(databaseFile);
  if (HELD_STORE_LOCKS.has(absolute) || ordinaryLockHeld(absolute)) {
    throw new Error(`Хранилище уже открыто: ${absolute}`);
  }
  const lockFile = `${absolute}.lock`;
  const body = lockBody();
  if (!claimLockFile(lockFile, body) && (!releaseDeadLock(lockFile) || !claimLockFile(lockFile, body))) {
    throw new Error(`Хранилище уже открыто: ${absolute}`);
  }
  if (ordinaryLockHeld(absolute)) {
    releaseOwnedLock(lockFile, body);
    throw new Error(`Хранилище уже открыто: ${absolute}`);
  }
  HELD_STORE_LOCKS.add(absolute);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    HELD_STORE_LOCKS.delete(absolute);
    releaseOwnedLock(lockFile, body);
  };
}

/** Обычное открытие отмечает себя и не делит хранилище с режимом входа. Между собой обычные открытия не мешают. */
function acquireOrdinaryLock(databaseFile: string): () => void {
  const absolute = resolve(databaseFile);
  if (HELD_STORE_LOCKS.has(absolute) || storeHeldByLock(absolute)) {
    throw new Error(`Хранилище уже открыто: ${absolute}`);
  }
  const directory = ordinaryLockDirectory(absolute);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockFile = join(directory, `${process.pid}-${randomBytes(8).toString("hex")}`);
  const body = lockBody();
  if (!claimLockFile(lockFile, body)) {
    throw new Error(`Хранилище уже открыто: ${absolute}`);
  }
  if (storeHeldByLock(absolute)) {
    releaseOwnedLock(lockFile, body);
    throw new Error(`Хранилище уже открыто: ${absolute}`);
  }
  return () => releaseOwnedLock(lockFile, body);
}

/** Обычный запуск не заводит свой файл блокировки, но чужую живую блокировку не обходит. */
function storeHeldByLock(databaseFile: string): boolean {
  const absolute = resolve(databaseFile);
  if (HELD_STORE_LOCKS.has(absolute)) {
    return true;
  }
  const lockFile = `${absolute}.lock`;
  if (!existsSync(lockFile)) {
    return false;
  }
  let content = "";
  try {
    content = readFileSync(lockFile, "utf8").trim();
  } catch {
    return false;
  }
  const pid = Number.parseInt(content, 10);
  return Number.isFinite(pid) && processAlive(pid);
}

export function openTrainerStore(directory: string, options?: { exclusive?: boolean }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);

  const databaseFile = join(directory, STORE_FILE);
  const releaseStoreLock = options?.exclusive ? acquireStoreLock(databaseFile) : acquireOrdinaryLock(databaseFile);
  let database: DatabaseSync | undefined;
  try {
    const storeExisted = existsSync(databaseFile);
    database = new DatabaseSync(databaseFile, { enableForeignKeyConstraints: true });
    chmodSync(databaseFile, 0o600);
    database.exec("PRAGMA busy_timeout = 5000");
    migrateStore(database, databaseFile, storeExisted);
    migrateLegacyKeys(database, directory);
    if (hasPlaintextSecret(database) || vacuumPending(database)) {
      setVacuumPending(database, true);
      sealPlaintextSecrets(database);
      database.exec("VACUUM");
      chmodSync(databaseFile, 0o600);
      setVacuumPending(database, false);
    }
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Исходная ошибка важнее сбоя закрытия.
    }
    releaseStoreLock();
    throw error;
  }

  return { database, databaseFile, releaseStoreLock };
}
