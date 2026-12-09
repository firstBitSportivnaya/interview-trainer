import type { DossierLayerName, PreparationEntry, ReviewFacts, TranscriptLine } from "./trainer-domain.ts";
import { historyText, preparationLog } from "./trainer-prompts.ts";

/** Предел текста стенограммы в одной части разбора, с подписями говорящих. */
const REVIEW_PART_CHARS = 4 * 1024;

/** Собирает части в порядке стенограммы. Слишком длинная реплика продолжается в следующей части. */
export function reviewTranscriptParts(history: readonly TranscriptLine[]): TranscriptLine[][] {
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

type ReviewFragment = { layer: DossierLayerName; body: string };

function reviewFragmentText(fragments: readonly ReviewFragment[]): string {
  return fragments
    .map(({ layer, body }) => `${layer === "material" ? "материал проекта" : "служебный слой"}:\n${body}`)
    .join("\n\n") || "нет";
}

/**
 * Задание на разбор.
 * Досье и фрагменты относятся к снимку сессии. Ход подготовки связывает части.
 * Числовой оценки разбор не ставит.
 */
export function reviewPrompt(input: {
  material: string;
  serviceLayer: string;
  crib: string;
  fragments: readonly ReviewFragment[];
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
export function parseReviewBlock(raw: string): { facts: ReviewFacts; unasked?: string[] } | undefined {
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

export type ReviewPart = { prose: string; facts?: ReviewFacts; unasked?: string[] };

/**
 * Отделяет текст разбора от блока хода.
 * Нет маркера или JSON не читается — остаётся весь ответ, ход из него не пишется.
 */
export function splitReview(text: string): ReviewPart {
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

export function mergeReviewParts(parts: readonly ReviewPart[]): Pick<ReviewPart, "prose" | "facts"> {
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
