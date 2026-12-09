import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { join } from "node:path";

import { LOCAL_EMBEDDING_MODEL, unitVector } from "./embeddings.ts";
import {
  DRAFT_TOKENS,
  liveModel,
  ModelFailure,
  REPLY_TOKENS,
  REVIEW_TOKENS,
  type ModelFailureDetail,
  type ModelPort,
} from "./model.ts";
import { isSealedSecret, openSecret, sealSecret } from "./os-secret.ts";

/** Протокол ключа: родной Anthropic или совместимый с OpenAI. */
export type Protocol = "anthropic" | "openai-compatible";

/** Четыре поля, из которых владелец собирает ключ. Протокол ещё строка: ядро само решает, годится ли она. */
export type KeyDraft = {
  protocol: string;
  baseAddress: string;
  modelName: string;
  secret: string;
};

/** Отказ сохранить ключ: не хватает поля, протокол не из двух допустимых или ключ записывает не владелец. */
export type SaveKeyResult =
  | { ok: true }
  | { ok: false; reason: "incomplete" | "protocol" | "forbidden" };

/** Отказ записать прокси установки: адрес не http(s) или записывает не владелец. */
export type SaveProxyResult = { ok: true } | { ok: false; reason: "address" | "forbidden" };

/** Ключ, который можно показать. Хвост секрета виден, только если секрет длиннее четырёх знаков. */
export type KeySummary = {
  id: string;
  protocol: Protocol;
  baseAddress: string;
  modelName: string;
  secretPreview: string;
};

/** Роль исполнителя из каталога первой версии. */
export type PerformerRole =
  | "руководитель проекта"
  | "аналитик"
  | "функциональный архитектор"
  | "технический архитектор"
  | "разработчик";

/** Сторона, напротив которой сидит исполнитель. */
export type Side = "заказчик" | "внутренняя команда";

/** Проект заказчика, который можно прочитать после перезапуска. */
export type CaseRecord = {
  id: string;
  customerId: string;
  customerName: string;
  title: string;
  /** Персонажи заказчика. Пустой список не хранит голос «заказчик»: его добавляет customerVoices. */
  characters: string[];
  /** Отметка «портфолио уже отправлено». У нового проекта снята. */
  portfolioSent: boolean;
};

/** Заказчик. Второй проект ссылается на ту же запись и не заводит вторую компанию. */
export type CustomerRecord = {
  id: string;
  name: string;
};

/** Отказ завести проект: нет имени заказчика или названия, заказчик для второго проекта не найден, либо проект создаёт не владелец. */
export type SaveCaseResult =
  | { ok: true; caseRecord: CaseRecord }
  | { ok: false; reason: "incomplete" | "missing" | "forbidden" };

/** Отказ поставить отметку «портфолио уже отправлено»: проекта нет. */
export type SetPortfolioSentResult =
  | { ok: true; caseRecord: CaseRecord }
  | { ok: false; reason: "missing" };

/**
 * Профиль исполнителя: резюме, портфолио и кейсы.
 * Общий для всех его проектов. Без идентификатора это профиль владельца.
 */
export type OwnerProfile = {
  resume: string;
  portfolio: string;
  cases: string;
};

/** Три слоя досье. Черновик ещё без идентификатора: сессия его не читает. */
export type DossierLayers = {
  material: string;
  serviceLayer: string;
  crib: string;
};

/** Имя слоя, которое владелец назначает файлу. Ядро другое имя слоем не считает. */
export const DOSSIER_LAYER_NAMES = ["material", "serviceLayer", "crib"] as const;

/** Слой файла проекта: материал проекта, служебный слой или шпаргалка проекта. */
export type DossierLayerName = (typeof DOSSIER_LAYER_NAMES)[number];

/** Номер слайда, сохранённый вместе с текстом файла. */
export type SourcePlace = {
  slide: number;
};

/**
 * Файл проекта с уже извлечённым текстом.
 * Слой записан так, как его назвал владелец. Имя файла слой не задаёт.
 */
export type SourceFileRecord = {
  id: string;
  caseId: string;
  name: string;
  layer: DossierLayerName;
  extractedText: string;
  places: SourcePlace[];
  /** Надпись снята с картинки. В поиск этой поставки такой текст не входит. */
  recognized: boolean;
};

/** Файл проекта без текста. В слой не входит и в черновик не попадает. */
export type UnreadFileRecord = {
  id: string;
  caseId: string;
  name: string;
};

/** Отказ отметить непрочитанный файл: поля пустые, проекта нет или отмечает не владелец. */
export type NoteUnreadFileResult =
  | { ok: true; file: UnreadFileRecord }
  | { ok: false; reason: "incomplete" | "missing" | "forbidden" };

/** Отказ записать файл: слоя нет в каталоге, поля пустые, проекта нет или слой называет не владелец. */
export type AddSourceFileResult =
  | { ok: true; file: SourceFileRecord }
  | { ok: false; reason: "layer" | "incomplete" | "missing" | "forbidden" };

/** Отказ собрать черновик. Текст модели в отказ не входит. */
export type DraftDossierResult =
  | { ok: true; draft: DossierLayers }
  | { ok: false; reason: "incomplete" | "missing" | "timeout" | "secret" | "limit" | "shape" }
  | { ok: false; reason: "model"; detail?: ModelFailureDetail };

/** Утверждённое досье проекта. Сессия хранит его идентификатор. */
export type DossierRecord = {
  id: string;
  caseId: string;
  /** Материал проекта. */
  material: string;
  /** Служебный слой. */
  serviceLayer: string;
  /** Шпаргалка проекта. */
  crib: string;
  /** Время записи версии. У версии прежней формы оно пустое. */
  createdAt: string;
};

/** Отказ утвердить досье: проекта нет, досье утверждает не владелец или все три слоя пусты. */
export type ApproveDossierResult =
  | { ok: true; dossier: DossierRecord }
  | { ok: false; reason: "missing" | "forbidden" | "incomplete" };

/** Сессия. Законченная хранит разбор отдельно от стенограммы. */
export type SessionStatus = "open" | "finished";

/** Сессия, открытая или уже законченная. */
export type SessionRecord = {
  id: string;
  caseId: string;
  dossierId: string;
  side: Side;
  character: string;
  role: PerformerRole;
  executorId: string;
  keyId: string;
  status: SessionStatus;
  /** Время открытия. Чтение его не сдвигает. У сессии прежней формы оно пустое. */
  createdAt: string;
};

/** Текст разбора. Числовой оценки в нём нет. */
export type ReviewRecord = {
  text: string;
  /** Факты того окончания сессии. Поздний разбор их не переписывает. */
  facts?: ReviewFacts;
};

/** Класс отказа разбора. Текст ответа сюда не входит. empty — ответа-разбора не было. */
export type FinishModelDetail = ModelFailureDetail | "empty";

/** Отказ закончить сессию: её нет, она уже закончена или ключ не ответил. */
export type FinishSessionResult =
  | { ok: true; session: SessionRecord; review: ReviewRecord }
  | { ok: false; reason: "missing" | "finished" | "timeout" | "secret" }
  | { ok: false; reason: "model"; detail?: FinishModelDetail };

/**
 * Исполнитель первой версии.
 * Сессию по любому своему проекту он открывает без отдельной строки назначения.
 */
export const OWNER_EXECUTOR_ID = "владелец";

/**
 * Поля открытия сессии.
 * Сторона и роль ещё строки: ядро само решает, есть ли они в каталоге.
 */
export type SessionDraft = {
  caseId: string;
  dossierId: string;
  side: string;
  character: string;
  role: string;
  executorId: string;
  keyId: string;
};

/** Речь модели или отказ, который владельцу виден отдельно от речи. */
export type SpeechEvent =
  | { kind: "speech"; text: string }
  | {
      kind: "failure";
      reason: "timeout" | "model" | "missing" | "secret";
      message: string;
      detail?: ModelFailureDetail;
    };

/** Кто говорит в стенограмме. */
export type TranscriptSpeaker = "персонаж" | "исполнитель";

/** Вопрос персонажа, его ответ или реплика исполнителя. */
export type TranscriptKind = "вопрос" | "ответ" | "реплика";

/** Строка стенограммы. Она остаётся на сессии. */
export type TranscriptLine = {
  speaker: TranscriptSpeaker;
  kind: TranscriptKind;
  text: string;
  /** Время записи реплики. Не раньше предыдущей. У реплики прежней формы оно пустое. */
  createdAt: string;
};

/**
 * Фраза, которой персонаж заказчика называет факт, которого нет в материале проекта.
 * Записанная модель и живая получают одну и ту же формулировку.
 */
export const ABSENT_FACT = "В материале проекта этого нет.";

/**
 * Порт эмбеддингов хода.
 * Проверка подставляет записанный порт и живую модель не вызывает.
 * Ядро передаёт роль и текст без префикса. Префикс passage и query ставит живой адаптер.
 * modelName отличает индекс: другое имя строит новый, чужие векторы в поиск не входят.
 */
export type EmbeddingRole = "passage" | "query";

export type EmbeddingPort = {
  modelName?: string;
  embed(text: string, role: EmbeddingRole): Promise<readonly number[]>;
};

/** Один вопрос персонажа. После него персонаж ждёт и сам очередь не продолжает. */
function openingTask(role: string, askExperience: boolean): string {
  if (askExperience) {
    return `Задай один вопрос про опыт исполнителю в роли «${role}» и остановись. Формулировку профиля не произноси и не подсказывай.`;
  }
  return `Задай один вопрос исполнителю в роли «${role}» и остановись.`;
}

/** Обе версии в материале проекта остаются открытыми: персонаж не выбирает одну. */
const FORK_RULE = "Если в материале проекта названы две версии, назови обе и не выбирай одну.";

/** При стоящей отметке персонаж спрашивает про опыт и не цитирует профиль. */
const PROFILE_RULE = "Спроси про опыт. Формулировку профиля не произноси и не подсказывай.";

/** Отказ открыть сессию: тройка уже открыта, записи нет, поле не из каталога или назначения на проект нет. */
export type OpenSessionResult =
  | { ok: true; session: SessionRecord }
  | { ok: false; reason: "open" | "missing" | "role" | "side" | "incomplete" | "assignment" };

/** Назначение исполнителя на проект. Владельцу отдельной строки нет. */
export type AssignmentRecord = {
  executorId: string;
  caseId: string;
};

/** Отказ назначить исполнителя: поля пустые, проекта нет или назначает не владелец. */
export type AssignExecutorResult =
  | { ok: true }
  | { ok: false; reason: "incomplete" | "missing" | "forbidden" };

/** Отказ отозвать назначение: поля пустые, строки нет или отзывает не владелец. */
export type RevokeAssignmentResult =
  | { ok: true }
  | { ok: false; reason: "incomplete" | "missing" | "forbidden" };

/** Ход подготовки одной тройки «проект + роль исполнителя + исполнитель». */
export type PreparationRecord = {
  caseId: string;
  role: PerformerRole;
  executorId: string;
  notes: string[];
};

/** Заметка в ход подготовки. Роль ещё строка: ядро сверяет её с каталогом. */
export type PreparationDraft = {
  caseId: string;
  role: string;
  executorId: string;
  note: string;
};

/** Отказ дописать ход: проекта нет, роль чужая или заметка пустая. */
export type WritePreparationResult =
  | { ok: true; preparation: PreparationRecord }
  | { ok: false; reason: "missing" | "role" | "incomplete" };

/** Вид записи хода. Пробел закрывает поздний разбор. Сигнал и расхождение снимает владелец. */
export type PreparationKind = "gap" | "watch" | "divergence" | "line" | "proposal";

/** Одна запись хода тройки. Правка хранит слой, который она предлагает заменить дополнением. */
export type PreparationEntry = {
  id: string;
  caseId: string;
  role: PerformerRole;
  executorId: string;
  kind: PreparationKind;
  text: string;
  layer?: "material" | "serviceLayer";
  status: "open" | "closed" | "accepted";
};

/** Отказ снять сигнал или расхождение: записи нет либо это не сигнал и не расхождение. */
export type DismissPreparationResult =
  | { ok: true; entry: PreparationEntry }
  | { ok: false; reason: "missing" | "kind" };

/** Отказ принять правку: записи нет, это не правка или досье проекта нет. */
export type AcceptProposalResult =
  | { ok: true; dossier: DossierRecord; entry: PreparationEntry }
  | { ok: false; reason: "missing" | "kind" };

/** Факты разбора, из которых дописывается ход. Числовой оценки среди них нет. */
export type ReviewFacts = {
  gaps: string[];
  covered: string[];
  watch: string[];
  divergence: string[];
  line: string;
  proposals: { layer: "material" | "serviceLayer"; text: string }[];
};

type StoredKey = {
  id: string;
  protocol: Protocol;
  baseAddress: string;
  modelName: string;
  secret: string;
};

type Row = Record<string, SQLOutputValue>;

const FAILURE_MESSAGE = {
  timeout: "Модель не ответила вовремя.",
  model: "Модель вернула ошибку.",
  missing: "Сессия не найдена.",
  secret: "Секрет ключа не читается.",
} as const;

/**
 * Предел текста черновика, в знаках.
 * Форма утверждения кодирует один знак девятью байтами, поэтому предел короче тела запроса.
 */
export const DRAFT_LIMIT = 64 * 1024;

/** Сколько близких фрагментов попадает в один ход. Файл целиком сюда не входит. */
const FRAGMENT_LIMIT = 4;

/** Длиннее этого абзац режется, чтобы файл целиком не попал в ход. */
const FRAGMENT_CHARS = 400;

/** Предел текста стенограммы в одной части разбора, с подписями говорящих. */
const REVIEW_PART_CHARS = 4 * 1024;

/** Фрагмент уточняет вопрос. Фактом досье он не становится. */
const FRAGMENT_RULE = "Фрагмент уточняет вопрос и не произносится как факт.";

/** Связь таблицы уточняет вопрос. Число ячейки фактом не называется. */
const TABLE_EDGE_RULE = "Связь таблицы уточняет вопрос. Число из таблицы не называй.";

/** Досье число не называет, а фрагменты одного слоя называют разные. Ни одно не факт. */
const DISPUTED_NUMBERS_RULE = "Фрагменты называют разные числа. Ни одно из этих чисел не произноси как факт.";

const PLAINTEXT_VACUUM = "plaintext-vacuum";
const LEGACY_KEYS = "keys.json";
/** Снимок keys.json, уже снятый с пути, куда пишет прежний процесс. */
const LEGACY_STAGING = "keys.json.migrating";
const STORE_FILE = "store.sqlite";
/** Текущая версия формы хранилища. Растёт вместе с шагом в списке `STORE_MIGRATIONS`. */
export const STORE_VERSION = 6;
const SESSION_COLUMNS = "id, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, created_at";
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_NOTADB = 26;

export const PERFORMER_ROLES = [
  "руководитель проекта",
  "аналитик",
  "функциональный архитектор",
  "технический архитектор",
  "разработчик",
] as const satisfies readonly PerformerRole[];

const SIDES = ["заказчик", "внутренняя команда"] as const satisfies readonly Side[];

/** Собирает список SQL-литералов для CHECK. Значения каталога кавычек не содержат. */
function sqlTextList(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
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

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(id),
      dossier_id TEXT NOT NULL REFERENCES dossiers(id),
      side TEXT NOT NULL CHECK (side IN (${sides})),
      character_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN (${roles})),
      executor_id TEXT NOT NULL,
      key_id TEXT NOT NULL REFERENCES keys(id),
      status TEXT NOT NULL CHECK (status IN ('open', 'finished')),
      review TEXT,
      created_at TEXT NOT NULL DEFAULT '',
      review_facts TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS sessions_one_open
      ON sessions(case_id, role, executor_id)
      WHERE status = 'open';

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

function isProtocol(value: string): value is Protocol {
  return value === "anthropic" || value === "openai-compatible";
}

function isPerformerRole(value: string): value is PerformerRole {
  return (PERFORMER_ROLES as readonly string[]).includes(value);
}

function isSide(value: string): value is Side {
  return (SIDES as readonly string[]).includes(value);
}

function isDossierLayer(value: string): value is DossierLayerName {
  return (DOSSIER_LAYER_NAMES as readonly string[]).includes(value);
}

/** Чужой исполнитель. Пустое поле — не владелец. Поле не передали — действует владелец первой версии. */
function foreignExecutor(executorId: string | undefined): boolean {
  return executorId !== undefined && executorId.trim() !== OWNER_EXECUTOR_ID;
}

/** Профиль без идентификатора принадлежит владельцу. Пустое поле тоже. */
function profileExecutorId(executorId: string | undefined): string {
  return (executorId ?? OWNER_EXECUTOR_ID).trim() || OWNER_EXECUTOR_ID;
}

/** Хвост секрета для показа. Пишется при сохранении: список ключей секрет не расшифровывает. */
function keyTail(secret: string): string {
  return secret.length > 4 ? secret.slice(-4) : "";
}

function tailPreview(tail: string): string {
  return tail ? `••••${tail}` : "••••";
}

const PROXY_FLAG = "proxy";

/** Адрес прокси: http или https и хост. Логин в строке допустим, в предпросмотр не входит. */
function proxyStored(value: string): string | undefined {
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
function visibleProxy(value: string): string | undefined {
  const stored = proxyStored(value);
  if (!stored) {
    return undefined;
  }
  const url = new URL(stored);
  const port = url.port ? `:${url.port}` : "";
  return `${url.protocol}//${url.hostname}${port}`;
}

/** Секрет из колонки. Открытый текст прошлого хранилища читается как есть, чужой свёрток — нет. */
function revealSecret(stored: string): string | undefined {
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

function isUniqueConstraint(error: unknown): boolean {
  return !!error && typeof error === "object" && "errcode" in error && error.errcode === SQLITE_CONSTRAINT_UNIQUE;
}

/** Время записи. Не раньше предыдущей записи: часы машины могут идти назад. */
function recordTime(previous = ""): string {
  const now = new Date().toISOString();
  return previous !== "" && previous > now ? previous : now;
}

/** Берёт текстовую колонку. Число или NULL значит, что файл хранилища разошёлся со схемой. */
function textColumn(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new Error("Запись хранилища повреждена");
  }
  return value;
}

/** Берёт целое. Текст или NULL значит, что файл хранилища разошёлся со схемой. */
function integerColumn(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== "number") {
    throw new Error("Запись хранилища повреждена");
  }
  return value;
}

/** Оставляет названных персонажей. Пробелы и пустые строки в список не входят. */
function namedCharacters(names: readonly string[] | undefined): string[] {
  if (!names) {
    return [];
  }
  return names.map((name) => name.trim()).filter((name) => name.length > 0);
}

/**
 * Голоса заказчика на проекте.
 * Пустой список даёт один голос «заказчик», не записывая его в персонажи.
 */
export function customerVoices(characters: readonly string[]): string[] {
  return characters.length === 0 ? ["заказчик"] : [...characters];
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

/**
 * Кладёт извлечённый текст в слой, который назвал владелец.
 * Пустой список файлов оставляет вставленный текст как есть.
 */
function composeLayers(pasted: DossierLayers, files: readonly SourceFileRecord[]): DossierLayers {
  const text = (layer: DossierLayerName, pastedText: string): string => {
    const parts = [pastedText];
    for (const file of files) {
      if (file.layer === layer && file.extractedText) {
        parts.push(file.extractedText);
      }
    }
    return parts.filter((part) => part.length > 0).join("\n\n");
  };
  return {
    material: text("material", pasted.material),
    serviceLayer: text("serviceLayer", pasted.serviceLayer),
    crib: text("crib", pasted.crib),
  };
}

/**
 * Кусок сборки: что уходит модели одним запросом и какой слой из ответа берётся.
 * Нет поля keep — в черновик идут все три слоя ответа.
 */
type DraftRequest = { layers: DossierLayers; keep?: DossierLayerName };

/**
 * Части черновика по ADR-0012. Вставленный текст владельца идёт одной частью,
 * каждый файл с текстом — своей: полный текст всех файлов в один запрос не попадает.
 * Файл без текста части не получает, и текст для него не выдумывается.
 */
function draftRequests(pasted: DossierLayers, files: readonly SourceFileRecord[]): DraftRequest[] {
  const requests: DraftRequest[] = [];
  if (pasted.material || pasted.serviceLayer || pasted.crib) {
    requests.push({ layers: pasted });
  }
  for (const file of files) {
    if (!file.extractedText) {
      continue;
    }
    const layers: DossierLayers = { material: "", serviceLayer: "", crib: "" };
    layers[file.layer] = file.extractedText;
    requests.push({ layers, keep: file.layer });
  }
  return requests;
}

/** Просит модель разложить вставленные тексты по слоям и вернуть только JSON. */
function dossierDraftPrompt(layers: DossierLayers): string {
  return [
    "Собери черновик досье из вставленных текстов. Каждый текст остаётся в своём слое.",
    "Не переноси текст между слоями. Не добавляй фактов, которых нет во вставленном тексте.",
    "Верни только JSON-объект с полями material, serviceLayer и crib. Значения — строки.",
    "",
    "Материал проекта:",
    layers.material,
    "",
    "Служебный слой:",
    layers.serviceLayer,
    "",
    "Шпаргалка проекта:",
    layers.crib,
  ].join("\n");
}

function historyText(history: readonly TranscriptLine[]): string {
  if (history.length === 0) {
    return "пока пусто";
  }
  return history.map((line) => `${line.speaker}: ${line.text}`).join("\n");
}

/** Пустая строка делит текст файла. Абзац длиннее предела режется по предложениям, чтобы файл целиком не вошёл в ход. */
function splitFragments(text: string): string[] {
  const fragments: string[] = [];
  for (const paragraph of text.split(/\n\s*\n/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      continue;
    }
    fragments.push(...packFragment(trimmed));
  }
  return fragments;
}

/** Файл таблицы. Абзац, pdf и прочие форматы связь не задают. */
function spreadsheetName(name: string): boolean {
  return name.toLowerCase().endsWith(".xlsx");
}

/** Число ячейки. «-500» и «500 кг» — числа. Заголовок «Максимальный вес» — нет. */
function numericCell(cell: string): boolean {
  return /^-?\d+(?:[.,]\d+)?(?:\s+[а-яёa-z]{1,12})?$/iu.test(cell);
}

/** Текст таблицы без числовых ячеек. Число не остаётся во фрагменте, если связи нет. */
function textWithoutNumericCells(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line
        .split("\t")
        .filter((cell) => cell.trim().length > 0 && !numericCell(cell.trim()))
        .join("\t"),
    )
    .join("\n");
}

/**
 * Связь столбцов, которую таблица уже задала первой строкой.
 * Числа ячеек в текст связи не входят. Одна колонка связи не даёт.
 */
function tableEdges(text: string): string[] {
  const rows: string[][] = [];
  for (const line of text.split(/\n/)) {
    const cells = line.split("\t").map((cell) => cell.trim());
    if (cells.some((cell) => cell.length > 0)) {
      rows.push(cells);
    }
  }
  if (rows.length < 2) {
    return [];
  }
  const headers = (rows[0] ?? [])
    .map((cell) => cell.trim())
    .filter((cell) => cell.length > 0 && !numericCell(cell));
  if (headers.length < 2) {
    return [];
  }
  const linked = rows.slice(1).some((row) => row.some((cell) => cell.length > 0));
  if (!linked) {
    return [];
  }
  return [headers.join(" — ")];
}

function packFragment(paragraph: string): string[] {
  if (paragraph.length <= FRAGMENT_CHARS) {
    return [paragraph];
  }
  const sentences = paragraph
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const packed: string[] = [];
  let current = "";
  const pushCurrent = (): void => {
    if (!current) {
      return;
    }
    packed.push(current);
    current = "";
  };
  for (const sentence of sentences) {
    if (sentence.length > FRAGMENT_CHARS) {
      pushCurrent();
      for (let start = 0; start < sentence.length; start += FRAGMENT_CHARS) {
        const slice = sentence.slice(start, start + FRAGMENT_CHARS).trim();
        if (slice) {
          packed.push(slice);
        }
      }
      continue;
    }
    const next = current ? `${current} ${sentence}` : sentence;
    if (next.length > FRAGMENT_CHARS) {
      pushCurrent();
      current = sentence;
    } else {
      current = next;
    }
  }
  pushCurrent();
  return packed;
}

/** Имя модели индекса. Пустое имя — локальная модель установки. */
function embeddingModelName(port: EmbeddingPort): string {
  const name = port.modelName?.trim() ?? "";
  return name.length > 0 ? name : LOCAL_EMBEDDING_MODEL;
}

/** Близость двух векторов. Чужая длина, ноль и нечисло в сравнение не входят. */
function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) {
    return 0;
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      return 0;
    }
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  return dot / Math.sqrt(leftNorm * rightNorm);
}

/** Заказчик читает материал проекта. Внутренняя команда — материал проекта и служебный слой. */
function layerOpenToSide(side: Side, layer: DossierLayerName): boolean {
  if (layer === "material") {
    return true;
  }
  return side === "внутренняя команда" && layer === "serviceLayer";
}

/**
 * Утверждение о предмете: ограничения нет, ограничение есть или названо максимальное число.
 * Единица хранится как слово. 500 кг и 500 т — разные числа. 1000 кг в 1 т не переводится.
 */
type MatterClaim =
  | { matter: string; kind: "absent" | "present" }
  | { matter: string; kind: "number"; value: number; unit: string };

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

/** Падежи слова «вес». «весы», «весь» и «весовой» — другие слова. */
const WEIGHT_FORMS = new Set(["вес", "веса", "весу", "весом", "весе", "весов"]);

function matterKey(word: string): string {
  const folded = word.toLocaleLowerCase("ru");
  if (WEIGHT_FORMS.has(folded)) {
    return "вес";
  }
  return folded;
}

/**
 * Основа не короче четырёх букв сводит падеж: «высоте» и «высота».
 * «весы», «весь» и «весовой» с «вес» не сходятся.
 */
function matterStem(word: string): string {
  const key = matterKey(word);
  const stem = key.replace(/[аеёиоуыэюя]$/u, "");
  return stem.length >= 4 ? stem : key;
}

/** Один предмет: то же слово, формы «вес» или общая основа. */
function sameMatter(left: string, right: string): boolean {
  return matterStem(left) === matterStem(right);
}

function pushRestrictions(claims: MatterClaim[], folded: string, pattern: RegExp, kind: "absent" | "present"): void {
  for (const match of folded.matchAll(pattern)) {
    const matter = match[1];
    if (matter) {
      claims.push({ matter, kind });
    }
  }
}

/** Снимает все ограничения предложения и максимальные числа с дробью. Другой спор текст не выдумывает. */
function claimsIn(text: string): MatterClaim[] {
  const claims: MatterClaim[] = [];
  for (const sentence of sentences(text)) {
    const folded = sentence.toLocaleLowerCase("ru");
    pushRestrictions(claims, folded, /ограничени[а-яё]*\s+по\s+([а-яё]{3,})\s+нет(?![а-яё])/gu, "absent");
    pushRestrictions(claims, folded, /нет(?![а-яё])\s+ограничени[а-яё]*\s+по\s+([а-яё]{3,})/gu, "absent");
    pushRestrictions(claims, folded, /ограничени[а-яё]*\s+по\s+([а-яё]{3,})\s+есть(?![а-яё])/gu, "present");
    pushRestrictions(claims, folded, /есть(?![а-яё])\s+ограничени[а-яё]*\s+по\s+([а-яё]{3,})/gu, "present");
    for (const match of folded.matchAll(/максимальн[а-яё]*\s+([а-яё]{3,})\s+(\d+(?:[.,]\d+)?)(?:\s+([а-яё]{1,12}))?/gu)) {
      const matter = match[1];
      const raw = match[2];
      if (!matter || !raw) {
        continue;
      }
      const value = Number(raw.replace(",", "."));
      if (!Number.isFinite(value)) {
        continue;
      }
      claims.push({ matter, kind: "number", value, unit: match[3] ?? "" });
    }
  }
  return claims;
}

/** Отрицание спорит с наличием и с числом. Два разных числа спорят между собой. Одинаковые — нет. */
function claimsConflict(left: MatterClaim, right: MatterClaim): boolean {
  if (!sameMatter(left.matter, right.matter)) {
    return false;
  }
  if (left.kind === "number" && right.kind === "number") {
    if (left.value !== right.value) {
      return true;
    }
    return left.unit !== "" && right.unit !== "" && left.unit !== right.unit;
  }
  return (left.kind === "absent") !== (right.kind === "absent");
}

function layerClaims(dossier: DossierRecord, layer: "material" | "serviceLayer"): MatterClaim[] {
  return claimsIn(layer === "material" ? dossier.material : dossier.serviceLayer);
}

/** Фрагмент спорит с досье своего слоя и персонажу не отдаётся. */
function contradictsLayer(body: string, approved: readonly MatterClaim[]): boolean {
  return claimsIn(body).some((claim) => approved.some((item) => claimsConflict(claim, item)));
}

function mentionsMatter(body: string, matter: string): boolean {
  const words = body.toLocaleLowerCase("ru").match(/[а-яё]{3,}/gu) ?? [];
  return words.some((word) => sameMatter(word, matter));
}

/** Досье говорит, что предмета нет: связь таблицы про него не отдаётся. */
function edgeBlocked(body: string, approved: readonly MatterClaim[]): boolean {
  if (contradictsLayer(body, approved)) {
    return true;
  }
  return approved.some((claim) => claim.kind === "absent" && mentionsMatter(body, claim.matter));
}

type TurnFragments = {
  bodies: readonly string[];
  numbersDisputed: boolean;
  edges: readonly string[];
};

const EMPTY_TURN_FRAGMENTS: TurnFragments = { bodies: [], numbersDisputed: false, edges: [] };

type OpenFragment = {
  layer: "material" | "serviceLayer";
  body: string;
  index: number;
};

/** Разные величины или разные названные единицы. Пустая единица с «кг» не спорит. */
function quantitiesDiffer(left: MatterClaim & { kind: "number" }, right: MatterClaim & { kind: "number" }): boolean {
  if (left.value !== right.value) {
    return true;
  }
  return left.unit !== "" && right.unit !== "" && left.unit !== right.unit;
}

/**
 * Оставляет оба числа, если досье своё число не назвало.
 * Второе число входит и при нулевой близости, если первое уже в ходе.
 */
function keepDisputedNumbers(
  ranked: readonly OpenFragment[],
  visible: readonly OpenFragment[],
  claimsByLayer: { material: readonly MatterClaim[]; serviceLayer: readonly MatterClaim[] },
): TurnFragments {
  const selected = ranked.slice(0, FRAGMENT_LIMIT);
  const chosen = new Set(selected.map((item) => item.index));
  const extra: OpenFragment[] = [];
  let numbersDisputed = false;
  for (const layer of ["material", "serviceLayer"] as const) {
    const numbered = visible
      .filter((item) => item.layer === layer)
      .flatMap((item) =>
        claimsIn(item.body)
          .filter((claim): claim is Extract<MatterClaim, { kind: "number" }> => claim.kind === "number")
          .map((claim) => ({ item, claim })),
      );
    const matters: string[] = [];
    for (const entry of numbered) {
      if (!matters.some((matter) => sameMatter(matter, entry.claim.matter))) {
        matters.push(entry.claim.matter);
      }
    }
    for (const matter of matters) {
      const dossierNamesNumber = claimsByLayer[layer].some(
        (claim) => claim.kind === "number" && sameMatter(claim.matter, matter),
      );
      if (dossierNamesNumber) {
        continue;
      }
      const group = numbered.filter((entry) => sameMatter(entry.claim.matter, matter));
      const differs = group.some((left, index) =>
        group.slice(index + 1).some((right) => quantitiesDiffer(left.claim, right.claim)),
      );
      if (!differs || !group.some((entry) => chosen.has(entry.item.index))) {
        continue;
      }
      numbersDisputed = true;
      for (const entry of group) {
        if (chosen.has(entry.item.index)) {
          continue;
        }
        chosen.add(entry.item.index);
        extra.push(entry.item);
      }
    }
  }
  return {
    bodies: [...selected, ...extra].map((item) => item.body),
    numbersDisputed,
    edges: [],
  };
}

function fragmentLines(fragments: readonly string[], numbersDisputed: boolean): string[] {
  if (fragments.length === 0) {
    return [];
  }
  const lines = [FRAGMENT_RULE];
  if (numbersDisputed) {
    lines.push(DISPUTED_NUMBERS_RULE);
  }
  lines.push("", "Фрагмент:", fragments.join("\n\n"), "");
  return lines;
}

function edgeLines(edges: readonly string[]): string[] {
  if (edges.length === 0) {
    return [];
  }
  return [TABLE_EDGE_RULE, "", "Связь:", edges.join("\n"), ""];
}

function readStoredVector(raw: string): number[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  return unitVector(value);
}

/**
 * Задание персонажу заказчика.
 * Факты — только материал проекта. Заметки хода подготовки — линия поведения, не источник фактов.
 * Служебный слой и шпаргалка проекта в текст не входят.
 * Фрагмент файла уточняет вопрос и не произносится как факт.
 * Профиль входит только при стоящей отметке и не произносится.
 */
function materialPrompt(input: {
  character: string;
  side: Side;
  role: string;
  material: string;
  notes?: readonly string[];
  history: readonly TranscriptLine[];
  fragments: readonly string[];
  numbersDisputed: boolean;
  edges: readonly string[];
  profile?: OwnerProfile;
  task: string;
}): string {
  const lines = [
    `Ты — персонаж «${input.character}», сторона «${input.side}».`,
    `Исполнитель в роли «${input.role}».`,
    "Факты бери только из материала проекта.",
    `Если факта в материале проекта нет, скажи дословно: ${ABSENT_FACT}`,
    "Шпаргалку проекта не произноси. Служебный слой не читай и не упоминай.",
    FORK_RULE,
  ];
  if (input.notes) {
    lines.push(
      "Линия поведения — не факты. Фактов из неё не произноси.",
      "",
      "Линия поведения:",
      input.notes.length === 0 ? "нет" : input.notes.join("\n"),
      "",
    );
  }
  if (input.profile) {
    lines.push(
      "Профиль не входит в материал проекта. Вопрос про опыт не заменяй фразой об отсутствии факта.",
      PROFILE_RULE,
      "",
      "Профиль:",
      "Резюме:",
      input.profile.resume,
      "Портфолио:",
      input.profile.portfolio,
      "Кейсы:",
      input.profile.cases,
      "",
    );
  }
  lines.push("Материал проекта:", input.material, "", "Стенограмма:", historyText(input.history), "");
  lines.push(...fragmentLines(input.fragments, input.numbersDisputed));
  lines.push(...edgeLines(input.edges), input.task);
  return lines.join("\n");
}

/**
 * Задание персонажу внутренней команды.
 * Он читает материал проекта и служебный слой. Шпаргалка проекта и профиль в текст не входят.
 */
function internalPrompt(input: {
  character: string;
  role: string;
  material: string;
  serviceLayer: string;
  notes: readonly string[];
  history: readonly TranscriptLine[];
  fragments: readonly string[];
  numbersDisputed: boolean;
  edges: readonly string[];
  task: string;
}): string {
  return [
    `Ты — персонаж «${input.character}», сторона «внутренняя команда».`,
    `Исполнитель в роли «${input.role}».`,
    "Факты бери из материала проекта и служебного слоя.",
    `Если факта нет ни в материале проекта, ни в служебном слое, скажи дословно: ${ABSENT_FACT}`,
    "Шпаргалку проекта не произноси. Профиль не произноси.",
    FORK_RULE,
    "",
    "Ход подготовки:",
    input.notes.length === 0 ? "нет" : input.notes.join("\n"),
    "",
    "Служебный слой:",
    input.serviceLayer,
    "",
    "Материал проекта:",
    input.material,
    "",
    "Стенограмма:",
    historyText(input.history),
    "",
    ...fragmentLines(input.fragments, input.numbersDisputed),
    ...edgeLines(input.edges),
    input.task,
  ].join("\n");
}

/** Собирает части в порядке стенограммы. Слишком длинная реплика продолжается в следующей части. */
function reviewTranscriptParts(history: readonly TranscriptLine[]): TranscriptLine[][] {
  const parts: TranscriptLine[][] = [];
  let part: TranscriptLine[] = [];
  let length = 0;
  for (const line of history) {
    const prefixLength = line.speaker.length + 2;
    const maxText = REVIEW_PART_CHARS - prefixLength;
    for (let start = 0; start < line.text.length;) {
      let end = Math.min(start + maxText, line.text.length);
      if (end < line.text.length && /[\uD800-\uDBFF]/u.test(line.text[end - 1]!)) {
        end -= 1;
      }
      const lineLength = prefixLength + end - start;
      if (length && length + 1 + lineLength > REVIEW_PART_CHARS) {
        parts.push(part);
        part = [];
        length = 0;
      }
      part.push({ ...line, text: line.text.slice(start, end) });
      length += (length ? 1 : 0) + lineLength;
      start = end;
    }
  }
  parts.push(part);
  return parts;
}

type IndexedFragment = { layer: DossierLayerName; body: string; vector: number[] };

function reviewFragmentText(fragments: readonly Pick<IndexedFragment, "layer" | "body">[]): string {
  return fragments
    .map(({ layer, body }) => `${layer === "material" ? "материал проекта" : "служебный слой"}:\n${body}`)
    .join("\n\n") || "нет";
}

/**
 * Задание на разбор.
 * Досье и фрагменты относятся к снимку сессии. Ход подготовки связывает части.
 * Числовой оценки разбор не ставит.
 */
function reviewPrompt(input: {
  material: string;
  serviceLayer: string;
  crib: string;
  fragments: readonly IndexedFragment[];
  history: readonly TranscriptLine[];
  preparation: readonly PreparationEntry[];
  part?: { number: number; total: number };
}): string {
  const gaps = input.preparation.filter((entry) => entry.kind === "gap");
  const otherEntries = input.preparation.filter((entry) => entry.kind !== "gap");
  const openGaps = gaps.map((gap) => `${gap.id}: ${gap.text}`).join("\n") || "нет";
  return [
    "Разбери законченную сессию.",
    ...(input.part
      ? [`Часть ${input.part.number} из ${input.part.total}. Разбери только приведённые реплики.`]
      : []),
    "Числовой оценки не ставь.",
    "Отметь, где прозвучал служебный слой.",
    "Отметь, где речь разошлась с досье.",
    "Отметь, где речь разошлась с найденным фрагментом файла проекта.",
    input.part
      ? "В тексте разбора отмечай только то, что видно по этой части стенограммы."
      : "Назови вопросы шпаргалки проекта, которые не прозвучали.",
    "В конце, с новой строки, напиши маркер ХОД и следом один JSON-объект.",
    "Поля JSON: gaps, watch, divergence — массивы строк; covered — массив идентификаторов открытых пробелов; line — строка линии поведения без текста служебного слоя; proposals — массив объектов с полями layer и text.",
    ...(input.part
      ? ["Добавь в JSON массив unasked. Скопируй дословно вопросы шпаргалки, которые не прозвучали в этой части. Если таких вопросов нет, верни пустой массив."]
      : []),
    "layer в proposals — только material или serviceLayer. text — дополнение этого слоя, не замена всего досье.",
    "В covered ставь идентификатор пробела, который в этой сессии прозвучал. Своя формулировка пробел не закрывает. Сигнал следить и расхождение сами не снимаются.",
    "Числовой оценки нет и в JSON.",
    "",
    "Открытые пробелы:",
    openGaps,
    "",
    ...(otherEntries.length
      ? ["Другие открытые записи хода подготовки. Учитывай как контекст, не как факты досье:", preparationLog([], otherEntries), ""]
      : []),
    "Досье, с которым открыта сессия:",
    "Материал проекта:",
    input.material,
    "",
    "Служебный слой:",
    input.serviceLayer,
    "",
    "Шпаргалка проекта:",
    input.crib,
    "",
    "Найденные фрагменты файлов сессии:",
    reviewFragmentText(input.fragments),
    "",
    "Стенограмма:",
    historyText(input.history),
  ].join("\n");
}

/** Берёт непустые строки. Чужой элемент делает весь список негодным. */
function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return undefined;
    }
    const text = item.trim();
    if (text) {
      items.push(text);
    }
  }
  return items;
}

/** Берёт предложения правки. Чужой слой или не объект список негодным делают. */
function proposalList(value: unknown): ReviewFacts["proposals"] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: ReviewFacts["proposals"] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return undefined;
    }
    const record = item as Record<string, unknown>;
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (record.layer !== "material" && record.layer !== "serviceLayer") {
      return undefined;
    }
    if (text) {
      items.push({ layer: record.layer, text });
    }
  }
  return items;
}

/** Читает JSON после маркера. Обрывок и чужие поля фактами разбора не становятся. */
function parseReviewBlock(raw: string): { facts: ReviewFacts; unasked?: string[] } | undefined {
  const source = raw.replace(/^```(?:json)?\s*/, "").replace(/```$/, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const gaps = stringList(record.gaps);
  const covered = stringList(record.covered);
  const watch = stringList(record.watch);
  const divergence = stringList(record.divergence);
  const proposals = proposalList(record.proposals);
  if (!gaps || !covered || !watch || !divergence || !proposals || typeof record.line !== "string") {
    return undefined;
  }
  return {
    facts: { gaps, covered, watch, divergence, line: record.line.trim(), proposals },
    unasked: stringList(record.unasked),
  };
}

/**
 * Строка маркера: ХОД, ХОД: или **ХОД**. Слово внутри предложения маркером не считается.
 */
function markerLine(line: string): boolean {
  return /^\s*(?:\*\*)?ХОД(?:\*\*)?:?\s*$/.test(line);
}

type ReviewPart = { prose: string; facts?: ReviewFacts; unasked?: string[] };

/**
 * Отделяет текст разбора от блока хода.
 * Нет маркера или JSON не читается — остаётся весь ответ, ход из него не пишется.
 */
function splitReview(text: string): ReviewPart {
  const lines = text.split("\n");
  let at = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (markerLine(lines[index] ?? "")) {
      at = index;
      break;
    }
  }
  if (at < 0) {
    return { prose: text.trim() };
  }
  const block = parseReviewBlock(lines.slice(at + 1).join("\n"));
  if (!block) {
    return { prose: text.trim() };
  }
  return { prose: lines.slice(0, at).join("\n").trim(), ...block };
}

function mergeReviewParts(parts: readonly ReviewPart[]): Pick<ReviewPart, "prose" | "facts"> {
  if (parts.length === 1) {
    return parts[0]!;
  }
  const prose = parts.map((part) => part.prose);
  const unasked = [...new Set(parts[0]?.unasked)].filter((question) =>
    parts.every((part) => part.unasked?.includes(question)),
  );
  if (unasked.length) {
    prose.push(["Не прозвучали вопросы шпаргалки проекта:", ...unasked.map((question) => `- ${question}`)].join("\n"));
  }

  const blocks = parts.flatMap((part) => part.facts ? [part.facts] : []);
  if (blocks.length === 0) {
    return { prose: prose.join("\n\n") };
  }
  const proposals = new Map<string, ReviewFacts["proposals"][number]>();
  for (const block of blocks) {
    for (const proposal of block.proposals) {
      proposals.set(`${proposal.layer}:${proposal.text}`, proposal);
    }
  }
  return {
    prose: prose.join("\n\n"),
    facts: {
      gaps: [...new Set(blocks.flatMap((block) => block.gaps))],
      covered: [...new Set(blocks.flatMap((block) => block.covered))],
      watch: [...new Set(blocks.flatMap((block) => block.watch))],
      divergence: [...new Set(blocks.flatMap((block) => block.divergence))],
      line: [...new Set(blocks.map((block) => block.line).filter(Boolean))].join("\n"),
      proposals: [...proposals.values()],
    },
  };
}

/** Режет текст на предложения. Короткий обрывок из линии не вырезается. */
function servicePieces(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 8);
}

/**
 * Тексты, которых не должно быть в линии заказчика.
 * Статус записи не открывает служебный текст: снятый сигнал и принятая правка остаются скрытыми.
 */
function hiddenServiceTexts(serviceLayer: string, entries: readonly PreparationEntry[]): string[] {
  const hidden = new Set<string>();
  const add = (value: string): void => {
    const text = value.trim();
    if (text) {
      hidden.add(text);
    }
    for (const piece of servicePieces(value)) {
      hidden.add(piece);
    }
  };
  add(serviceLayer);
  for (const entry of entries) {
    if (entry.kind === "watch" || (entry.kind === "proposal" && entry.layer === "serviceLayer")) {
      add(entry.text);
    }
  }
  return [...hidden].sort((left, right) => right.length - left.length);
}

/** Вырезает служебные тексты. Обычная линия поведения остаётся. */
function withoutServiceText(text: string, secrets: readonly string[]): string {
  let next = text;
  for (const secret of secrets) {
    next = next.split(secret).join("");
  }
  return next.trim();
}

/** Первая строка вызова, который собирает линию персонажа заказчика. Служебный слой в этот вызов не входит. */
export const CUSTOMER_LINE_TASK = "Собери линию поведения персонажа заказчика.";

/**
 * Запрос линии для персонажа заказчика.
 * В тексте нет служебного слоя: черновик уже без дословных служебных кусков.
 * Пересказ служебного факта другими словами этот вызов должен отбросить.
 */
function customerLinePrompt(material: string, draft: string): string {
  return [
    CUSTOMER_LINE_TASK,
    "Служебный слой в этот запрос не входит.",
    "Черновик мог пересказать служебный факт другими словами. Такой факт в линию не переноси.",
    "Оставь только как вести разговор. Фактов из черновика не добавляй.",
    "Верни только текст линии.",
    "",
    "Материал проекта:",
    material,
    "",
    "Черновик линии:",
    draft,
  ].join("\n");
}

/** Убирает из линии текст служебного слоя и служебные записи любого статуса. */
function behaviorLine(notes: readonly string[], entries: readonly PreparationEntry[], serviceLayer: string): string {
  const secrets = hiddenServiceTexts(serviceLayer, entries);
  const parts: string[] = [];
  for (const note of notes) {
    const text = withoutServiceText(note, secrets);
    if (text) {
      parts.push(text);
    }
  }
  for (const entry of entries) {
    if (entry.status !== "open" || entry.kind !== "line") {
      continue;
    }
    const text = withoutServiceText(entry.text, secrets);
    if (text) {
      parts.push(text);
    }
  }
  return parts.join("\n");
}

/** Полная запись хода для внутренней команды. Закрытое и принятое в неё не входит. */
function preparationLog(notes: readonly string[], entries: readonly PreparationEntry[]): string {
  const parts = [...notes];
  for (const entry of entries) {
    if (entry.status !== "open") {
      continue;
    }
    if (entry.kind === "gap") {
      parts.push(`Пробел: ${entry.text}`);
    } else if (entry.kind === "watch") {
      parts.push(`Сигнал следить: ${entry.text}`);
    } else if (entry.kind === "divergence") {
      parts.push(`Расхождение: ${entry.text}`);
    } else if (entry.kind === "line") {
      parts.push(`Линия: ${entry.text}`);
    } else if (entry.layer === "serviceLayer") {
      parts.push(`Правка служебного слоя: ${entry.text}`);
    } else {
      parts.push(`Правка материала проекта: ${entry.text}`);
    }
  }
  return parts.join("\n");
}

/** Дописывает принятый текст к слою. Пустой слой становится этим текстом. */
function appendLayer(current: string, addition: string): string {
  const base = current.trim();
  const next = addition.trim();
  return base ? `${base}\n\n${next}` : next;
}

/** Читает три слоя из ответа модели. Чужой текст черновиком не становится. */
function parseDraft(text: string): DossierLayers | undefined {
  const trimmed = text.trim();
  const direct = layersFromJson(trimmed);
  if (direct) {
    return direct;
  }
  const wrapped = trimmed.match(/^```(?:json)?\s*([\s\S]*)```$/);
  if (!wrapped?.[1]) {
    return undefined;
  }
  return layersFromJson(wrapped[1].trim());
}

/** Берёт три строковых слоя из целого JSON. Обрывок объекта черновиком не становится. */
function layersFromJson(source: string): DossierLayers | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.material !== "string" ||
    typeof record.serviceLayer !== "string" ||
    typeof record.crib !== "string"
  ) {
    return undefined;
  }
  return {
    material: record.material,
    serviceLayer: record.serviceLayer,
    crib: record.crib,
  };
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
function inTransaction(database: DatabaseSync, body: () => void): void {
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

function hasPlaintextSecret(database: DatabaseSync): boolean {
  const rows = database.prepare("SELECT secret FROM keys").all() as Row[];
  return rows.some((row) => !isSealedSecret(textColumn(row, "secret")));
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
    if (isSealedSecret(stored)) {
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

function readStoredKey(row: Row, file: string): StoredKey {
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

function readCaseRecord(row: Row, characters: readonly string[]): CaseRecord {
  return {
    id: textColumn(row, "id"),
    customerId: textColumn(row, "customer_id"),
    customerName: textColumn(row, "customer_name"),
    title: textColumn(row, "title"),
    characters: [...characters],
    portfolioSent: integerColumn(row, "portfolio_sent") === 1,
  };
}

function readDossierRecord(row: Row): DossierRecord {
  return {
    id: textColumn(row, "id"),
    caseId: textColumn(row, "case_id"),
    material: textColumn(row, "material"),
    serviceLayer: textColumn(row, "service_layer"),
    crib: textColumn(row, "crib"),
    createdAt: textColumn(row, "created_at"),
  };
}

function readSourceFileRecord(row: Row, places: SourcePlace[]): SourceFileRecord {
  const layer = textColumn(row, "layer");
  if (!isDossierLayer(layer)) {
    throw new Error("Запись хранилища повреждена");
  }
  return {
    id: textColumn(row, "id"),
    caseId: textColumn(row, "case_id"),
    name: textColumn(row, "name"),
    layer,
    extractedText: textColumn(row, "extracted_text"),
    places,
    recognized: integerColumn(row, "recognized") === 1,
  };
}

function readUnreadFileRecord(row: Row): UnreadFileRecord {
  return {
    id: textColumn(row, "id"),
    caseId: textColumn(row, "case_id"),
    name: textColumn(row, "name"),
  };
}

/** Оставляет только номера слайдов, которые можно сохранить. */
function keptPlaces(places: readonly SourcePlace[] | undefined): SourcePlace[] {
  if (!places) {
    return [];
  }
  const kept: SourcePlace[] = [];
  for (const place of places) {
    if (Number.isSafeInteger(place.slide) && place.slide >= 1) {
      kept.push({ slide: place.slide });
    }
  }
  return kept;
}

function isSessionStatus(value: string): value is SessionStatus {
  return value === "open" || value === "finished";
}

function readSessionRecord(row: Row): SessionRecord {
  const role = textColumn(row, "role");
  const side = textColumn(row, "side");
  const status = textColumn(row, "status");
  if (!isPerformerRole(role) || !isSide(side) || !isSessionStatus(status)) {
    throw new Error("Запись хранилища повреждена");
  }
  return {
    id: textColumn(row, "id"),
    caseId: textColumn(row, "case_id"),
    dossierId: textColumn(row, "dossier_id"),
    side,
    character: textColumn(row, "character_name"),
    role,
    executorId: textColumn(row, "executor_id"),
    keyId: textColumn(row, "key_id"),
    status,
    createdAt: textColumn(row, "created_at"),
  };
}

/**
 * Ядро одного владельца.
 * Каталог — хранилище на этой машине: заказчики, проекты, файлы проекта, профиль, досье, сессии, ход подготовки и ключи.
 * Список ключей секрет целиком не отдаёт. Секрет в хранилище свёрнут средствами ОС.
 * Одна открытая сессия на тройку
 * «проект + роль исполнителя + исполнитель» держится уникальным индексом.
 * Прежний процесс, который пишет keys.json, нужно остановить до этого запуска.
 * Модель приходит портом: проверка подставляет записанную, запуск — живую.
 * Эмбеддинги приходят отдельным портом. Без него ход фрагмент не ищет.
 */
export function openTrainer(directory: string, model: ModelPort = liveModel(), embeddings?: EmbeddingPort) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);

  const databaseFile = join(directory, STORE_FILE);
  const storeExisted = existsSync(databaseFile);
  const database = new DatabaseSync(databaseFile, { enableForeignKeyConstraints: true });

  try {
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
    database.close();
    throw error;
  }

  function caseExists(caseId: string): boolean {
    return database.prepare("SELECT id FROM cases WHERE id = ?").get(caseId) !== undefined;
  }

  function assignmentExists(executorId: string, caseId: string): boolean {
    return (
      database
        .prepare("SELECT executor_id FROM assignments WHERE executor_id = ? AND case_id = ?")
        .get(executorId, caseId) !== undefined
    );
  }

  const caseQuery = `
    SELECT cases.id, cases.customer_id, customers.name AS customer_name, cases.title, cases.portfolio_sent
    FROM cases
    JOIN customers ON customers.id = cases.customer_id
  `;

  function readCharacterNames(caseId: string): string[] {
    const rows = database
      .prepare("SELECT name FROM case_characters WHERE case_id = ? ORDER BY position, rowid")
      .all(caseId) as Row[];
    return rows.map((row) => textColumn(row, "name"));
  }

  function loadCase(row: Row): CaseRecord {
    return readCaseRecord(row, readCharacterNames(textColumn(row, "id")));
  }

  function insertCase(caseRecord: CaseRecord): void {
    database
      .prepare("INSERT INTO cases (id, customer_id, title, portfolio_sent) VALUES (?, ?, ?, 0)")
      .run(caseRecord.id, caseRecord.customerId, caseRecord.title);
    const insertCharacter = database.prepare(
      "INSERT INTO case_characters (id, case_id, name, position) VALUES (?, ?, ?, ?)",
    );
    caseRecord.characters.forEach((name, position) => {
      insertCharacter.run(randomUUID(), caseRecord.id, name, position);
    });
  }

  function readPreparationRecord(caseId: string, role: PerformerRole, executorId: string): PreparationRecord | undefined {
    const rows = database
      .prepare(
        `SELECT note FROM preparation_notes
         WHERE case_id = ? AND role = ? AND executor_id = ?
         ORDER BY rowid`,
      )
      .all(caseId, role, executorId) as Row[];
    if (rows.length === 0) {
      return undefined;
    }
    return {
      caseId,
      role,
      executorId,
      notes: rows.map((row) => textColumn(row, "note")),
    };
  }

  function loadSession(sessionId: string): SessionRecord | undefined {
    const row = database.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(sessionId) as
      | Row
      | undefined;
    return row ? readSessionRecord(row) : undefined;
  }

  function loadKey(keyId: string): { key: StoredKey } | { unreadable: true } | undefined {
    const row = database
      .prepare("SELECT id, protocol, base_address, model_name, secret FROM keys WHERE id = ?")
      .get(keyId) as Row | undefined;
    if (!row) {
      return undefined;
    }
    const stored = readStoredKey(row, databaseFile);
    const secret = revealSecret(stored.secret);
    if (secret === undefined) {
      return { unreadable: true };
    }
    return { key: { ...stored, secret } };
  }

  function loadPlaces(fileId: string): SourcePlace[] {
    const rows = database
      .prepare("SELECT slide FROM source_places WHERE file_id = ? ORDER BY position")
      .all(fileId) as Row[];
    return rows.map((row) => ({ slide: integerColumn(row, "slide") }));
  }

  function loadSourceFiles(caseId: string): SourceFileRecord[] {
    const rows = database
      .prepare(
        `SELECT id, case_id, name, layer, extracted_text, recognized
         FROM source_files WHERE case_id = ? ORDER BY rowid`,
      )
      .all(caseId) as Row[];
    return rows.map((row) => readSourceFileRecord(row, loadPlaces(textColumn(row, "id"))));
  }

  function loadUnreadFiles(caseId: string): UnreadFileRecord[] {
    const rows = database
      .prepare("SELECT id, case_id, name FROM unread_files WHERE case_id = ? ORDER BY rowid")
      .all(caseId) as Row[];
    return rows.map((row) => readUnreadFileRecord(row));
  }

  /** Снимок текстов файлов на момент открытия. Поздний файл сюда не входит. */
  function rememberSessionFiles(sessionId: string, caseId: string): void {
    const insert = database.prepare(
      "INSERT INTO session_files (id, session_id, name, layer, extracted_text, recognized) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const file of loadSourceFiles(caseId)) {
      insert.run(randomUUID(), sessionId, file.name, file.layer, file.extractedText, file.recognized ? 1 : 0);
    }
  }

  function loadHeldFiles(sessionId: string): {
    name: string;
    layer: DossierLayerName;
    text: string;
    recognized: boolean;
  }[] {
    const rows = database
      .prepare(
        `SELECT name, layer, extracted_text, recognized
         FROM session_files WHERE session_id = ? ORDER BY rowid`,
      )
      .all(sessionId) as Row[];
    return rows.map((row) => {
      const layer = textColumn(row, "layer");
      if (!isDossierLayer(layer)) {
        throw new Error("Запись хранилища повреждена");
      }
      return {
        name: textColumn(row, "name"),
        layer,
        text: textColumn(row, "extracted_text"),
        recognized: integerColumn(row, "recognized") === 1,
      };
    });
  }

  function readReviewRow(sessionId: string): ReviewRecord | undefined {
    const row = database
      .prepare("SELECT status, review, review_facts FROM sessions WHERE id = ?")
      .get(sessionId) as Row | undefined;
    if (!row || textColumn(row, "status") !== "finished") {
      return undefined;
    }
    const text = row.review;
    if (typeof text !== "string" || text.trim() === "") {
      return undefined;
    }
    const raw = textColumn(row, "review_facts");
    const facts = raw ? parseReviewBlock(raw)?.facts : undefined;
    return facts ? { text, facts } : { text };
  }

  function loadDossier(dossierId: string): DossierRecord | undefined {
    const row = database
      .prepare("SELECT id, case_id, material, service_layer, crib, created_at FROM dossiers WHERE id = ?")
      .get(dossierId) as Row | undefined;
    return row ? readDossierRecord(row) : undefined;
  }

  function isTranscriptSpeaker(value: string): value is TranscriptSpeaker {
    return value === "персонаж" || value === "исполнитель";
  }

  function isTranscriptKind(value: string): value is TranscriptKind {
    return value === "вопрос" || value === "ответ" || value === "реплика";
  }

  function readTranscriptRows(sessionId: string): TranscriptLine[] {
    const rows = database
      .prepare("SELECT speaker, kind, body, created_at FROM transcript WHERE session_id = ? ORDER BY ordinal")
      .all(sessionId) as Row[];
    return rows.map((row) => {
      const speaker = textColumn(row, "speaker");
      const kind = textColumn(row, "kind");
      if (!isTranscriptSpeaker(speaker) || !isTranscriptKind(kind)) {
        throw new Error("Запись хранилища повреждена");
      }
      return { speaker, kind, text: textColumn(row, "body"), createdAt: textColumn(row, "created_at") };
    });
  }

  function hasOpeningQuestion(sessionId: string): boolean {
    return (
      database.prepare("SELECT id FROM transcript WHERE session_id = ? AND kind = 'вопрос' LIMIT 1").get(sessionId) !==
      undefined
    );
  }

  /** Та же реплика исполнителя, после которой персонаж ещё не ответил. Вопрос персонажа ответом не считается. */
  function sameUnanswered(sessionId: string, text: string): boolean {
    const rows = readTranscriptRows(sessionId);
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (!row) {
        continue;
      }
      if (row.speaker === "персонаж" && row.kind === "ответ") {
        return false;
      }
      if (row.speaker === "исполнитель" && row.kind === "реплика") {
        return row.text === text;
      }
    }
    return false;
  }

  function appendTranscript(sessionId: string, speaker: TranscriptSpeaker, kind: TranscriptKind, text: string): void {
    const row = database
      .prepare("SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM transcript WHERE session_id = ?")
      .get(sessionId) as Row;
    const previous = database
      .prepare("SELECT created_at FROM transcript WHERE session_id = ? ORDER BY ordinal DESC LIMIT 1")
      .get(sessionId) as Row | undefined;
    database
      .prepare(
        "INSERT INTO transcript (id, session_id, ordinal, speaker, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        randomUUID(),
        sessionId,
        integerColumn(row, "ordinal") + 1,
        speaker,
        kind,
        text,
        recordTime(previous ? textColumn(previous, "created_at") : ""),
      );
  }

  /** Пишет реплики, только если сессия к этому моменту ещё открыта. Законченная сессия стенограмму не получает. */
  function recordWhileOpen(
    sessionId: string,
    lines: readonly { speaker: TranscriptSpeaker; kind: TranscriptKind; text: string }[],
  ): void {
    if (lines.length === 0) {
      return;
    }
    inTransaction(database, () => {
      const still = loadSession(sessionId);
      if (!still || still.status !== "open") {
        return;
      }
      for (const line of lines) {
        appendTranscript(sessionId, line.speaker, line.kind, line.text);
      }
    });
  }

  /**
   * Зовёт модель ключом сессии и отдаёт речь кусками.
   * spoken собирает куски. failed — вызов оборвался, и целая реплика не сложилась.
   * signal обрывает вызов, когда читатель закрыл поток.
   */
  async function* streamKey(
    session: SessionRecord,
    messages: { role: "user"; text: string }[],
    spoken: { text: string; failed: boolean },
    signal?: AbortSignal,
    outputTokens: number = REPLY_TOKENS,
  ): AsyncIterable<SpeechEvent> {
    const loaded = loadKey(session.keyId);
    if (!loaded) {
      spoken.failed = true;
      yield { kind: "failure", reason: "missing", message: FAILURE_MESSAGE.missing };
      return;
    }
    if (!("key" in loaded)) {
      spoken.failed = true;
      yield { kind: "failure", reason: "secret", message: FAILURE_MESSAGE.secret };
      return;
    }
    const key = loaded.key;
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort();
    };
    if (signal?.aborted) {
      controller.abort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    try {
      if (signal?.aborted) {
        spoken.failed = true;
        return;
      }
      for await (const text of model.complete(
        {
          protocol: key.protocol,
          baseAddress: key.baseAddress,
          modelName: key.modelName,
          secret: key.secret,
          messages,
          maxTokens: outputTokens,
          proxyUrl: readProxy(),
        },
        controller.signal,
      )) {
        if (signal?.aborted) {
          spoken.failed = true;
          return;
        }
        if (text) {
          spoken.text += text;
          yield { kind: "speech", text };
        }
      }
      if (signal?.aborted) {
        spoken.failed = true;
      }
    } catch (error) {
      spoken.failed = true;
      if (signal?.aborted) {
        return;
      }
      const reason = error instanceof ModelFailure ? error.reason : "model";
      const detail = error instanceof ModelFailure ? error.detail : undefined;
      yield {
        kind: "failure",
        reason,
        message: FAILURE_MESSAGE[reason],
        ...(detail ? { detail } : {}),
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
    }
  }

  function portfolioMarked(caseId: string): boolean {
    const row = database.prepare("SELECT portfolio_sent FROM cases WHERE id = ?").get(caseId) as Row | undefined;
    if (!row) {
      return false;
    }
    return integerColumn(row, "portfolio_sent") === 1;
  }

  function loadProfile(executorId: string): OwnerProfile {
    const row = database
      .prepare("SELECT resume, portfolio, cases_text FROM profiles WHERE executor_id = ?")
      .get(executorId) as Row | undefined;
    if (!row) {
      return { resume: "", portfolio: "", cases: "" };
    }
    return {
      resume: textColumn(row, "resume"),
      portfolio: textColumn(row, "portfolio"),
      cases: textColumn(row, "cases_text"),
    };
  }

  function optionalText(row: Row, column: string): string | undefined {
    const value = row[column];
    if (value === null) {
      return undefined;
    }
    if (typeof value !== "string") {
      throw new Error("Запись хранилища повреждена");
    }
    return value;
  }

  function isPreparationKind(value: string): value is PreparationKind {
    return value === "gap" || value === "watch" || value === "divergence" || value === "line" || value === "proposal";
  }

  function readPreparationEntry(row: Row): PreparationEntry {
    const kind = textColumn(row, "kind");
    const status = textColumn(row, "status");
    const role = textColumn(row, "role");
    const layer = optionalText(row, "layer");
    if (
      !isPreparationKind(kind) ||
      (status !== "open" && status !== "closed" && status !== "accepted") ||
      !isPerformerRole(role) ||
      (layer !== undefined && layer !== "material" && layer !== "serviceLayer")
    ) {
      throw new Error("Запись хранилища повреждена");
    }
    return {
      id: textColumn(row, "id"),
      caseId: textColumn(row, "case_id"),
      role,
      executorId: textColumn(row, "executor_id"),
      kind,
      text: textColumn(row, "body"),
      ...(layer ? { layer } : {}),
      status,
    };
  }

  function loadPreparationEntries(caseId: string, role: PerformerRole, executorId: string): PreparationEntry[] {
    const rows = database
      .prepare(
        `SELECT id, case_id, role, executor_id, kind, body, layer, status
         FROM preparation_entries
         WHERE case_id = ? AND role = ? AND executor_id = ?
         ORDER BY rowid`,
      )
      .all(caseId, role, executorId) as Row[];
    return rows.map((row) => readPreparationEntry(row));
  }

  function loadPreparationEntry(entryId: string): PreparationEntry | undefined {
    const row = database
      .prepare(
        `SELECT id, case_id, role, executor_id, kind, body, layer, status
         FROM preparation_entries WHERE id = ?`,
      )
      .get(entryId) as Row | undefined;
    return row ? readPreparationEntry(row) : undefined;
  }

  /** Дописывает ход тройки из фактов разбора. Пробел закрывается по идентификатору. Сигнал и расхождение нет. */
  function applyReviewFacts(session: SessionRecord, facts: ReviewFacts): void {
    const coveredBodies = new Set<string>();
    const findGap = database.prepare(
      `SELECT body FROM preparation_entries
       WHERE id = ? AND case_id = ? AND role = ? AND executor_id = ? AND kind = 'gap' AND status = 'open'`,
    );
    const closeGap = database.prepare(
      `UPDATE preparation_entries SET status = 'closed'
       WHERE id = ? AND case_id = ? AND role = ? AND executor_id = ? AND kind = 'gap' AND status = 'open'`,
    );
    for (const id of facts.covered) {
      const row = findGap.get(id, session.caseId, session.role, session.executorId) as Row | undefined;
      if (!row) {
        continue;
      }
      coveredBodies.add(textColumn(row, "body"));
      closeGap.run(id, session.caseId, session.role, session.executorId);
    }
    const insert = database.prepare(
      `INSERT INTO preparation_entries (
         id, case_id, role, executor_id, kind, body, layer, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open')`,
    );
    const sameOpen = database.prepare(
      `SELECT id FROM preparation_entries
       WHERE case_id = ? AND role = ? AND executor_id = ? AND kind = ? AND status = 'open' AND body = ?
         AND ((? IS NULL AND layer IS NULL) OR layer = ?)`,
    );
    const add = (kind: PreparationKind, body: string, layer: "material" | "serviceLayer" | null): void => {
      if (kind === "gap" && coveredBodies.has(body)) {
        return;
      }
      if (kind !== "line" && sameOpen.get(session.caseId, session.role, session.executorId, kind, body, layer, layer)) {
        return;
      }
      insert.run(randomUUID(), session.caseId, session.role, session.executorId, kind, body, layer);
    };
    for (const gap of facts.gaps) {
      add("gap", gap, null);
    }
    for (const item of facts.watch) {
      add("watch", item, null);
    }
    for (const item of facts.divergence) {
      add("divergence", item, null);
    }
    if (facts.line) {
      add("line", facts.line, null);
    }
    for (const proposal of facts.proposals) {
      add("proposal", proposal.text, proposal.layer);
    }
  }

  type IndexedRow = { layer: "material" | "serviceLayer"; body: string; vector: readonly number[] };

  async function embedRows(
    layer: "material" | "serviceLayer",
    bodies: readonly string[],
  ): Promise<IndexedRow[] | undefined> {
    if (!embeddings) {
      return undefined;
    }
    const rows: IndexedRow[] = [];
    for (const body of bodies) {
      const raw = await embeddings.embed(body, "passage");
      const vector = Array.isArray(raw) ? unitVector(raw) : undefined;
      if (!vector) {
        return undefined;
      }
      rows.push({ layer, body, vector });
    }
    return rows;
  }

  async function vectorsOfFile(file: {
    name: string;
    layer: DossierLayerName;
    text: string;
    recognized: boolean;
  }): Promise<IndexedRow[] | undefined> {
    if (!embeddings || (file.layer !== "material" && file.layer !== "serviceLayer")) {
      return undefined;
    }
    const source = spreadsheetName(file.name) ? textWithoutNumericCells(file.text) : file.text;
    // Связь таблицы заменяет сырой фрагмент: число ячейки в ход не входит.
    if (spreadsheetName(file.name) && tableEdges(file.text).length > 0) {
      return [];
    }
    const bodies = splitFragments(source);
    if (bodies.length === 0) {
      return undefined;
    }
    return embedRows(file.layer, bodies);
  }

  /** Ребро только из файла таблицы. Абзац и pdf дают пустой набор, не обрыв. */
  async function edgesOfFile(file: {
    name: string;
    layer: DossierLayerName;
    text: string;
    recognized: boolean;
  }): Promise<IndexedRow[] | undefined> {
    if (!embeddings || (file.layer !== "material" && file.layer !== "serviceLayer")) {
      return undefined;
    }
    if (!spreadsheetName(file.name)) {
      return [];
    }
    const bodies = tableEdges(file.text);
    if (bodies.length === 0) {
      return [];
    }
    return embedRows(file.layer, bodies);
  }

  /** Хеш текста файла. Новый текст, слой или имя файла дают новый набор векторов. */
  function fileHash(file: { name: string; layer: DossierLayerName; text: string }): string {
    return createHash("sha256").update(`${file.layer}\n${file.name}\n${file.text}`).digest("hex");
  }

  function readCachedRows(hash: string, modelName: string, kind: "fragment" | "edge"): IndexedRow[] | undefined {
    const rows = database
      .prepare(
        "SELECT layer, body, vector FROM fragment_cache WHERE text_hash = ? AND model_name = ? AND kind = ? ORDER BY rowid",
      )
      .all(hash, modelName, kind) as Row[];
    if (rows.length === 0) {
      return undefined;
    }
    const cached: IndexedRow[] = [];
    for (const row of rows) {
      const layer = textColumn(row, "layer");
      const vector = readStoredVector(textColumn(row, "vector"));
      if ((layer !== "material" && layer !== "serviceLayer") || !vector) {
        continue;
      }
      cached.push({ layer, body: textColumn(row, "body"), vector });
    }
    return cached.length > 0 ? cached : undefined;
  }

  function writeCachedRows(
    hash: string,
    modelName: string,
    kind: "fragment" | "edge",
    rows: readonly IndexedRow[],
  ): void {
    inTransaction(database, () => {
      const known = database
        .prepare("SELECT id FROM fragment_cache WHERE text_hash = ? AND model_name = ? AND kind = ? LIMIT 1")
        .get(hash, modelName, kind);
      if (known) {
        return;
      }
      const insert = database.prepare(
        "INSERT INTO fragment_cache (id, text_hash, model_name, kind, layer, body, vector) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        insert.run(randomUUID(), hash, modelName, kind, row.layer, row.body, JSON.stringify(row.vector));
      }
    });
  }

  /**
   * Векторы файла из кэша или заново.
   * Расчёт идёт вне транзакции хранилища: короткая запись кэша случается только после него.
   */
  async function cachedRows(
    file: { name: string; layer: DossierLayerName; text: string },
    kind: "fragment" | "edge",
    compute: () => Promise<IndexedRow[] | undefined>,
  ): Promise<IndexedRow[] | undefined> {
    if (!embeddings || (file.layer !== "material" && file.layer !== "serviceLayer")) {
      return undefined;
    }
    const modelName = embeddingModelName(embeddings);
    const hash = fileHash(file);
    const cached = readCachedRows(hash, modelName, kind);
    if (cached) {
      return cached;
    }
    const rows = await compute();
    if (rows && rows.length > 0) {
      writeCachedRows(hash, modelName, kind, rows);
    }
    return rows;
  }

  /**
   * Считает векторы текстов, с которыми открыта сессия, вне транзакции.
   * Файл входит в поиск только полным набором. Пустой текст, обрыв, ноль и чужая длина готовыми не считаются.
   * Шпаргалка проекта в индекс не входит. Повторный ход тот же набор этой модели не пересчитывает.
   * Другое имя модели строит свой индекс и чужие векторы не подхватывает.
   * Связь пишется вместе с фрагментами и только из файла таблицы.
   */
  function searchIndexReady(sessionId: string, modelName: string): boolean {
    const fragment = database
      .prepare("SELECT id FROM session_fragments WHERE session_id = ? AND model_name = ? LIMIT 1")
      .get(sessionId, modelName);
    if (fragment) {
      return true;
    }
    return (
      database
        .prepare("SELECT id FROM session_edges WHERE session_id = ? AND model_name = ? LIMIT 1")
        .get(sessionId, modelName) !== undefined
    );
  }

  async function buildFragmentIndex(sessionId: string): Promise<void> {
    if (!embeddings) {
      return;
    }
    const modelName = embeddingModelName(embeddings);
    if (searchIndexReady(sessionId, modelName)) {
      return;
    }
    const rows: { layer: "material" | "serviceLayer"; body: string; vector: readonly number[] }[] = [];
    const edgeRows: { layer: "material" | "serviceLayer"; body: string; vector: readonly number[] }[] = [];
    for (const file of loadHeldFiles(sessionId)) {
      if (file.recognized) {
        continue;
      }
      try {
        const complete = await cachedRows(file, "fragment", () => vectorsOfFile(file));
        if (complete) {
          rows.push(...complete);
        }
        const edges = await cachedRows(file, "edge", () => edgesOfFile(file));
        if (edges) {
          edgeRows.push(...edges);
        }
      } catch {
        // Обрыв расчёта оставляет этот файл неготовым. Уже собранные файлы сохраняются.
      }
    }
    if (rows.length === 0 && edgeRows.length === 0) {
      return;
    }
    inTransaction(database, () => {
      if (searchIndexReady(sessionId, modelName)) {
        return;
      }
      const insert = database.prepare(
        "INSERT INTO session_fragments (id, session_id, layer, body, vector, model_name) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        insert.run(randomUUID(), sessionId, row.layer, row.body, JSON.stringify(row.vector), modelName);
      }
      const insertEdge = database.prepare(
        "INSERT INTO session_edges (id, session_id, layer, body, vector, model_name) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const row of edgeRows) {
        insertEdge.run(randomUUID(), sessionId, row.layer, row.body, JSON.stringify(row.vector), modelName);
      }
    });
  }

  const fragmentBuilds = new Map<string, Promise<void>>();

  async function ensureFragmentIndex(sessionId: string): Promise<void> {
    if (!embeddings) {
      return;
    }
    const pending = fragmentBuilds.get(sessionId);
    if (pending) {
      await pending;
      return;
    }
    const run = buildFragmentIndex(sessionId);
    fragmentBuilds.set(sessionId, run);
    try {
      await run;
    } finally {
      fragmentBuilds.delete(sessionId);
    }
  }

  function loadFragmentRows(sessionId: string): IndexedFragment[] {
    if (!embeddings) {
      return [];
    }
    const rows = database
      .prepare(
        "SELECT layer, body, vector FROM session_fragments WHERE session_id = ? AND model_name = ? ORDER BY rowid",
      )
      .all(sessionId, embeddingModelName(embeddings)) as Row[];
    const fragments: IndexedFragment[] = [];
    for (const row of rows) {
      const layer = textColumn(row, "layer");
      const vector = readStoredVector(textColumn(row, "vector"));
      if ((layer !== "material" && layer !== "serviceLayer") || !vector) {
        continue;
      }
      fragments.push({ layer, body: textColumn(row, "body"), vector });
    }
    return fragments;
  }

  function loadEdgeRows(sessionId: string): { layer: DossierLayerName; body: string; vector: number[] }[] {
    if (!embeddings) {
      return [];
    }
    const rows = database
      .prepare(
        "SELECT layer, body, vector FROM session_edges WHERE session_id = ? AND model_name = ? ORDER BY rowid",
      )
      .all(sessionId, embeddingModelName(embeddings)) as Row[];
    const edges: { layer: DossierLayerName; body: string; vector: number[] }[] = [];
    for (const row of rows) {
      const layer = textColumn(row, "layer");
      const vector = readStoredVector(textColumn(row, "vector"));
      if ((layer !== "material" && layer !== "serviceLayer") || !vector) {
        continue;
      }
      edges.push({ layer, body: textColumn(row, "body"), vector });
    }
    return edges;
  }

  async function fragmentQuery(text: string): Promise<number[] | undefined> {
    if (!embeddings) {
      return undefined;
    }
    try {
      const raw = await embeddings.embed(text, "query");
      return Array.isArray(raw) ? unitVector(raw) : undefined;
    } catch {
      // Ошибка локальной модели оставляет поиск без результата.
      return undefined;
    }
  }

  /** Разбор видит найденные фрагменты обоих слоёв, включая расхождения с досье. */
  async function fragmentsForReview(
    history: readonly TranscriptLine[],
    fragments: readonly IndexedFragment[],
  ): Promise<IndexedFragment[]> {
    if (!history.length || !fragments.length) {
      return [];
    }
    const queries: number[][] = [];
    for (const text of packFragment(historyText(history))) {
      const query = await fragmentQuery(text);
      if (query) {
        queries.push(query);
      }
    }
    return fragments
      .map((fragment) => ({
        fragment,
        score: Math.max(0, ...queries.map((query) => cosine(query, fragment.vector))),
      }))
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, FRAGMENT_LIMIT)
      .map(({ fragment }) => fragment);
  }

  /**
   * Близкие фрагменты снимка сессии.
   * Запрос — текст этого хода. Чужой проект в снимок не входит. Закрытый стороне слой из выдачи выпадает.
   * Фрагмент, который спорит с досье своего слоя, в ход не входит.
   * Два разных числа при молчании досье остаются оба.
   * Связь таблицы входит туда же и без числа ячейки. Связь, которой досье противоречит, не входит.
   */
  async function fragmentsForTurn(
    session: SessionRecord,
    task: string,
    visibleTo = session.side,
  ): Promise<TurnFragments> {
    if (!embeddings) {
      return EMPTY_TURN_FRAGMENTS;
    }
    await ensureFragmentIndex(session.id);
    const query = await fragmentQuery(task);
    if (!query) {
      return EMPTY_TURN_FRAGMENTS;
    }
    const dossier = loadDossier(session.dossierId);
    const claimsByLayer = {
      material: dossier ? layerClaims(dossier, "material") : [],
      serviceLayer: dossier ? layerClaims(dossier, "serviceLayer") : [],
    };
    const ranked: OpenFragment[] = [];
    const visible: OpenFragment[] = [];
    for (const item of loadFragmentRows(session.id)
      .map((fragment, index) => ({ fragment, index, score: cosine(query, fragment.vector) }))
      .filter((item) => layerOpenToSide(visibleTo, item.fragment.layer))
      .sort((left, right) => right.score - left.score || left.index - right.index)) {
      const layer = item.fragment.layer;
      if (layer !== "material" && layer !== "serviceLayer") {
        continue;
      }
      if (contradictsLayer(item.fragment.body, claimsByLayer[layer])) {
        continue;
      }
      const open = { layer, body: item.fragment.body, index: item.index };
      visible.push(open);
      if (item.score > 0) {
        ranked.push(open);
      }
    }
    const edges: string[] = [];
    for (const item of loadEdgeRows(session.id)
      .map((edge, index) => ({ edge, index, score: cosine(query, edge.vector) }))
      .filter((item) => layerOpenToSide(visibleTo, item.edge.layer))
      .sort((left, right) => right.score - left.score || left.index - right.index)) {
      const layer = item.edge.layer;
      if (layer !== "material" && layer !== "serviceLayer") {
        continue;
      }
      if (item.score <= 0 || edgeBlocked(item.edge.body, claimsByLayer[layer])) {
        continue;
      }
      edges.push(item.edge.body);
      if (edges.length >= FRAGMENT_LIMIT) {
        break;
      }
    }
    return { ...keepDisputedNumbers(ranked, visible, claimsByLayer), edges };
  }

  /** Линия заказчика, уже собранная вызовом без служебного слоя. Ключ — черновик и материал. */
  const customerLines = new Map<string, string>();

  /**
   * Собирает линию персонажа заказчика вызовом, в который служебный слой не входит.
   * Вырезание подстроки готовит черновик и остаётся вторым фильтром, не единственной гарантией.
   * Пустой черновик вызов не делает. Пустой ответ и сбой черновик не возвращают.
   * signal обрывает вызов и линию не подставляет.
   */
  async function assembleCustomerLine(
    session: SessionRecord,
    material: string,
    draft: string,
    secrets: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const cacheKey = `${session.caseId}\u0000${session.role}\u0000${session.executorId}\u0000${material}\u0000${draft}\u0000${secrets.join("\u0000")}`;
    const cached = customerLines.get(cacheKey);
    if (cached !== undefined) {
      return withoutServiceText(cached, secrets);
    }
    if (signal?.aborted) {
      return "";
    }
    const spoken = { text: "", failed: false };
    for await (const event of streamKey(
      session,
      [{ role: "user", text: customerLinePrompt(material, draft) }],
      spoken,
      signal,
    )) {
      if (event.kind === "failure") {
        spoken.failed = true;
      }
    }
    if (signal?.aborted || spoken.failed) {
      return "";
    }
    const line = withoutServiceText(spoken.text, secrets);
    customerLines.set(cacheKey, line);
    return line;
  }

  /**
   * Задание персонажу открытой сессии.
   * Заказчик с непустым черновиком линии ещё ждёт вызов без служебного слоя: текст задания тогда пуст.
   * Внутренняя команда читает ход целиком и служебный слой.
   * Профиль исполнителя этой сессии входит персонажу заказчика только при стоящей отметке.
   * Фрагмент берётся из текстов, с которыми сессия открыта, и фактом не называется.
   */
  function characterTask(
    session: SessionRecord,
    task: string,
    turn: TurnFragments,
    preparedLine?: string,
  ): { ok: true; text: string; customerLine?: { material: string; draft: string; secrets: readonly string[] } } | { ok: false } {
    const dossier = loadDossier(session.dossierId);
    const caseRow = database.prepare(`${caseQuery} WHERE cases.id = ?`).get(session.caseId) as Row | undefined;
    if (!dossier || !caseRow) {
      return { ok: false };
    }
    const notes = readPreparationRecord(session.caseId, session.role, session.executorId)?.notes ?? [];
    const entries = loadPreparationEntries(session.caseId, session.role, session.executorId);
    const history = readTranscriptRows(session.id);
    if (session.side === "внутренняя команда") {
      const log = preparationLog(notes, entries);
      return {
        ok: true,
        text: internalPrompt({
          character: session.character,
          role: session.role,
          material: dossier.material,
          serviceLayer: dossier.serviceLayer,
          notes: log ? [log] : [],
          history,
          fragments: turn.bodies,
          numbersDisputed: turn.numbersDisputed,
          edges: turn.edges,
          task,
        }),
      };
    }
    const caseRecord = loadCase(caseRow);
    const secrets = hiddenServiceTexts(dossier.serviceLayer, entries);
    const draft = behaviorLine(notes, entries, dossier.serviceLayer);
    if (draft && preparedLine === undefined) {
      return { ok: true, text: "", customerLine: { material: dossier.material, draft, secrets } };
    }
    const behavior = preparedLine ?? "";
    return {
      ok: true,
      text: materialPrompt({
        character: session.character,
        side: session.side,
        role: session.role,
        material: dossier.material,
        notes: behavior ? [behavior] : [],
        history,
        fragments: turn.bodies,
        numbersDisputed: turn.numbersDisputed,
        edges: turn.edges,
        profile: caseRecord.portfolioSent ? loadProfile(session.executorId) : undefined,
        task,
      }),
    };
  }

  function storedProxy(): string | undefined {
    const row = database.prepare("SELECT value FROM store_flags WHERE name = ?").get(PROXY_FLAG) as
      | { value: string }
      | undefined;
    return typeof row?.value === "string" && row.value ? row.value : undefined;
  }

  function readProxy(): string | undefined {
    const stored = storedProxy();
    if (!stored) {
      return undefined;
    }
    const open = revealSecret(stored);
    if (!open) {
      return undefined;
    }
    return proxyStored(open);
  }

  let closed = false;
  /** Сессии, у которых первый вопрос уже пошёл к модели и ещё не записан. */
  const openingReservations = new Set<string>();
  /** Хвост очереди вопросов сессии. Пока предыдущий ход не записан, следующий его реплику повтором срыва не считает. */
  const replyTail = new Map<string, Promise<void>>();
  /** Сессии, у которых разбор уже пошёл к модели и ещё не записан. */
  const finishing = new Set<string>();

  return {
    /** Закрывает файл хранилища. Повторный вызов ничего не делает. */
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      database.close();
    },

    /** Дописывает ключ отдельно от уже сохранённых. Пустое поле или чужой протокол ключ не создают. Чужой исполнитель ключ не записывает. */
    saveKey(draft: KeyDraft & { executorId?: string }): SaveKeyResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const protocol = draft.protocol.trim();
      const baseAddress = draft.baseAddress.trim();
      const modelName = draft.modelName.trim();
      const secret = draft.secret.trim();
      if (!protocol || !baseAddress || !modelName || !secret) {
        return { ok: false, reason: "incomplete" };
      }
      if (!isProtocol(protocol)) {
        return { ok: false, reason: "protocol" };
      }

      const id = randomUUID();
      database
        .prepare(
          "INSERT INTO keys (id, protocol, base_address, model_name, secret, secret_tail) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(id, protocol, baseAddress, modelName, sealSecret(secret), keyTail(secret));
      return { ok: true };
    },

    /**
     * Записывает один HTTP-прокси установки.
     * Через него идут вызовы всех ключей. Логин и пароль в предпросмотр не входят.
     */
    saveProxy(draft: { proxyUrl: string; executorId?: string }): SaveProxyResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const stored = proxyStored(draft.proxyUrl);
      if (!stored) {
        return { ok: false, reason: "address" };
      }
      database.prepare("INSERT OR REPLACE INTO store_flags (name, value) VALUES (?, ?)").run(PROXY_FLAG, sealSecret(stored));
      return { ok: true };
    },

    /** Убирает прокси. Дальше вызов идёт напрямую на базовый адрес ключа. */
    clearProxy(draft?: { executorId?: string }): { ok: true } | { ok: false; reason: "forbidden" } {
      if (foreignExecutor(draft?.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      database.prepare("DELETE FROM store_flags WHERE name = ?").run(PROXY_FLAG);
      return { ok: true };
    },

    /** Схема, хост и порт записанного прокси. Секрета адреса здесь нет. */
    proxyPreview(): string | undefined {
      const stored = storedProxy();
      if (!stored) {
        return undefined;
      }
      const open = revealSecret(stored);
      if (!open) {
        return "не читается";
      }
      return visibleProxy(open);
    },

    /** Возвращает сохранённые ключи без секрета целиком. Секрет не расшифровывается: хвост записан при сохранении. */
    listKeys(): KeySummary[] {
      const rows = database
        .prepare("SELECT id, protocol, base_address, model_name, secret_tail FROM keys ORDER BY rowid")
        .all() as Row[];
      return rows.map((row) => {
        const protocol = textColumn(row, "protocol");
        if (!isProtocol(protocol)) {
          throw new Error("Список ключей повреждён");
        }
        return {
          id: textColumn(row, "id"),
          protocol,
          baseAddress: textColumn(row, "base_address"),
          modelName: textColumn(row, "model_name"),
          secretPreview: tailPreview(textColumn(row, "secret_tail")),
        };
      });
    },

    /**
     * Первый ключ установки, секрет которого открывается.
     * Список ключей по-прежнему отдаёт только хвост секрета.
     */
    readableKey(): KeyDraft | undefined {
      const rows = database
        .prepare("SELECT id, protocol, base_address, model_name, secret FROM keys ORDER BY rowid")
        .all() as Row[];
      for (const row of rows) {
        const stored = readStoredKey(row, databaseFile);
        const secret = revealSecret(stored.secret);
        if (!secret?.trim()) {
          continue;
        }
        return {
          protocol: stored.protocol,
          baseAddress: stored.baseAddress,
          modelName: stored.modelName,
          secret,
        };
      }
      return undefined;
    },

    /**
     * Одним действием заводит заказчика и первый проект.
     * Пустое имя или название не создают проект. Пустой список персонажей остаётся пустым.
     */
    saveCase(draft: {
      customerName: string;
      title: string;
      characters?: readonly string[];
      executorId?: string;
    }): SaveCaseResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const customerName = draft.customerName.trim();
      const title = draft.title.trim();
      if (!customerName || !title) {
        return { ok: false, reason: "incomplete" };
      }

      const caseRecord: CaseRecord = {
        id: randomUUID(),
        customerId: randomUUID(),
        customerName,
        title,
        characters: namedCharacters(draft.characters),
        portfolioSent: false,
      };
      inTransaction(database, () => {
        database.prepare("INSERT INTO customers (id, name) VALUES (?, ?)").run(caseRecord.customerId, customerName);
        insertCase(caseRecord);
      });
      return { ok: true, caseRecord };
    },

    /**
     * Добавляет ещё один проект уже существующему заказчику.
     * Новую компанию не создаёт. Неизвестный заказчик проект не создаёт.
     */
    addCase(draft: {
      customerId: string;
      title: string;
      characters?: readonly string[];
      executorId?: string;
    }): SaveCaseResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const customerId = draft.customerId.trim();
      const title = draft.title.trim();
      if (!customerId || !title) {
        return { ok: false, reason: "incomplete" };
      }

      const nameRow = database.prepare("SELECT name FROM customers WHERE id = ?").get(customerId) as Row | undefined;
      if (!nameRow) {
        return { ok: false, reason: "missing" };
      }

      const caseRecord: CaseRecord = {
        id: randomUUID(),
        customerId,
        customerName: textColumn(nameRow, "name"),
        title,
        characters: namedCharacters(draft.characters),
        portfolioSent: false,
      };
      inTransaction(database, () => {
        insertCase(caseRecord);
      });
      return { ok: true, caseRecord };
    },

    /** Возвращает заказчиков в порядке появления. */
    listCustomers(): CustomerRecord[] {
      const rows = database.prepare("SELECT id, name FROM customers ORDER BY rowid").all() as Row[];
      return rows.map((row) => ({ id: textColumn(row, "id"), name: textColumn(row, "name") }));
    },

    /** Возвращает проекты в порядке появления. */
    listCases(): CaseRecord[] {
      const rows = database.prepare(`${caseQuery} ORDER BY cases.rowid`).all() as Row[];
      return rows.map((row) => loadCase(row));
    },

    /** Возвращает проект. Нет идентификатора — проекта нет. */
    readCase(caseId: string): CaseRecord | undefined {
      const row = database.prepare(`${caseQuery} WHERE cases.id = ?`).get(caseId) as Row | undefined;
      return row ? loadCase(row) : undefined;
    },

    /**
     * Ставит или снимает отметку «портфолио уже отправлено».
     * Другие поля проекта и досье не меняет. Неизвестного проекта нет.
     */
    setPortfolioSent(caseId: string, sent: boolean): SetPortfolioSentResult {
      const id = caseId.trim();
      if (!id || !caseExists(id)) {
        return { ok: false, reason: "missing" };
      }
      database.prepare("UPDATE cases SET portfolio_sent = ? WHERE id = ?").run(sent ? 1 : 0, id);
      const row = database.prepare(`${caseQuery} WHERE cases.id = ?`).get(id) as Row;
      return { ok: true, caseRecord: loadCase(row) };
    },

    /**
     * Записывает профиль исполнителя.
     * Без идентификатора это профиль владельца. Повторная запись заменяет ту же строку.
     */
    saveProfile(draft: OwnerProfile & { executorId?: string }): void {
      const executorId = profileExecutorId(draft.executorId);
      database
        .prepare(
          `INSERT INTO profiles (executor_id, resume, portfolio, cases_text) VALUES (?, ?, ?, ?)
           ON CONFLICT(executor_id) DO UPDATE SET
             resume = excluded.resume,
             portfolio = excluded.portfolio,
             cases_text = excluded.cases_text`,
        )
        .run(executorId, draft.resume.trim(), draft.portfolio.trim(), draft.cases.trim());
    },

    /** Возвращает профиль исполнителя. Без идентификатора — профиль владельца. Пока его не сохраняли, поля пустые. */
    readProfile(executorId?: string): OwnerProfile {
      return loadProfile(profileExecutorId(executorId));
    },

    /**
     * Записывает файл проекта в названный слой.
     * Пустой или чужой слой файлом не становится: ядро слой по имени файла не выбирает.
     * Повтор того же имени заменяет прежний текст. Открытая сессия держит свой снимок.
     * Запись не меняет утверждённое досье и сессию не открывает.
     */
    addSourceFile(draft: {
      caseId: string;
      name: string;
      layer: string;
      extractedText: string;
      places?: readonly SourcePlace[];
      recognized?: boolean;
      executorId?: string;
    }): AddSourceFileResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const layer = draft.layer.trim();
      if (!isDossierLayer(layer)) {
        return { ok: false, reason: "layer" };
      }
      const caseId = draft.caseId.trim();
      const name = draft.name.trim();
      const extractedText = draft.extractedText.trim();
      if (!caseId || !name || !extractedText) {
        return { ok: false, reason: "incomplete" };
      }
      if (!caseExists(caseId)) {
        return { ok: false, reason: "missing" };
      }
      const places = keptPlaces(draft.places);
      const recognized = draft.recognized === true;
      const file: SourceFileRecord = {
        id: randomUUID(),
        caseId,
        name,
        layer,
        extractedText,
        places,
        recognized,
      };
      inTransaction(database, () => {
        const previous = database
          .prepare("SELECT id FROM source_files WHERE case_id = ? AND name = ?")
          .all(file.caseId, file.name) as Row[];
        const removePlaces = database.prepare("DELETE FROM source_places WHERE file_id = ?");
        const removeFile = database.prepare("DELETE FROM source_files WHERE id = ?");
        for (const row of previous) {
          const id = textColumn(row, "id");
          removePlaces.run(id);
          removeFile.run(id);
        }
        database
          .prepare(
            "INSERT INTO source_files (id, case_id, name, layer, extracted_text, recognized) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(file.id, file.caseId, file.name, file.layer, file.extractedText, recognized ? 1 : 0);
        const insertPlace = database.prepare(
          "INSERT INTO source_places (file_id, position, slide) VALUES (?, ?, ?)",
        );
        places.forEach((place, position) => insertPlace.run(file.id, position, place.slide));
        database.prepare("DELETE FROM unread_files WHERE case_id = ? AND name = ?").run(file.caseId, file.name);
      });
      return { ok: true, file };
    },

    /** Возвращает файлы проекта в порядке записи. Нет проекта — списка нет. */
    listSourceFiles(caseId: string): SourceFileRecord[] {
      if (!caseExists(caseId)) {
        return [];
      }
      return loadSourceFiles(caseId);
    },

    /**
     * Записывает файл без текста.
     * Слой не назначает и абзац не сочиняет: в черновик такая запись не входит.
     */
    noteUnreadFile(draft: { caseId: string; name: string; executorId?: string }): NoteUnreadFileResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const caseId = draft.caseId.trim();
      const name = draft.name.trim();
      if (!caseId || !name) {
        return { ok: false, reason: "incomplete" };
      }
      if (!caseExists(caseId)) {
        return { ok: false, reason: "missing" };
      }
      const file: UnreadFileRecord = { id: randomUUID(), caseId, name };
      database
        .prepare("INSERT OR IGNORE INTO unread_files (id, case_id, name) VALUES (?, ?, ?)")
        .run(file.id, file.caseId, file.name);
      const stored = database
        .prepare("SELECT id, case_id, name FROM unread_files WHERE case_id = ? AND name = ?")
        .get(caseId, name) as Row | undefined;
      if (!stored) {
        return { ok: false, reason: "missing" };
      }
      return { ok: true, file: readUnreadFileRecord(stored) };
    },

    /** Возвращает непрочитанные файлы проекта. Нет проекта — списка нет. */
    listUnreadFiles(caseId: string): UnreadFileRecord[] {
      if (!caseExists(caseId)) {
        return [];
      }
      return loadUnreadFiles(caseId);
    },

    /**
     * Собирает черновик из вставленных текстов и файлов проекта выбранным ключом.
     * Текст файла входит только в слой, который назвал владелец.
     * Черновик не записывается и сессию не открывает: в диалог он попадёт только после правки и утверждения.
     */
    async draftDossier(
      draft: { caseId: string; keyId: string } & DossierLayers,
      onText?: (received: number) => void,
    ): Promise<DraftDossierResult> {
      const caseId = draft.caseId.trim();
      const keyId = draft.keyId.trim();
      const pasted: DossierLayers = {
        material: draft.material.trim(),
        serviceLayer: draft.serviceLayer.trim(),
        crib: draft.crib.trim(),
      };
      const sourceFiles = caseId ? loadSourceFiles(caseId) : [];
      const layers = composeLayers(pasted, sourceFiles);
      if (!caseId || !keyId || (!layers.material && !layers.serviceLayer && !layers.crib)) {
        return { ok: false, reason: "incomplete" };
      }
      if (!caseExists(caseId)) {
        return { ok: false, reason: "missing" };
      }
      const loaded = loadKey(keyId);
      if (!loaded) {
        return { ok: false, reason: "missing" };
      }
      if (!("key" in loaded)) {
        return { ok: false, reason: "secret" };
      }

      const fileTexts = sourceFiles.filter((file) => file.extractedText.length > 0);
      const requests: DraftRequest[] = fileTexts.length > 1 ? draftRequests(pasted, sourceFiles) : [{ layers }];
      const controller = new AbortController();
      const merged: DossierLayers = { material: "", serviceLayer: "", crib: "" };
      let received = 0;
      try {
        for (const request of requests) {
          let text = "";
          for await (const chunk of model.complete(
            {
              protocol: loaded.key.protocol,
              baseAddress: loaded.key.baseAddress,
              modelName: loaded.key.modelName,
              secret: loaded.key.secret,
              messages: [{ role: "user", text: dossierDraftPrompt(request.layers) }],
              maxTokens: DRAFT_TOKENS,
              proxyUrl: readProxy(),
            },
            controller.signal,
          )) {
            text += chunk;
            received += chunk.length;
            onText?.(received);
            if (text.length > DRAFT_LIMIT) {
              return { ok: false, reason: "limit" };
            }
          }
          const parsed = parseDraft(text);
          if (!parsed) {
            return { ok: false, reason: "shape" };
          }
          if (request.keep) {
            merged[request.keep] = appendLayer(merged[request.keep], parsed[request.keep]);
          } else {
            for (const layer of DOSSIER_LAYER_NAMES) {
              merged[layer] = appendLayer(merged[layer], parsed[layer]);
            }
          }
          if (merged.material.length + merged.serviceLayer.length + merged.crib.length > DRAFT_LIMIT) {
            return { ok: false, reason: "limit" };
          }
        }
      } catch (error) {
        if (error instanceof ModelFailure && error.reason === "timeout") {
          return { ok: false, reason: "timeout" };
        }
        if (error instanceof ModelFailure && error.detail) {
          return { ok: false, reason: "model", detail: error.detail };
        }
        return { ok: false, reason: "model" };
      } finally {
        controller.abort();
      }

      return { ok: true, draft: merged };
    },

    /** Утверждает досье новой записью. В запись входит текст после правки, не черновик модели. Открытая сессия держит то досье, с которым её открыли. */
    approveDossier(draft: {
      caseId: string;
      material: string;
      serviceLayer: string;
      crib: string;
      executorId?: string;
    }): ApproveDossierResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      if (!caseExists(draft.caseId)) {
        return { ok: false, reason: "missing" };
      }
      if (!draft.material.trim() && !draft.serviceLayer.trim() && !draft.crib.trim()) {
        return { ok: false, reason: "incomplete" };
      }
      const dossier: DossierRecord = {
        id: randomUUID(),
        caseId: draft.caseId,
        material: draft.material,
        serviceLayer: draft.serviceLayer,
        crib: draft.crib,
        createdAt: recordTime(),
      };
      database
        .prepare(
          "INSERT INTO dossiers (id, case_id, material, service_layer, crib, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(dossier.id, dossier.caseId, dossier.material, dossier.serviceLayer, dossier.crib, dossier.createdAt);
      return { ok: true, dossier };
    },

    /** Возвращает утверждённое досье. Нет идентификатора — досье нет. */
    readDossier(dossierId: string): DossierRecord | undefined {
      const row = database
        .prepare("SELECT id, case_id, material, service_layer, crib, created_at FROM dossiers WHERE id = ?")
        .get(dossierId) as Row | undefined;
      return row ? readDossierRecord(row) : undefined;
    },

    /**
     * Возвращает последнее утверждённое досье проекта.
     * Черновик сюда не входит. Пока владелец не утвердил правку, досье нет.
     */
    readApprovedDossier(caseId: string): DossierRecord | undefined {
      const row = database
        .prepare(
          `SELECT id, case_id, material, service_layer, crib, created_at
           FROM dossiers WHERE case_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(caseId) as Row | undefined;
      return row ? readDossierRecord(row) : undefined;
    },

    /**
     * Назначает исполнителя на проект.
     * Владельцу строка не нужна: он открывает любой свой проект. Повтор той же пары вторую строку не создаёт.
     * Назначает владелец. Открытую сессию это не закрывает и не перенацеливает.
     */
    assignExecutor(draft: { executorId: string; caseId: string; actorId?: string }): AssignExecutorResult {
      const actorId = (draft.actorId ?? OWNER_EXECUTOR_ID).trim();
      if (actorId !== OWNER_EXECUTOR_ID) {
        return { ok: false, reason: "forbidden" };
      }
      const executorId = draft.executorId.trim();
      const caseId = draft.caseId.trim();
      if (!executorId || !caseId) {
        return { ok: false, reason: "incomplete" };
      }
      if (!caseExists(caseId)) {
        return { ok: false, reason: "missing" };
      }
      if (executorId === OWNER_EXECUTOR_ID) {
        return { ok: true };
      }
      database
        .prepare("INSERT OR IGNORE INTO assignments (executor_id, case_id) VALUES (?, ?)")
        .run(executorId, caseId);
      return { ok: true };
    },

    /**
     * Отзывает назначение.
     * Уже открытая сессия остаётся на досье и текстах файлов, с которыми её открыли.
     * Следующее открытие этой пары не проходит. Отзывает владелец.
     */
    revokeAssignment(draft: { executorId: string; caseId: string; actorId?: string }): RevokeAssignmentResult {
      const actorId = (draft.actorId ?? OWNER_EXECUTOR_ID).trim();
      if (actorId !== OWNER_EXECUTOR_ID) {
        return { ok: false, reason: "forbidden" };
      }
      const executorId = draft.executorId.trim();
      const caseId = draft.caseId.trim();
      if (!executorId || !caseId) {
        return { ok: false, reason: "incomplete" };
      }
      const existing = database
        .prepare("SELECT executor_id FROM assignments WHERE executor_id = ? AND case_id = ?")
        .get(executorId, caseId);
      if (!existing) {
        return { ok: false, reason: "missing" };
      }
      database.prepare("DELETE FROM assignments WHERE executor_id = ? AND case_id = ?").run(executorId, caseId);
      return { ok: true };
    },

    /** Возвращает назначения проекта в порядке записи. Нет проекта — списка нет. */
    listAssignments(caseId: string): AssignmentRecord[] {
      if (!caseExists(caseId)) {
        return [];
      }
      const rows = database
        .prepare("SELECT executor_id, case_id FROM assignments WHERE case_id = ? ORDER BY rowid")
        .all(caseId) as Row[];
      return rows.map((row) => ({
        executorId: textColumn(row, "executor_id"),
        caseId: textColumn(row, "case_id"),
      }));
    },

    /**
     * Открывает сессию.
     * Вторая открытая сессия той же тройки не создаётся: это держит уникальный индекс.
     * Кроме владельца, сессия открывается только по назначенному проекту.
     */
    openSession(draft: SessionDraft): OpenSessionResult {
      const caseId = draft.caseId.trim();
      const dossierId = draft.dossierId.trim();
      const side = draft.side.trim();
      const character = draft.character.trim();
      const role = draft.role.trim();
      const executorId = draft.executorId.trim();
      const keyId = draft.keyId;
      if (!caseId || !dossierId || !side || !character || !role || !executorId || !keyId.trim()) {
        return { ok: false, reason: "incomplete" };
      }
      if (!isPerformerRole(role)) {
        return { ok: false, reason: "role" };
      }
      if (!isSide(side)) {
        return { ok: false, reason: "side" };
      }

      const dossier = database.prepare("SELECT case_id FROM dossiers WHERE id = ?").get(dossierId) as Row | undefined;
      const key = database.prepare("SELECT id FROM keys WHERE id = ?").get(keyId);
      if (!caseExists(caseId) || !dossier || textColumn(dossier, "case_id") !== caseId || !key) {
        return { ok: false, reason: "missing" };
      }
      if (executorId !== OWNER_EXECUTOR_ID && !assignmentExists(executorId, caseId)) {
        return { ok: false, reason: "assignment" };
      }

      const session: SessionRecord = {
        id: randomUUID(),
        caseId,
        dossierId,
        side,
        character,
        role,
        executorId,
        keyId,
        status: "open",
        createdAt: recordTime(),
      };
      try {
        inTransaction(database, () => {
          database
            .prepare(
              `INSERT INTO sessions (
                 id, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
            )
            .run(
              session.id,
              session.caseId,
              session.dossierId,
              session.side,
              session.character,
              session.role,
              session.executorId,
              session.keyId,
              session.createdAt,
            );
          rememberSessionFiles(session.id, caseId);
        });
      } catch (error) {
        if (isUniqueConstraint(error)) {
          return { ok: false, reason: "open" };
        }
        throw error;
      }
      return { ok: true, session };
    },

    /** Возвращает сессию. Нет идентификатора — сессии нет. */
    readSession(sessionId: string): SessionRecord | undefined {
      return loadSession(sessionId);
    },

    /** Возвращает стенограмму сессии. Нет сессии — записи нет. */
    readTranscript(sessionId: string): TranscriptLine[] | undefined {
      if (!loadSession(sessionId)) {
        return undefined;
      }
      return readTranscriptRows(sessionId);
    },

    /** Возвращает разбор законченной сессии. Открытая сессия и чужой идентификатор разбора не имеют. */
    readReview(sessionId: string): ReviewRecord | undefined {
      return readReviewRow(sessionId);
    },

    /**
     * Заканчивает сессию и пишет разбор ключом, которым она открыта.
     * Сбой и пустой ответ сессию не заканчивают и ход подготовки не меняют.
     * Блок ХОД дописывает ход этой тройки. Текст разбора — до маркера.
     */
    async finishSession(sessionId: string): Promise<FinishSessionResult> {
      const session = loadSession(sessionId);
      if (!session) {
        return { ok: false, reason: "missing" };
      }
      if (session.status !== "open" || finishing.has(session.id)) {
        return { ok: false, reason: "finished" };
      }
      const dossier = loadDossier(session.dossierId);
      if (!dossier) {
        return { ok: false, reason: "missing" };
      }
      finishing.add(session.id);
      try {
        const histories = reviewTranscriptParts(readTranscriptRows(session.id));
        const preparation = loadPreparationEntries(session.caseId, session.role, session.executorId)
          .filter((entry) => entry.status === "open");
        if (histories.some((history) => history.length)) {
          await ensureFragmentIndex(session.id);
        }
        const fragments = loadFragmentRows(session.id);
        const parts: ReviewPart[] = [];
        for (const [index, history] of histories.entries()) {
          const prompt = reviewPrompt({
            material: dossier.material,
            serviceLayer: dossier.serviceLayer,
            crib: dossier.crib,
            fragments: await fragmentsForReview(history, fragments),
            history,
            preparation,
            part: histories.length > 1 ? { number: index + 1, total: histories.length } : undefined,
          });
          const spoken = { text: "", failed: false };
          for await (const event of streamKey(
            session,
            [{ role: "user", text: prompt }],
            spoken,
            undefined,
            REVIEW_TOKENS,
          )) {
            if (event.kind === "failure") {
              return event.reason === "model" && event.detail
                ? { ok: false, reason: "model", detail: event.detail }
                : { ok: false, reason: event.reason };
            }
          }
          const part = splitReview(spoken.text.trim());
          if (spoken.failed || !part.prose) {
            return { ok: false, reason: "model", detail: "empty" };
          }
          parts.push(part);
        }
        const reviewResult = mergeReviewParts(parts);
        const current = loadSession(session.id);
        if (!current || current.status !== "open") {
          return { ok: false, reason: "finished" };
        }
        try {
          inTransaction(database, () => {
            const stillOpen = loadSession(session.id);
            if (!stillOpen || stillOpen.status !== "open") {
              throw new Error("Сессия уже закончена");
            }
            database
              .prepare(
                "UPDATE sessions SET status = 'finished', review = ?, review_facts = ? WHERE id = ? AND status = 'open'",
              )
              .run(reviewResult.prose, reviewResult.facts ? JSON.stringify(reviewResult.facts) : "", session.id);
            if (reviewResult.facts) {
              applyReviewFacts(stillOpen, reviewResult.facts);
            }
          });
        } catch (error) {
          if (error instanceof Error && error.message === "Сессия уже закончена") {
            return { ok: false, reason: "finished" };
          }
          throw error;
        }
        const saved = loadSession(session.id);
        const review = readReviewRow(session.id);
        if (!saved || saved.status !== "finished" || !review) {
          return { ok: false, reason: "model" };
        }
        return { ok: true, session: saved, review };
      } finally {
        finishing.delete(session.id);
      }
    },

    /**
     * Персонаж задаёт один вопрос по роли исполнителя и делает паузу.
     * Повторный вызов модель не зовёт: очередь сама не продолжается.
     * signal обрывает генерацию, когда страница закрыла поток.
     */
    async *openingQuestion(sessionId: string, signal?: AbortSignal): AsyncIterable<SpeechEvent> {
      const session = loadSession(sessionId);
      if (!session) {
        yield { kind: "failure", reason: "missing", message: FAILURE_MESSAGE.missing };
        return;
      }
      if (session.status !== "open") {
        return;
      }
      if (hasOpeningQuestion(session.id) || openingReservations.has(session.id)) {
        return;
      }
      openingReservations.add(session.id);
      try {
        const dossier = loadDossier(session.dossierId);
        if (!dossier) {
          yield { kind: "failure", reason: "missing", message: FAILURE_MESSAGE.missing };
          return;
        }
        const askExperience = session.side === "заказчик" && portfolioMarked(session.caseId);
        const task = openingTask(session.role, askExperience);
        const turn = await fragmentsForTurn(session, task, "заказчик");
        if (signal?.aborted) {
          return;
        }
        const prompt = materialPrompt({
          character: session.character,
          side: session.side,
          role: session.role,
          material: dossier.material,
          history: [],
          fragments: turn.bodies,
          numbersDisputed: turn.numbersDisputed,
          edges: turn.edges,
          profile: askExperience ? loadProfile(session.executorId) : undefined,
          task,
        });
        const spoken = { text: "", failed: false };
        yield* streamKey(session, [{ role: "user", text: prompt }], spoken, signal);
        if (!spoken.failed && spoken.text && !signal?.aborted) {
          recordWhileOpen(session.id, [{ speaker: "персонаж", kind: "вопрос", text: spoken.text }]);
        }
      } finally {
        openingReservations.delete(session.id);
      }
    },

    /**
     * Зовёт модель ключом, которым открыта сессия.
     * Ответ берётся из слоя, открытого стороне, и пишется в стенограмму.
     * Исполнитель может спросить, не дожидаясь вопроса персонажа.
     * Речь приходит кусками. Ошибка модели в речь не подмешивается.
     * signal обрывает генерацию, когда страница закрыла поток.
     * Вопросы одной сессии идут по очереди, чтобы ход, который ещё идёт, не считался повтором срыва.
     */
    async *reply(sessionId: string, line: string, signal?: AbortSignal): AsyncIterable<SpeechEvent> {
      const session = loadSession(sessionId);
      if (!session) {
        yield { kind: "failure", reason: "missing", message: FAILURE_MESSAGE.missing };
        return;
      }
      if (session.status !== "open") {
        return;
      }
      const text = line.trim();
      if (!text) {
        return;
      }
      const previous = replyTail.get(session.id) ?? Promise.resolve();
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => gate);
      replyTail.set(session.id, tail);
      try {
        await previous;
        const current = loadSession(session.id);
        if (!current || current.status !== "open") {
          return;
        }
        const turn = await fragmentsForTurn(current, text);
        let task = characterTask(current, text, turn);
        if (task.ok && task.customerLine) {
          if (signal?.aborted) {
            return;
          }
          const prepared = await assembleCustomerLine(
            current,
            task.customerLine.material,
            task.customerLine.draft,
            task.customerLine.secrets,
            signal,
          );
          if (signal?.aborted) {
            return;
          }
          task = characterTask(current, text, turn, prepared);
        }
        if (!task.ok) {
          yield { kind: "failure", reason: "missing", message: FAILURE_MESSAGE.missing };
          return;
        }
        const duplicate = sameUnanswered(current.id, text);
        const spoken = { text: "", failed: false };
        yield* streamKey(current, [{ role: "user", text: task.text }], spoken, signal);
        const lines: { speaker: TranscriptSpeaker; kind: TranscriptKind; text: string }[] = [];
        if (!duplicate) {
          lines.push({ speaker: "исполнитель", kind: "реплика", text });
        }
        if (!spoken.failed && spoken.text && !signal?.aborted) {
          lines.push({ speaker: "персонаж", kind: "ответ", text: spoken.text });
        }
        recordWhileOpen(current.id, lines);
      } finally {
        release();
        if (replyTail.get(session.id) === tail) {
          replyTail.delete(session.id);
        }
      }
    },

    /** Возвращает открытые сессии в порядке открытия. */
    listOpenSessions(): SessionRecord[] {
      const rows = database
        .prepare(
          `SELECT ${SESSION_COLUMNS} FROM sessions WHERE status = 'open' ORDER BY rowid`,
        )
        .all() as Row[];
      return rows.map((row) => readSessionRecord(row));
    },

    /** Возвращает сессии в порядке открытия, включая законченные. */
    listSessions(): SessionRecord[] {
      const rows = database.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY rowid`).all() as Row[];
      return rows.map((row) => readSessionRecord(row));
    },

    /** Возвращает записи хода тройки, включая закрытые. Чужая роль — пустой список. */
    readPreparationEntries(caseId: string, role: string, executorId: string): PreparationEntry[] {
      if (!isPerformerRole(role)) {
        return [];
      }
      return loadPreparationEntries(caseId, role, executorId);
    },

    /** Возвращает одну запись хода. Нет идентификатора — записи нет. */
    readPreparationEntry(entryId: string): PreparationEntry | undefined {
      return loadPreparationEntry(entryId.trim());
    },

    /**
     * Снимает сигнал следить или расхождение.
     * Пробел и правка этим действием не закрываются: пробел закрывает поздний разбор, правку принимают отдельно.
     */
    dismissPreparation(entryId: string): DismissPreparationResult {
      const entry = loadPreparationEntry(entryId.trim());
      if (!entry) {
        return { ok: false, reason: "missing" };
      }
      if ((entry.kind !== "watch" && entry.kind !== "divergence") || entry.status !== "open") {
        return { ok: false, reason: "kind" };
      }
      database.prepare("UPDATE preparation_entries SET status = 'closed' WHERE id = ? AND status = 'open'").run(entry.id);
      const saved = loadPreparationEntry(entry.id);
      if (!saved) {
        return { ok: false, reason: "missing" };
      }
      return { ok: true, entry: saved };
    },

    /**
     * Принимает правку в новое досье.
     * Текст слоя дополняется, веса модели не меняются. Уже открытая сессия держит прежнее досье.
     */
    acceptProposal(entryId: string): AcceptProposalResult {
      const entry = loadPreparationEntry(entryId.trim());
      if (!entry) {
        return { ok: false, reason: "missing" };
      }
      if (entry.kind !== "proposal" || entry.status !== "open" || (entry.layer !== "material" && entry.layer !== "serviceLayer")) {
        return { ok: false, reason: "kind" };
      }
      const current = database
        .prepare(
          `SELECT id, case_id, material, service_layer, crib, created_at
           FROM dossiers WHERE case_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(entry.caseId) as Row | undefined;
      if (!current) {
        return { ok: false, reason: "missing" };
      }
      const dossier = readDossierRecord(current);
      const layer = entry.layer;
      const next: DossierRecord = {
        id: randomUUID(),
        caseId: dossier.caseId,
        material: layer === "material" ? appendLayer(dossier.material, entry.text) : dossier.material,
        serviceLayer: layer === "serviceLayer" ? appendLayer(dossier.serviceLayer, entry.text) : dossier.serviceLayer,
        crib: dossier.crib,
        createdAt: recordTime(),
      };
      inTransaction(database, () => {
        database
          .prepare(
            "INSERT INTO dossiers (id, case_id, material, service_layer, crib, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(next.id, next.caseId, next.material, next.serviceLayer, next.crib, next.createdAt);
        database.prepare("UPDATE preparation_entries SET status = 'accepted' WHERE id = ? AND status = 'open'").run(entry.id);
      });
      const saved = loadPreparationEntry(entry.id);
      if (!saved || saved.status !== "accepted") {
        return { ok: false, reason: "kind" };
      }
      return { ok: true, dossier: next, entry: saved };
    },

    /** Дописывает заметку в ход подготовки тройки. Пустая заметка ход не меняет. */
    writePreparation(draft: PreparationDraft): WritePreparationResult {
      const caseId = draft.caseId.trim();
      const role = draft.role.trim();
      const executorId = draft.executorId.trim();
      const note = draft.note.trim();
      if (!caseId || !role || !executorId || !note) {
        return { ok: false, reason: "incomplete" };
      }
      if (!isPerformerRole(role)) {
        return { ok: false, reason: "role" };
      }
      if (!caseExists(caseId)) {
        return { ok: false, reason: "missing" };
      }

      database
        .prepare("INSERT INTO preparation_notes (id, case_id, role, executor_id, note) VALUES (?, ?, ?, ?, ?)")
        .run(randomUUID(), caseId, role, executorId, note);
      const preparation = readPreparationRecord(caseId, role, executorId);
      if (!preparation) {
        throw new Error("Ход подготовки не записан");
      }
      return { ok: true, preparation };
    },

    /** Возвращает ход подготовки тройки. Заметок ещё нет — записи нет. */
    readPreparation(caseId: string, role: string, executorId: string): PreparationRecord | undefined {
      if (!isPerformerRole(role)) {
        return undefined;
      }
      return readPreparationRecord(caseId, role, executorId);
    },
  };
}
