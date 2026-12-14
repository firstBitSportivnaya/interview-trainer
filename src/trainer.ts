import { createHash, randomUUID } from "node:crypto";

import { DRAFT_TOKENS, liveModel, ModelFailure, type ModelPort, REPLY_TOKENS, REVIEW_TOKENS } from "./model.ts";
import { removeSecret, sealSecret } from "./os-secret.ts";
import {
  type AcceptProposalResult,
  type AddSourceFileResult,
  type ApproveDossierResult,
  type AssignExecutorResult,
  type AssignmentRecord,
  type CaseRecord,
  type CustomerRecord,
  type DeleteKeyResult,
  type DeleteRecordResult,
  type DismissPreparationResult,
  DOSSIER_LAYER_NAMES,
  type DossierLayers,
  type DossierRecord,
  type DraftDossierResult,
  type EmbeddingPort,
  type FinishSessionResult,
  foreignExecutor,
  isDossierLayer,
  isPerformerRole,
  isProtocol,
  isSide,
  type KeyDraft,
  type KeySummary,
  namedCharacters,
  type NoteUnreadFileResult,
  type OpenSessionResult,
  OWNER_EXECUTOR_ID,
  type OwnerProfile,
  type PerformerRole,
  type PreparationDraft,
  type PreparationEntry,
  type PreparationRecord,
  profileExecutorId,
  type ReviewFacts,
  type ReviewRecord,
  type RevokeAssignmentResult,
  type RolePreparationDraft,
  type RolePreparationEntry,
  type RolePreparationEntryKind,
  type RolePreparationRecord,
  type RoleSessionDraft,
  type SaveCaseResult,
  type SaveKeyResult,
  type SaveProxyResult,
  type SaveRoleTextResult,
  type SessionDraft,
  type SessionRecord,
  type SetPortfolioSentResult,
  type SourceFileRecord,
  type SourcePlace,
  type SpeechEvent,
  type TranscriptKind,
  type TranscriptLine,
  type TranscriptSpeaker,
  type UnreadFileRecord,
  type WritePreparationResult,
  type WriteRolePreparationResult,
} from "./trainer-domain.ts";
import { trainerFragments, type TurnFragments } from "./trainer-fragments.ts";
import {
  appendLayer,
  behaviorLine,
  composeLayers,
  customerLinePrompt,
  dossierDraftPrompt,
  DRAFT_LIMIT,
  type DraftRequest,
  draftRequests,
  hiddenServiceTexts,
  internalPrompt,
  materialPrompt,
  openingTask,
  parseDraft,
  preparationLog,
  ROLE_OPENING_TASK,
  ROLE_REPLY_TASK,
  roleInterviewPrompt,
  roleReviewPrompt,
  withoutServiceText,
} from "./trainer-prompts.ts";
import {
  keptPlaces,
  readDossierRecord,
  readSessionRecord,
  readUnreadFileRecord,
  recordTime,
  SESSION_COLUMNS,
  trainerRecords,
} from "./trainer-records.ts";
import {
  mergeReviewParts,
  type ReviewPart,
  reviewPrompt,
  reviewTranscriptParts,
  splitReview,
} from "./trainer-review.ts";
import {
  inTransaction,
  integerColumn,
  isUniqueConstraint,
  keyTail,
  openTrainerStore,
  PROXY_FLAG,
  proxyStored,
  readStoredKey,
  revealSecret,
  type Row,
  tailPreview,
  textColumn,
  visibleProxy,
} from "./trainer-store.ts";

export type {
  Protocol,
  KeyDraft,
  SaveKeyResult,
  SaveProxyResult,
  KeySummary,
  PerformerRole,
  Side,
  CaseRecord,
  CustomerRecord,
  SaveCaseResult,
  SetPortfolioSentResult,
  OwnerProfile,
  DossierLayers,
  DossierLayerName,
  SourcePlace,
  SourceFileRecord,
  UnreadFileRecord,
  NoteUnreadFileResult,
  AddSourceFileResult,
  DraftDossierResult,
  DossierRecord,
  ApproveDossierResult,
  SessionStatus,
  SessionRecord,
  ReviewRecord,
  FinishModelDetail,
  FinishSessionResult,
  SessionDraft,
  SpeechEvent,
  TranscriptSpeaker,
  TranscriptKind,
  TranscriptLine,
  EmbeddingRole,
  EmbeddingPort,
  OpenSessionResult,
  AssignmentRecord,
  AssignExecutorResult,
  RevokeAssignmentResult,
  DeleteRecordResult,
  DeleteKeyResult,
  PreparationRecord,
  PreparationDraft,
  WritePreparationResult,
  RolePreparationRecord,
  RolePreparationDraft,
  RolePreparationEntry,
  RolePreparationEntryKind,
  WriteRolePreparationResult,
  RoleSessionDraft,
  SaveRoleTextResult,
  PreparationKind,
  PreparationEntry,
  DismissPreparationResult,
  AcceptProposalResult,
  ReviewFacts,
} from "./trainer-domain.ts";
export { DOSSIER_LAYER_NAMES, OWNER_EXECUTOR_ID, PERFORMER_ROLES, customerVoices } from "./trainer-domain.ts";
export { ABSENT_FACT, DRAFT_LIMIT, CUSTOMER_LINE_TASK } from "./trainer-prompts.ts";
export { STORE_VERSION } from "./trainer-store.ts";

const FAILURE_MESSAGE = {
  timeout: "Модель не ответила вовремя.",
  model: "Модель вернула ошибку.",
  missing: "Сессия не найдена.",
  secret: "Секрет ключа не читается.",
} as const;

/** Замена файла, в том числе с тем же именем и другим слоем, всегда выдаёт новый id. */
function filesRevision(caseId: string, ids: string[]): string {
  return createHash("sha256").update(JSON.stringify([caseId, ...ids])).digest("hex");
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
  const { database, databaseFile } = openTrainerStore(directory);
  const records = trainerRecords(database, databaseFile);
  const {
    applyReviewFacts,
    assignmentExists,
    caseExists,
    caseQuery,
    hasOpeningQuestion,
    insertCase,
    loadCase,
    loadDossier,
    loadKey,
    loadPreparationEntries,
    loadPreparationEntry,
    loadProfile,
    loadSession,
    loadSourceFiles,
    loadUnreadFiles,
    portfolioMarked,
    readPreparationRecord,
    readReviewRow,
    readTranscriptRows,
    recordWhileOpen,
    rememberSessionFiles,
    sameUnanswered,
  } = records;
  const { ensureFragmentIndex, fragmentsForReview, fragmentsForTurn, loadFragmentRows } =
    trainerFragments(database, embeddings, records);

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
    if (session.kind !== "project" || !session.side || !session.dossierId) {
      return { ok: false };
    }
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
  /** Сессии, у которых первый вопрос принят и ещё не записан. */
  const openingReservations = new Set<string>();
  /** Между запросом завершения и записью разбора новые ходы не принимаются (ADR-0024). */
  const finishing = new Set<string>();
  const turnTail = new Map<string, Promise<void>>();

  /** Резервируем место до первого await. Завершение ждёт и те ходы, которые ещё не дошли до модели. */
  function reserveTurn(sessionId: string) {
    const previous = turnTail.get(sessionId);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    turnTail.set(sessionId, done);
    return {
      previous,
      complete() {
        release();
        if (turnTail.get(sessionId) === done) {
          turnTail.delete(sessionId);
        }
      },
    };
  }

  /** Заметки хода подготовки сессии по роли. Проект в ключ не входит. */
  function readRolePreparationRecord(
    role: PerformerRole,
    executorId: string,
    configuration: string,
    knowledgeArea: string,
  ): RolePreparationRecord | undefined {
    const rows = database
      .prepare(
        `SELECT note FROM role_preparation_notes
         WHERE role = ? AND executor_id = ? AND configuration = ? AND knowledge_area = ?
         ORDER BY rowid`,
      )
      .all(role, executorId, configuration, knowledgeArea) as Row[];
    if (rows.length === 0) {
      return undefined;
    }
    return {
      role,
      executorId,
      configuration,
      knowledgeArea,
      notes: rows.map((row) => textColumn(row, "note")),
    };
  }

  /** Записи хода подготовки сессии по роли: пробелы, сигналы, расхождения и линия. */
  function readRolePreparationEntriesFrom(
    role: PerformerRole,
    executorId: string,
    configuration: string,
    knowledgeArea: string,
  ): RolePreparationEntry[] {
    const rows = database
      .prepare(
        `SELECT id, kind, body, status FROM role_preparation_entries
         WHERE role = ? AND executor_id = ? AND configuration = ? AND knowledge_area = ?
         ORDER BY rowid`,
      )
      .all(role, executorId, configuration, knowledgeArea) as Row[];
    return rows.map((row) => {
      const kind = textColumn(row, "kind");
      const status = textColumn(row, "status");
      if (
        (kind !== "gap" && kind !== "watch" && kind !== "divergence" && kind !== "line") ||
        (status !== "open" && status !== "closed")
      ) {
        throw new Error("Запись хранилища повреждена");
      }
      return {
        id: textColumn(row, "id"),
        role,
        executorId,
        configuration,
        knowledgeArea,
        kind,
        text: textColumn(row, "body"),
        status,
      };
    });
  }

  function rolePreparationEntries(session: SessionRecord): RolePreparationEntry[] {
    return readRolePreparationEntriesFrom(
      session.role,
      session.executorId,
      session.configuration,
      session.knowledgeArea,
    );
  }

  /** Дописывает факты разбора в ход сессии по роли. Правок досье здесь нет. */
  function applyRoleReviewFacts(session: SessionRecord, facts: ReviewFacts): void {
    const coveredBodies = new Set<string>();
    const findGap = database.prepare(
      `SELECT body FROM role_preparation_entries
       WHERE id = ? AND role = ? AND executor_id = ? AND configuration = ? AND knowledge_area = ?
         AND kind = 'gap' AND status = 'open'`,
    );
    const closeGap = database.prepare(
      `UPDATE role_preparation_entries SET status = 'closed'
       WHERE id = ? AND role = ? AND executor_id = ? AND configuration = ? AND knowledge_area = ?
         AND kind = 'gap' AND status = 'open'`,
    );
    for (const id of facts.covered) {
      const row = findGap.get(
        id,
        session.role,
        session.executorId,
        session.configuration,
        session.knowledgeArea,
      ) as Row | undefined;
      if (!row) {
        continue;
      }
      coveredBodies.add(textColumn(row, "body"));
      closeGap.run(
        id,
        session.role,
        session.executorId,
        session.configuration,
        session.knowledgeArea,
      );
    }
    const insert = database.prepare(
      `INSERT INTO role_preparation_entries (
         id, role, executor_id, configuration, knowledge_area, kind, body, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open')`,
    );
    const sameOpen = database.prepare(
      `SELECT id FROM role_preparation_entries
       WHERE role = ? AND executor_id = ? AND configuration = ? AND knowledge_area = ?
         AND kind = ? AND status = 'open' AND body = ?`,
    );
    const add = (kind: RolePreparationEntryKind, body: string): void => {
      const text = body.trim();
      if (!text || (kind === "gap" && coveredBodies.has(text))) {
        return;
      }
      const existing = sameOpen.get(
        session.role,
        session.executorId,
        session.configuration,
        session.knowledgeArea,
        kind,
        text,
      );
      if (existing) {
        return;
      }
      insert.run(
        randomUUID(),
        session.role,
        session.executorId,
        session.configuration,
        session.knowledgeArea,
        kind,
        text,
      );
    };
    for (const gap of facts.gaps) {
      add("gap", gap);
    }
    for (const item of facts.watch) {
      add("watch", item);
    }
    for (const item of facts.divergence) {
      add("divergence", item);
    }
    add("line", facts.line);
  }

  /** Текст роли установки. Роль вне каталога даёт пустую строку. */
  function readRoleTextValue(role: string): string {
    const value = role.trim();
    if (!isPerformerRole(value)) {
      return "";
    }
    const row = database.prepare("SELECT body FROM role_texts WHERE role = ?").get(value) as Row | undefined;
    return row ? textColumn(row, "body") : "";
  }

  /**
   * Заканчивает сессию по роли: разбор по профилю, тексту роли и ходу подготовки.
   * Числовой оценки нет. Сбой оставляет сессию открытой, стенограмма сохраняется.
   */
  async function finishRoleSession(session: SessionRecord): Promise<FinishSessionResult> {
    const preparation = readRolePreparationRecord(
      session.role,
      session.executorId,
      session.configuration,
      session.knowledgeArea,
    );
    const entries = rolePreparationEntries(session);
    const roleText = readRoleTextValue(session.role);
    const profile = loadProfile(session.executorId);
    const histories = reviewTranscriptParts(readTranscriptRows(session.id));
    const parts: ReviewPart[] = [];
    for (const [index, history] of histories.entries()) {
      const prompt = roleReviewPrompt({
        role: session.role,
        roleText,
        configuration: session.configuration,
        knowledgeArea: session.knowledgeArea,
        mustAsk: session.mustAsk,
        profile,
        notes: preparation?.notes ?? [],
        entries,
        history,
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
    const facts = reviewResult.facts ? { ...reviewResult.facts, proposals: [] } : undefined;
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
          .run(reviewResult.prose, facts ? JSON.stringify(facts) : "", session.id);
        if (facts) {
          applyRoleReviewFacts(stillOpen, facts);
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
    return saved && saved.status === "finished" && review
      ? { ok: true, session: saved, review }
      : { ok: false, reason: "model" };
  }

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
        .prepare(
          `SELECT id, protocol, base_address, model_name, secret_tail, secret = '' AS secret_removed
           FROM keys ORDER BY rowid`,
        )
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
          secretRemoved: integerColumn(row, "secret_removed") === 1,
        };
      });
    },

    /**
     * Удаляет ключ по ADR-0022.
     * Ключ открытой сессии не трогает. Неиспользованный ключ исчезает целиком.
     * У ключа завершённых сессий снимается секрет, название остаётся в истории и для новой сессии не годится.
     * Удаляет владелец.
     */
    deleteKey(draft: { keyId: string; executorId?: string }): DeleteKeyResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const keyId = draft.keyId.trim();
      const row = database.prepare("SELECT id, secret FROM keys WHERE id = ?").get(keyId) as Row | undefined;
      if (!row) {
        return { ok: false, reason: "missing" };
      }
      const stored = textColumn(row, "secret");
      const open = database
        .prepare("SELECT id FROM sessions WHERE key_id = ? AND status = 'open' LIMIT 1")
        .get(keyId);
      if (open) {
        return { ok: false, reason: "open" };
      }
      const used = database.prepare("SELECT id FROM sessions WHERE key_id = ? LIMIT 1").get(keyId) !== undefined;
      if (used) {
        if (!removeSecret(stored)) {
          return { ok: false, reason: "secret" };
        }
        database.prepare("UPDATE keys SET secret = '', secret_tail = '' WHERE id = ?").run(keyId);
        return { ok: true, removed: "secret" };
      }
      if (!removeSecret(stored)) {
        return { ok: false, reason: "secret" };
      }
      database.prepare("DELETE FROM keys WHERE id = ?").run(keyId);
      return { ok: true, removed: "key" };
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
     * Удаляет заказчика по ADR-0022.
     * Заказчика с проектами удалить нельзя. Удаляет владелец.
     */
    deleteCustomer(draft: { customerId: string; executorId?: string }): DeleteRecordResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const customerId = draft.customerId.trim();
      const row = database.prepare("SELECT id FROM customers WHERE id = ?").get(customerId);
      if (!row) {
        return { ok: false, reason: "missing" };
      }
      const project = database.prepare("SELECT id FROM cases WHERE customer_id = ? LIMIT 1").get(customerId);
      if (project) {
        return { ok: false, reason: "referenced" };
      }
      database.prepare("DELETE FROM customers WHERE id = ?").run(customerId);
      return { ok: true };
    },

    /**
     * Удаляет проект по ADR-0022.
     * Проект с открытой или завершённой сессией удалить нельзя: стенограмма и разбор остаются.
     * Проект без сессий уходит вместе с файлами, версиями досье, назначениями и ходом подготовки.
     * Удаляет владелец.
     */
    deleteCase(draft: { caseId: string; executorId?: string }): DeleteRecordResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const caseId = draft.caseId.trim();
      if (!caseExists(caseId)) {
        return { ok: false, reason: "missing" };
      }
      if (database.prepare("SELECT id FROM sessions WHERE case_id = ? LIMIT 1").get(caseId)) {
        return { ok: false, reason: "sessions" };
      }
      inTransaction(database, () => {
        database
          .prepare("DELETE FROM source_places WHERE file_id IN (SELECT id FROM source_files WHERE case_id = ?)")
          .run(caseId);
        database.prepare("DELETE FROM source_files WHERE case_id = ?").run(caseId);
        database.prepare("DELETE FROM unread_files WHERE case_id = ?").run(caseId);
        database.prepare("DELETE FROM dossiers WHERE case_id = ?").run(caseId);
        database.prepare("DELETE FROM assignments WHERE case_id = ?").run(caseId);
        database.prepare("DELETE FROM preparation_notes WHERE case_id = ?").run(caseId);
        database.prepare("DELETE FROM preparation_entries WHERE case_id = ?").run(caseId);
        database.prepare("DELETE FROM case_characters WHERE case_id = ?").run(caseId);
        database.prepare("DELETE FROM cases WHERE id = ?").run(caseId);
      });
      return { ok: true };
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
     * Убирает файл проекта по ADR-0022.
     * Файл исчезает из материалов будущих черновиков. Утверждённое досье и снимки сессий сохраняют текст.
     * Удаляет владелец.
     */
    deleteSourceFile(draft: { fileId: string; executorId?: string }): DeleteRecordResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const fileId = draft.fileId.trim();
      const row = database.prepare("SELECT id FROM source_files WHERE id = ?").get(fileId);
      if (!row) {
        return { ok: false, reason: "missing" };
      }
      inTransaction(database, () => {
        database.prepare("DELETE FROM source_places WHERE file_id = ?").run(fileId);
        database.prepare("DELETE FROM source_files WHERE id = ?").run(fileId);
      });
      return { ok: true };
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

      return {
        ok: true,
        draft: { ...merged, filesRevision: filesRevision(caseId, sourceFiles.map((file) => file.id)) },
      };
    },

    /** Утверждает досье новой записью. В запись входит текст после правки, не черновик модели. Открытая сессия держит то досье, с которым её открыли. */
    approveDossier(draft: {
      filesRevision?: string;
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
      let saved = false;
      inTransaction(database, () => {
        const ids = database.prepare("SELECT id FROM source_files WHERE case_id = ? ORDER BY rowid")
          .all(dossier.caseId).map((row) => textColumn(row, "id"));
        const revision = filesRevision(dossier.caseId, ids);
        // Прямое утверждение владельцем без черновика фиксирует текущий состав.
        if (draft.filesRevision !== undefined && draft.filesRevision !== revision) {
          return;
        }
        database.prepare(
          "INSERT INTO dossiers (id, case_id, material, service_layer, crib, created_at, files_revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(dossier.id, dossier.caseId, dossier.material, dossier.serviceLayer, dossier.crib, dossier.createdAt, revision);
        database.prepare(
          `INSERT INTO dossier_files (dossier_id, name, layer, extracted_text, recognized)
           SELECT ?, name, layer, extracted_text, recognized FROM source_files WHERE case_id = ? ORDER BY rowid`,
        ).run(dossier.id, dossier.caseId);
        saved = true;
      });
      return saved ? { ok: true, dossier } : { ok: false, reason: "filesChanged" };
    },

    /** Возвращает утверждённое досье. Нет идентификатора — досье нет. */
    readDossier(dossierId: string): DossierRecord | undefined {
      const row = database
        .prepare("SELECT id, case_id, material, service_layer, crib, created_at, files_revision FROM dossiers WHERE id = ?")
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
          `SELECT id, case_id, material, service_layer, crib, created_at, files_revision
           FROM dossiers WHERE case_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(caseId) as Row | undefined;
      return row ? readDossierRecord(row) : undefined;
    },

    /** Возвращает версии досье проекта, новые первыми. Нет проекта — списка нет. */
    listDossiers(caseId: string): DossierRecord[] {
      const id = caseId.trim();
      if (!id || !caseExists(id)) {
        return [];
      }
      const rows = database
        .prepare(
          `SELECT id, case_id, material, service_layer, crib, created_at, files_revision
           FROM dossiers WHERE case_id = ? ORDER BY rowid DESC`,
        )
        .all(id) as Row[];
      return rows.map((row) => readDossierRecord(row));
    },

    /**
     * Удаляет версию досье по ADR-0022.
     * Текущую утверждённую версию и версию, с которой открывали сессию, удалить нельзя.
     * Удаляет владелец.
     */
    deleteDossier(draft: { dossierId: string; executorId?: string }): DeleteRecordResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const dossierId = draft.dossierId.trim();
      const row = database.prepare("SELECT case_id FROM dossiers WHERE id = ?").get(dossierId) as Row | undefined;
      if (!row) {
        return { ok: false, reason: "missing" };
      }
      const caseId = textColumn(row, "case_id");
      const current = database
        .prepare("SELECT id FROM dossiers WHERE case_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(caseId) as Row | undefined;
      if (current && textColumn(current, "id") === dossierId) {
        return { ok: false, reason: "current" };
      }
      if (database.prepare("SELECT id FROM sessions WHERE dossier_id = ? LIMIT 1").get(dossierId)) {
        return { ok: false, reason: "used" };
      }
      database.prepare("DELETE FROM dossiers WHERE id = ?").run(dossierId);
      return { ok: true };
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

      const key = database.prepare("SELECT id, secret FROM keys WHERE id = ?").get(keyId) as Row | undefined;
      if (!caseExists(caseId) || !key || textColumn(key, "secret") === "") {
        return { ok: false, reason: "missing" };
      }
      if (executorId !== OWNER_EXECUTOR_ID && !assignmentExists(executorId, caseId)) {
        return { ok: false, reason: "assignment" };
      }

      const session: SessionRecord = {
        id: randomUUID(),
        kind: "project",
        caseId,
        dossierId,
        side,
        character,
        role,
        executorId,
        keyId,
        status: "open",
        createdAt: recordTime(),
        configuration: "",
        knowledgeArea: "",
        mustAsk: [],
      };
      let opened = false;
      try {
        inTransaction(database, () => {
          const latest = database.prepare("SELECT id FROM dossiers WHERE case_id = ? ORDER BY rowid DESC LIMIT 1").get(caseId);
          if (latest?.id !== dossierId) {
            return;
          }
          database
            .prepare(
              `INSERT INTO sessions (
                 id, kind, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, created_at
               ) VALUES (?, 'project', ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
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
          rememberSessionFiles(session.id, dossierId);
          opened = true;
        });
      } catch (error) {
        if (isUniqueConstraint(error)) {
          return { ok: false, reason: "open" };
        }
        throw error;
      }
      return opened ? { ok: true, session } : { ok: false, reason: "missing" };
    },

    /**
     * Открывает сессию по роли без проекта и досье по ADR-0023.
     * Уточнение и вопросы сохраняются на сессии. Роль сверяется с каталогом.
     * Ограничение одной открытой сессии тройки проекта к сессии по роли не относится.
     */
    openRoleSession(draft: RoleSessionDraft): OpenSessionResult {
      const role = draft.role.trim();
      const executorId = draft.executorId.trim();
      const keyId = draft.keyId.trim();
      if (!role || !executorId || !keyId) {
        return { ok: false, reason: "incomplete" };
      }
      if (!isPerformerRole(role)) {
        return { ok: false, reason: "role" };
      }
      const key = database.prepare("SELECT id, secret FROM keys WHERE id = ?").get(keyId) as Row | undefined;
      if (!key || textColumn(key, "secret") === "") {
        return { ok: false, reason: "missing" };
      }
      const configuration = (draft.configuration ?? "").trim();
      const knowledgeArea = (draft.knowledgeArea ?? "").trim();
      const mustAsk = (draft.mustAsk ?? []).map((question) => question.trim()).filter((question) => question.length > 0);
      const session: SessionRecord = {
        id: randomUUID(),
        kind: "role",
        caseId: "",
        dossierId: "",
        side: "",
        character: "интервьюер по роли",
        role,
        executorId,
        keyId,
        status: "open",
        createdAt: recordTime(),
        configuration,
        knowledgeArea,
        mustAsk,
      };
      database
        .prepare(
          `INSERT INTO sessions (
             id, kind, case_id, dossier_id, side, character_name, role, executor_id, key_id, status,
             created_at, configuration, knowledge_area, must_ask
           ) VALUES (?, 'role', NULL, NULL, NULL, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          session.character,
          session.role,
          session.executorId,
          session.keyId,
          session.createdAt,
          session.configuration,
          session.knowledgeArea,
          session.mustAsk.length > 0 ? JSON.stringify(session.mustAsk) : "",
        );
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
      finishing.add(session.id);
      try {
        await turnTail.get(session.id);
        if (session.kind === "role") {
          return await finishRoleSession(session);
        }
        const dossier = loadDossier(session.dossierId);
        if (!dossier) {
          return { ok: false, reason: "missing" };
        }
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
      if (session.status !== "open" || finishing.has(session.id)) {
        return;
      }
      if (session.kind === "project" && !session.side) {
        return;
      }
      if (hasOpeningQuestion(session.id) || openingReservations.has(session.id)) {
        return;
      }
      openingReservations.add(session.id);
      const reservation = reserveTurn(session.id);
      try {
        if (reservation.previous) {
          await reservation.previous;
        }
        let prompt: string;
        if (session.kind === "role") {
          const preparation = readRolePreparationRecord(
            session.role,
            session.executorId,
            session.configuration,
            session.knowledgeArea,
          );
          prompt = roleInterviewPrompt({
            role: session.role,
            roleText: readRoleTextValue(session.role),
            configuration: session.configuration,
            knowledgeArea: session.knowledgeArea,
            mustAsk: session.mustAsk,
            profile: loadProfile(session.executorId),
            notes: preparation?.notes ?? [],
            entries: rolePreparationEntries(session),
            history: [],
            task: ROLE_OPENING_TASK,
          });
        } else {
          const dossier = loadDossier(session.dossierId);
          if (!dossier || !session.side) {
            yield { kind: "failure", reason: "missing", message: FAILURE_MESSAGE.missing };
            return;
          }
          const askExperience = session.side === "заказчик" && portfolioMarked(session.caseId);
          const task = openingTask(session.role, askExperience);
          const turn = await fragmentsForTurn(session, task, "заказчик");
          if (signal?.aborted) {
            return;
          }
          prompt = materialPrompt({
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
        }
        const spoken = { text: "", failed: false };
        yield* streamKey(session, [{ role: "user", text: prompt }], spoken, signal);
        if (!spoken.failed && spoken.text && !signal?.aborted) {
          recordWhileOpen(session.id, [{ speaker: "персонаж", kind: "вопрос", text: spoken.text }]);
        }
      } finally {
        openingReservations.delete(session.id);
        reservation.complete();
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
      if (session.status !== "open" || finishing.has(session.id)) {
        return;
      }
      const text = line.trim();
      if (!text) {
        return;
      }
      const reservation = reserveTurn(session.id);
      try {
        if (reservation.previous) {
          await reservation.previous;
        }
        const current = loadSession(session.id);
        if (!current || current.status !== "open") {
          return;
        }
        let promptText: string;
        if (current.kind === "role") {
          const preparation = readRolePreparationRecord(
            current.role,
            current.executorId,
            current.configuration,
            current.knowledgeArea,
          );
          promptText = roleInterviewPrompt({
            role: current.role,
            roleText: readRoleTextValue(current.role),
            configuration: current.configuration,
            knowledgeArea: current.knowledgeArea,
            mustAsk: current.mustAsk,
            profile: loadProfile(current.executorId),
            notes: preparation?.notes ?? [],
            entries: rolePreparationEntries(current),
            history: readTranscriptRows(current.id),
            task: `${ROLE_REPLY_TASK}\n\nРеплика исполнителя:\n${text}`,
          });
        } else {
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
          promptText = task.text;
        }
        const duplicate = sameUnanswered(current.id, text);
        const spoken = { text: "", failed: false };
        yield* streamKey(current, [{ role: "user", text: promptText }], spoken, signal);
        const lines: { speaker: TranscriptSpeaker; kind: TranscriptKind; text: string }[] = [];
        if (!duplicate) {
          lines.push({ speaker: "исполнитель", kind: "реплика", text });
        }
        if (!spoken.failed && spoken.text && !signal?.aborted) {
          lines.push({ speaker: "персонаж", kind: "ответ", text: spoken.text });
        }
        recordWhileOpen(current.id, lines);
      } finally {
        reservation.complete();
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
          `SELECT id, case_id, material, service_layer, crib, created_at, files_revision
           FROM dossiers WHERE case_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(entry.caseId) as Row | undefined;
      if (!current) {
        return { ok: false, reason: "missing" };
      }
      const dossier = readDossierRecord(current);
      const layer = entry.layer;
      const next: DossierRecord = {
        ...dossier,
        id: randomUUID(),
        material: layer === "material" ? appendLayer(dossier.material, entry.text) : dossier.material,
        serviceLayer: layer === "serviceLayer" ? appendLayer(dossier.serviceLayer, entry.text) : dossier.serviceLayer,
        createdAt: recordTime(),
      };
      inTransaction(database, () => {
        database
          .prepare(
            "INSERT INTO dossiers (id, case_id, material, service_layer, crib, created_at, files_revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(next.id, next.caseId, next.material, next.serviceLayer, next.crib, next.createdAt, current.files_revision);
        database.prepare(
          `INSERT INTO dossier_files (dossier_id, name, layer, extracted_text, recognized)
           SELECT ?, name, layer, extracted_text, recognized FROM dossier_files WHERE dossier_id = ? ORDER BY rowid`,
        ).run(next.id, dossier.id);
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

    /**
     * Записывает текст роли установки по ADR-0023.
     * Роль одна из пяти и текст общий для установки. Пишет владелец.
     */
    saveRoleText(draft: { role: string; text: string; executorId?: string }): SaveRoleTextResult {
      if (foreignExecutor(draft.executorId)) {
        return { ok: false, reason: "forbidden" };
      }
      const role = draft.role.trim();
      if (!isPerformerRole(role)) {
        return { ok: false, reason: "role" };
      }
      database
        .prepare(
          `INSERT INTO role_texts (role, body) VALUES (?, ?)
           ON CONFLICT(role) DO UPDATE SET body = excluded.body`,
        )
        .run(role, draft.text.trim());
      return { ok: true };
    },

    /** Текст роли установки. Роль вне каталога и незаполненный текст дают пустую строку. */
    readRoleText(role: string): string {
      return readRoleTextValue(role);
    },

    /**
     * Дописывает заметку в ход подготовки сессии по роли.
     * Ключ хода — исполнитель, роль и уточнение; проекта здесь нет.
     */
    writeRolePreparation(draft: RolePreparationDraft): WriteRolePreparationResult {
      const role = draft.role.trim();
      const executorId = (draft.executorId ?? OWNER_EXECUTOR_ID).trim();
      const configuration = (draft.configuration ?? "").trim();
      const knowledgeArea = (draft.knowledgeArea ?? "").trim();
      const note = draft.note.trim();
      if (!role || !executorId || !note) {
        return { ok: false, reason: "incomplete" };
      }
      if (!isPerformerRole(role)) {
        return { ok: false, reason: "role" };
      }
      database
        .prepare(
          `INSERT INTO role_preparation_notes (id, role, executor_id, configuration, knowledge_area, note)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), role, executorId, configuration, knowledgeArea, note);
      const preparation = readRolePreparationRecord(role, executorId, configuration, knowledgeArea);
      if (!preparation) {
        throw new Error("Ход подготовки по роли не записан");
      }
      return { ok: true, preparation };
    },

    /** Возвращает ход подготовки сессии по роли. Заметок ещё нет — записи нет. */
    readRolePreparation(
      role: string,
      configuration: string,
      knowledgeArea: string,
      executorId: string,
    ): RolePreparationRecord | undefined {
      const value = role.trim();
      if (!isPerformerRole(value)) {
        return undefined;
      }
      return readRolePreparationRecord(value, executorId.trim(), configuration.trim(), knowledgeArea.trim());
    },

    /** Возвращает записи хода сессии по роли, включая закрытые. Чужая роль — пустой список. */
    readRolePreparationEntries(
      role: string,
      configuration: string,
      knowledgeArea: string,
      executorId: string,
    ): RolePreparationEntry[] {
      const value = role.trim();
      if (!isPerformerRole(value)) {
        return [];
      }
      return readRolePreparationEntriesFrom(value, executorId.trim(), configuration.trim(), knowledgeArea.trim());
    },
  };
}
