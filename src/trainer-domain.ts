import type { ModelFailureDetail } from "./model.ts";

/** Протокол ключа: родной Anthropic или совместимый с OpenAI. */
export type Protocol = "anthropic" | "openai-compatible";

/** Роль учётной записи установки в режиме входа. */
export type AccountRole = "администратор" | "руководитель" | "исполнитель";

/** Состояние учётной записи. Последнюю действующую запись администратора не отключают. */
export type AccountState = "действует" | "отключена";

/** Субъект действия режима входа. Приходит из cookie входа, не из поля формы. */
export type EntranceActor = {
  login: string;
  role: AccountRole;
  executorId: string;
};

/** Учётная запись на странице и в ответе. Сверки пароля здесь нет. */
export type AccountSummary = {
  login: string;
  role: AccountRole;
  state: AccountState;
  executorId: string;
};

/** Отказ открыть вход: неверный пароль, неизвестный логин и отключённая запись неразличимы. */
export type OpenEntranceResult =
  | { ok: true; token: string; actor: EntranceActor }
  | { ok: false; reason: "refused" };

/** Отказ завести учётную запись. */
export type CreateAccountResult =
  | { ok: true; account: AccountSummary }
  | { ok: false; reason: "forbidden" | "incomplete" | "role" | "duplicate" | "password" };

/** Отказ первого администратора: он заводится только пока действующих администраторов нет. */
export type FirstAdministratorResult =
  | { ok: true; account: AccountSummary }
  | { ok: false; reason: "forbidden" | "incomplete" | "duplicate" | "password" };

/** Отказ сменить пароль. Короткий пароль прежнюю запись не меняет. */
export type ChangePasswordResult =
  | { ok: true }
  | { ok: false; reason: "forbidden" | "missing" | "password" };

/** Отказ отключить учётную запись по ADR-0026. */
export type DisableAccountResult =
  | { ok: true }
  | { ok: false; reason: "forbidden" | "missing" | "lastAdmin" };

/** Отказ записать профиль: в режиме входа нет субъекта действия. */
export type SaveProfileResult = { ok: true } | { ok: false; reason: "forbidden" };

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

/**
 * Ключ, который можно показать. Хвост секрета виден, только если секрет длиннее четырёх знаков.
 * secretRemoved: секрет удалён, имя осталось в истории завершённых сессий.
 */
export type KeySummary = {
  id: string;
  protocol: Protocol;
  baseAddress: string;
  modelName: string;
  secretPreview: string;
  secretRemoved: boolean;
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
  | { ok: false; reason: "missing" | "forbidden" };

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

/** Файл проекта для перечня. Полного текста и мест слайдов здесь нет. */
export type SourceFileSummary = {
  id: string;
  caseId: string;
  name: string;
  layer: DossierLayerName;
  /** Длина обрезанного текста в единицах UTF-16, как String.length. */
  textUnits: number;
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
  | { ok: true; draft: DossierLayers & { filesRevision: string } }
  | { ok: false; reason: "incomplete" | "missing" | "forbidden" | "timeout" | "secret" | "limit" | "shape" }
  | { ok: false; reason: "model"; detail?: ModelFailureDetail };

/** Утверждённое досье проекта. Сессия хранит его идентификатор. */
export type DossierRecord = {
  /** У старых версий неизвестно, какие файлы вычитал владелец. */
  filesUnknown?: true;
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
  | { ok: false; reason: "missing" | "forbidden" | "incomplete" | "filesChanged" };

/** Сессия. Законченная хранит разбор отдельно от стенограммы. */
export type SessionStatus = "open" | "finished";

/** Сессия по проекту или сессия по роли без проекта. */
export type SessionKind = "project" | "role";

/**
 * Сессия, открытая или уже законченная.
 * У сессии по роли нет проекта, досье и стороны: caseId, dossierId и side пустые.
 * Уточнение и вопросы относятся к сессии по роли; у сессии по проекту они пустые.
 */
export type SessionRecord = {
  id: string;
  kind: SessionKind;
  caseId: string;
  dossierId: string;
  side: Side | "";
  character: string;
  role: PerformerRole;
  executorId: string;
  keyId: string;
  status: SessionStatus;
  /** Время открытия. Чтение его не сдвигает. У сессии прежней формы оно пустое. */
  createdAt: string;
  /** Конфигурация из уточнения сессии по роли. */
  configuration: string;
  /** Область знаний из уточнения сессии по роли. */
  knowledgeArea: string;
  /** Вопросы, которые должны прозвучать в сессии по роли. */
  mustAsk: string[];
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
  | { ok: false; reason: "missing" | "finished" | "forbidden" | "timeout" | "secret" }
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
  actor?: EntranceActor;
};

/**
 * Поля открытия сессии по роли.
 * Проекта и досье нет. Уточнение можно оставить пустым, вопросы — не обязательно.
 */
export type RoleSessionDraft = {
  role: string;
  configuration?: string;
  knowledgeArea?: string;
  mustAsk?: readonly string[];
  executorId: string;
  keyId: string;
  actor?: EntranceActor;
};

/** Отказ записать текст роли: роль вне каталога или пишет не владелец. */
export type SaveRoleTextResult = { ok: true } | { ok: false; reason: "role" | "forbidden" };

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

/** Отказ открыть сессию: тройка уже открыта, записи нет, поле не из каталога или назначения на проект нет. */
export type OpenSessionResult =
  | { ok: true; session: SessionRecord }
  | { ok: false; reason: "open" | "missing" | "role" | "side" | "incomplete" | "assignment" | "forbidden" };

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

/**
 * Отказ удалить запись установки.
 * referenced — у заказчика есть проекты, sessions — у проекта есть сессии,
 * current — версия досье текущая, used — с версией открывали сессию.
 */
export type DeleteRecordResult =
  | { ok: true }
  | {
      ok: false;
      reason: "missing" | "forbidden" | "referenced" | "sessions" | "current" | "used";
    };

/**
 * Отказ удалить ключ.
 * open — ключ нужен открытой сессии. secret — средства ОС не убрали секрет из keychain.
 * Секрет использованного ключа снимается, неиспользованный исчезает.
 */
export type DeleteKeyResult =
  | { ok: true; removed: "key" | "secret" }
  | { ok: false; reason: "missing" | "forbidden" | "open" | "secret" };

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
  actor?: EntranceActor;
};

/** Ход подготовки сессии по роли: исполнитель, роль и уточнение без проекта. */
export type RolePreparationRecord = {
  role: PerformerRole;
  executorId: string;
  configuration: string;
  knowledgeArea: string;
  notes: string[];
};

/** Вид записи хода по роли. Правок досье у сессии по роли нет: только пробелы, сигналы, расхождения и линия. */
export type RolePreparationEntryKind = "gap" | "watch" | "divergence" | "line";

/** Запись хода подготовки сессии по роли. Пробел закрывает поздний разбор. */
export type RolePreparationEntry = {
  id: string;
  role: PerformerRole;
  executorId: string;
  configuration: string;
  knowledgeArea: string;
  kind: RolePreparationEntryKind;
  text: string;
  status: "open" | "closed";
};

/** Заметка в ход подготовки по роли. Уточнение можно оставить пустым. */
export type RolePreparationDraft = {
  role: string;
  configuration?: string;
  knowledgeArea?: string;
  executorId?: string;
  note: string;
  actor?: EntranceActor;
};

/** Отказ дописать ход по роли: роль чужая или заметка пустая. */
export type WriteRolePreparationResult =
  | { ok: true; preparation: RolePreparationRecord }
  | { ok: false; reason: "role" | "incomplete" | "forbidden" };

/** Отказ дописать ход: проекта нет, роль чужая или заметка пустая. */
export type WritePreparationResult =
  | { ok: true; preparation: PreparationRecord }
  | { ok: false; reason: "missing" | "role" | "incomplete" | "forbidden" };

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
  | { ok: false; reason: "missing" | "kind" | "forbidden" };

/** Отказ принять правку: записи нет, это не правка или досье проекта нет. */
export type AcceptProposalResult =
  | { ok: true; dossier: DossierRecord; entry: PreparationEntry }
  | { ok: false; reason: "missing" | "kind" | "forbidden" };

/** Факты разбора, из которых дописывается ход. Числовой оценки среди них нет. */
export type ReviewFacts = {
  gaps: string[];
  covered: string[];
  watch: string[];
  divergence: string[];
  line: string;
  proposals: { layer: "material" | "serviceLayer"; text: string }[];
};

export const PERFORMER_ROLES = [
  "руководитель проекта",
  "аналитик",
  "функциональный архитектор",
  "технический архитектор",
  "разработчик",
] as const satisfies readonly PerformerRole[];

export const SIDES = ["заказчик", "внутренняя команда"] as const satisfies readonly Side[];

export const ACCOUNT_ROLES = ["администратор", "руководитель", "исполнитель"] as const satisfies readonly AccountRole[];

export const ACCOUNT_STATES = ["действует", "отключена"] as const satisfies readonly AccountState[];

export const MIN_PASSWORD_LENGTH = 8;

export function isAccountRole(value: string): value is AccountRole {
  return (ACCOUNT_ROLES as readonly string[]).includes(value);
}

export function isAccountState(value: string): value is AccountState {
  return (ACCOUNT_STATES as readonly string[]).includes(value);
}

/** Логин обрезается по краям и сравнивается точно, с учётом регистра. */
export function normalizedLogin(value: string): string {
  return value.trim();
}

/** Короткий пароль не записывается. Считаются знаки Unicode, не пары UTF-16. */
export function passwordAccepted(password: string): boolean {
  return Array.from(password).length >= MIN_PASSWORD_LENGTH;
}

/** Последнего действующего администратора не отключают. */
export function disableAllowed(role: AccountRole, state: AccountState, actingAdmins: number): boolean {
  if (role !== "администратор" || state !== "действует") {
    return true;
  }
  return actingAdmins > 1;
}

/** Последнего действующего администратора не переводят на другую роль. */
export function roleChangeAllowed(role: AccountRole, state: AccountState, actingAdmins: number, next: AccountRole): boolean {
  return next === "администратор" || disableAllowed(role, state, actingAdmins);
}

export function isProtocol(value: string): value is Protocol {
  return value === "anthropic" || value === "openai-compatible";
}

export function isPerformerRole(value: string): value is PerformerRole {
  return (PERFORMER_ROLES as readonly string[]).includes(value);
}

export function isSide(value: string): value is Side {
  return (SIDES as readonly string[]).includes(value);
}

export function isDossierLayer(value: string): value is DossierLayerName {
  return (DOSSIER_LAYER_NAMES as readonly string[]).includes(value);
}

/** Чужой исполнитель. Пустое поле — не владелец. Поле не передали — действует владелец первой версии. */
export function foreignExecutor(executorId: string | undefined): boolean {
  return executorId !== undefined && executorId.trim() !== OWNER_EXECUTOR_ID;
}

/** Профиль без идентификатора принадлежит владельцу. Пустое поле тоже. */
export function profileExecutorId(executorId: string | undefined): string {
  return (executorId ?? OWNER_EXECUTOR_ID).trim() || OWNER_EXECUTOR_ID;
}

/** Оставляет названных персонажей. Пробелы и пустые строки в список не входят. */
export function namedCharacters(names: readonly string[] | undefined): string[] {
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
