import type {
  FinishSessionResult,
  ReviewFacts,
  ReviewRecord,
  SessionRecord,
  SpeechEvent,
  TranscriptLine,
} from "./trainer-domain.ts";
import { mergeReviewParts, type ReviewPart, splitReview } from "./trainer-review.ts";

/**
 * Общий порядок завершения обоих видов сессий.
 * Материалы, вызов ключа и запись хода приходят снаружи. Хранилище здесь не открывается.
 */
export async function runSessionReview(input: {
  session: SessionRecord;
  histories: readonly (readonly TranscriptLine[])[];
  promptFor: (
    history: readonly TranscriptLine[],
    part?: { number: number; total: number },
  ) => string | Promise<string>;
  stream: (prompt: string, spoken: { text: string; failed: boolean }) => AsyncIterable<SpeechEvent>;
  loadSession: (sessionId: string) => SessionRecord | undefined;
  readReview: (sessionId: string) => ReviewRecord | undefined;
  save: (prose: string, facts: ReviewFacts | undefined) => void;
  shapeFacts?: (facts: ReviewFacts) => ReviewFacts;
}): Promise<FinishSessionResult> {
  const parts: ReviewPart[] = [];
  for (const [index, history] of input.histories.entries()) {
    const prompt = await input.promptFor(
      history,
      input.histories.length > 1 ? { number: index + 1, total: input.histories.length } : undefined,
    );
    const spoken = { text: "", failed: false };
    for await (const event of input.stream(prompt, spoken)) {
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
  const facts = reviewResult.facts
    ? input.shapeFacts
      ? input.shapeFacts(reviewResult.facts)
      : reviewResult.facts
    : undefined;
  const current = input.loadSession(input.session.id);
  if (!current || current.status !== "open") {
    return { ok: false, reason: "finished" };
  }
  try {
    input.save(reviewResult.prose, facts);
  } catch (error) {
    if (error instanceof Error && error.message === "Сессия уже закончена") {
      return { ok: false, reason: "finished" };
    }
    throw error;
  }
  const saved = input.loadSession(input.session.id);
  const review = input.readReview(input.session.id);
  return saved && saved.status === "finished" && review
    ? { ok: true, session: saved, review }
    : { ok: false, reason: "model" };
}
