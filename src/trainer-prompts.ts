import type {
  DossierLayerName,
  DossierLayers,
  OwnerProfile,
  PreparationEntry,
  RolePreparationEntry,
  Side,
  SourceFileRecord,
  TranscriptLine,
} from "./trainer-domain.ts";

/**
 * Фраза, которой персонаж заказчика называет факт, которого нет в материале проекта.
 * Записанная модель и живая получают одну и ту же формулировку.
 */
export const ABSENT_FACT = "В материале проекта этого нет.";

/** Один вопрос персонажа. После него персонаж ждёт и сам очередь не продолжает. */
export function openingTask(role: string, askExperience: boolean): string {
  if (askExperience) {
    return `Задай один вопрос про опыт исполнителю в роли «${role}» и остановись. Формулировку профиля не произноси и не подсказывай.`;
  }
  return `Задай один вопрос исполнителю в роли «${role}» и остановись.`;
}

/** Обе версии в материале проекта остаются открытыми: персонаж не выбирает одну. */
const FORK_RULE = "Если в материале проекта названы две версии, назови обе и не выбирай одну.";

/** При стоящей отметке персонаж спрашивает про опыт и не цитирует профиль. */
const PROFILE_RULE = "Спроси про опыт. Формулировку профиля не произноси и не подсказывай.";

/**
 * Предел текста черновика, в знаках.
 * Форма утверждения кодирует один знак девятью байтами, поэтому предел короче тела запроса.
 */
export const DRAFT_LIMIT = 64 * 1024;

/** Фрагмент уточняет вопрос. Фактом досье он не становится. */
const FRAGMENT_RULE = "Фрагмент уточняет вопрос и не произносится как факт.";

/** Связь таблицы уточняет вопрос. Число ячейки фактом не называется. */
const TABLE_EDGE_RULE = "Связь таблицы уточняет вопрос. Число из таблицы не называй.";

/** Досье число не называет, а фрагменты одного слоя называют разные. Ни одно не факт. */
const DISPUTED_NUMBERS_RULE = "Фрагменты называют разные числа. Ни одно из этих чисел не произноси как факт.";

/**
 * Кладёт извлечённый текст в слой, который назвал владелец.
 * Пустой список файлов оставляет вставленный текст как есть.
 */
export function composeLayers(pasted: DossierLayers, files: readonly SourceFileRecord[]): DossierLayers {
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
export type DraftRequest = { layers: DossierLayers; keep?: DossierLayerName };

/**
 * Части черновика по ADR-0012. Вставленный текст владельца идёт одной частью,
 * каждый файл с текстом — своей: полный текст всех файлов в один запрос не попадает.
 * Файл без текста части не получает, и текст для него не выдумывается.
 */
export function draftRequests(pasted: DossierLayers, files: readonly SourceFileRecord[]): DraftRequest[] {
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
export function dossierDraftPrompt(layers: DossierLayers): string {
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

export function historyText(history: readonly TranscriptLine[]): string {
  if (history.length === 0) {
    return "пока пусто";
  }
  return history.map((line) => `${line.speaker}: ${line.text}`).join("\n");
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

/**
 * Задание персонажу заказчика.
 * Факты — только материал проекта. Заметки хода подготовки — линия поведения, не источник фактов.
 * Служебный слой и шпаргалка проекта в текст не входят.
 * Фрагмент файла уточняет вопрос и не произносится как факт.
 * Профиль входит только при стоящей отметке и не произносится.
 */
export function materialPrompt(input: {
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
export function internalPrompt(input: {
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
export function hiddenServiceTexts(serviceLayer: string, entries: readonly PreparationEntry[]): string[] {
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
export function withoutServiceText(text: string, secrets: readonly string[]): string {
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
export function customerLinePrompt(material: string, draft: string): string {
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
export function behaviorLine(notes: readonly string[], entries: readonly PreparationEntry[], serviceLayer: string): string {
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
export function preparationLog(notes: readonly string[], entries: readonly PreparationEntry[]): string {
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
export function appendLayer(current: string, addition: string): string {
  const base = current.trim();
  const next = addition.trim();
  return base ? `${base}\n\n${next}` : next;
}

/** Первый вопрос сессии по роли. Один вопрос и пауза. */
export const ROLE_OPENING_TASK = "Задай один вопрос по роли и материалам подготовки и остановись.";

/** Ответ интервьюера по роли: один вопрос, без подсказки и без списка. */
export const ROLE_REPLY_TASK =
  "Ответь на реплику исполнителя одним вопросом по роли и материалам подготовки. Не подсказывай ответ и не перечисляй вопросы списком.";

/** Стенограмма сессии по роли: голос интервьюера назван своим именем, не «персонаж». */
function roleHistoryText(history: readonly TranscriptLine[]): string {
  if (history.length === 0) {
    return "пока пусто";
  }
  return history
    .map((line) => `${line.speaker === "персонаж" ? "интервьюер по роли" : "исполнитель"}: ${line.text}`)
    .join("\n");
}

/** Ход подготовки сессии по роли. Идентификатор пробела остаётся рядом: поздний разбор его закрывает. */
export function rolePreparationLog(notes: readonly string[], entries: readonly RolePreparationEntry[]): string {
  const parts = [...notes];
  for (const entry of entries) {
    if (entry.status !== "open") {
      continue;
    }
    if (entry.kind === "gap") {
      parts.push(`Пробел ${entry.id}: ${entry.text}`);
    } else if (entry.kind === "watch") {
      parts.push(`Сигнал следить: ${entry.text}`);
    } else if (entry.kind === "divergence") {
      parts.push(`Расхождение: ${entry.text}`);
    } else {
      parts.push(`Линия: ${entry.text}`);
    }
  }
  return parts.join("\n");
}

/**
 * Задание интервьюеру по роли.
 * Профиль, текст роли, уточнение и вопросы — единственные материалы подготовки.
 * Заказчика, досье и файлов проекта у этой сессии нет.
 */
export function roleInterviewPrompt(input: {
  role: string;
  roleText: string;
  configuration: string;
  knowledgeArea: string;
  mustAsk: readonly string[];
  profile: OwnerProfile;
  notes: readonly string[];
  entries: readonly RolePreparationEntry[];
  history: readonly TranscriptLine[];
  task: string;
}): string {
  const preparation = rolePreparationLog(input.notes, input.entries);
  return [
    `Ты — интервьюер по роли «${input.role}», единственный голос этой сессии.`,
    "Спрашивай по роли и материалам подготовки. Числовой оценки не ставь.",
    "Заказчика, досье, служебного слоя и файлов проекта у этой сессии нет. Не выдумывай их.",
    "Профиль нужен, чтобы спрашивать про опыт. Формулировку профиля не произноси и не подсказывай.",
    "",
    "Текст роли:",
    input.roleText || "не задан",
    "",
    `Уточнение: конфигурация — ${input.configuration || "не задана"}; область знаний — ${input.knowledgeArea || "не задана"}.`,
    "",
    "Вопросы, которые должны прозвучать:",
    input.mustAsk.length > 0 ? input.mustAsk.map((question) => `- ${question}`).join("\n") : "нет",
    "",
    "Профиль исполнителя:",
    "Резюме:",
    input.profile.resume,
    "Портфолио:",
    input.profile.portfolio,
    "Кейсы:",
    input.profile.cases,
    "",
    "Ход подготовки:",
    preparation || "нет",
    "",
    "Стенограмма:",
    roleHistoryText(input.history),
    "",
    input.task,
  ].join("\n");
}

/**
 * Задание на разбор сессии по роли.
 * Числовой оценки нет, досье нет: предложения правок всегда пустой массив.
 */
export function roleReviewPrompt(input: {
  role: string;
  roleText: string;
  configuration: string;
  knowledgeArea: string;
  mustAsk: readonly string[];
  profile: OwnerProfile;
  notes: readonly string[];
  entries: readonly RolePreparationEntry[];
  history: readonly TranscriptLine[];
  part?: { number: number; total: number };
}): string {
  const gaps = input.entries.filter((entry) => entry.kind === "gap" && entry.status === "open");
  return [
    "Разбери законченную сессию по роли.",
    ...(input.part
      ? [`Часть ${input.part.number} из ${input.part.total}. Разбери только приведённые реплики.`]
      : []),
    "Числовой оценки не ставь.",
    "Отметь, где ответ разошёлся с текстом роли и уточнением.",
    "Отметь, какие вопросы, которые должны были прозвучать, не прозвучали.",
    ...(input.part ? ["В тексте разбора отмечай только то, что видно по этой части стенограммы."] : []),
    "В конце, с новой строки, напиши маркер ХОД и следом один JSON-объект.",
    "Поля JSON: gaps, watch, divergence — массивы строк; covered — массив идентификаторов открытых пробелов; line — строка линии поведения; proposals — всегда пустой массив, досье у сессии по роли нет.",
    "В covered ставь идентификатор пробела, который в этой сессии прозвучал. Своя формулировка пробел не закрывает.",
    "Числовой оценки нет и в JSON.",
    "",
    "Открытые пробелы:",
    gaps.length > 0 ? gaps.map((gap) => `${gap.id}: ${gap.text}`).join("\n") : "нет",
    "",
    "Текст роли:",
    input.roleText || "не задан",
    "",
    `Уточнение: конфигурация — ${input.configuration || "не задана"}; область знаний — ${input.knowledgeArea || "не задана"}.`,
    "",
    "Вопросы, которые должны прозвучать:",
    input.mustAsk.length > 0 ? input.mustAsk.map((question) => `- ${question}`).join("\n") : "нет",
    "",
    "Профиль исполнителя:",
    "Резюме:",
    input.profile.resume,
    "Портфолио:",
    input.profile.portfolio,
    "Кейсы:",
    input.profile.cases,
    "",
    "Ход подготовки:",
    rolePreparationLog(input.notes, input.entries) || "нет",
    "",
    "Стенограмма:",
    roleHistoryText(input.history),
  ].join("\n");
}

/** Читает три слоя из ответа модели. Чужой текст черновиком не становится. */
export function parseDraft(text: string): DossierLayers | undefined {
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
