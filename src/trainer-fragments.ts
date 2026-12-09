import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { LOCAL_EMBEDDING_MODEL, unitVector } from "./embeddings.ts";
import type {
  DossierLayerName,
  DossierRecord,
  EmbeddingPort,
  SessionRecord,
  Side,
  TranscriptLine,
} from "./trainer-domain.ts";
import { historyText } from "./trainer-prompts.ts";
import type { trainerRecords } from "./trainer-records.ts";
import { inTransaction, type Row, textColumn } from "./trainer-store.ts";

/** Сколько близких фрагментов попадает в один ход. Файл целиком сюда не входит. */
const FRAGMENT_LIMIT = 4;

/** Длиннее этого абзац режется, чтобы файл целиком не попал в ход. */
const FRAGMENT_CHARS = 400;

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

export type TurnFragments = {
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

export type IndexedFragment = { layer: DossierLayerName; body: string; vector: number[] };

export function trainerFragments(
  database: DatabaseSync,
  embeddings: EmbeddingPort | undefined,
  { loadDossier, loadHeldFiles }: Pick<ReturnType<typeof trainerRecords>, "loadDossier" | "loadHeldFiles">,
) {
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
    visibleTo?: Side,
  ): Promise<TurnFragments> {
    const side = visibleTo ?? session.side;
    if (!embeddings || !side) {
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
      .filter((item) => layerOpenToSide(side, item.fragment.layer))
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
      .filter((item) => layerOpenToSide(side, item.edge.layer))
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

  return { ensureFragmentIndex, fragmentsForReview, fragmentsForTurn, loadFragmentRows };
}
