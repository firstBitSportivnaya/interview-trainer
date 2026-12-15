import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type CaseRecord,
  type DossierLayerName,
  type DossierRecord,
  isDossierLayer,
  isPerformerRole,
  isSide,
  type OwnerProfile,
  type PerformerRole,
  type PreparationEntry,
  type PreparationKind,
  type PreparationRecord,
  type ReviewFacts,
  type ReviewRecord,
  type RolePreparationEntryKind,
  type SessionRecord,
  type SessionStatus,
  type Side,
  type SourceFileRecord,
  type SourceFileSummary,
  type SourcePlace,
  type TranscriptKind,
  type TranscriptLine,
  type TranscriptSpeaker,
  type UnreadFileRecord,
} from "./trainer-domain.ts";
import { parseReviewBlock } from "./trainer-review.ts";
import {
  integerColumn,
  inTransaction,
  readStoredKey,
  revealSecret,
  type Row,
  type StoredKey,
  textColumn,
} from "./trainer-store.ts";

export const SESSION_COLUMNS =
  "id, kind, case_id, dossier_id, side, character_name, role, executor_id, key_id, status, created_at, configuration, knowledge_area, must_ask";

/** Время записи. Не раньше предыдущей записи: часы машины могут идти назад. */
export function recordTime(previous = ""): string {
  const now = new Date().toISOString();
  return previous !== "" && previous > now ? previous : now;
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

export function readDossierRecord(row: Row): DossierRecord {
  return {
    ...(row.files_revision === "" ? { filesUnknown: true } : {}),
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

function readSourceFileSummary(row: Row): SourceFileSummary {
  const layer = textColumn(row, "layer");
  if (!isDossierLayer(layer)) {
    throw new Error("Запись хранилища повреждена");
  }
  return {
    id: textColumn(row, "id"),
    caseId: textColumn(row, "case_id"),
    name: textColumn(row, "name"),
    layer,
    textUnits: integerColumn(row, "text_units"),
    recognized: integerColumn(row, "recognized") === 1,
  };
}

export function readUnreadFileRecord(row: Row): UnreadFileRecord {
  return {
    id: textColumn(row, "id"),
    caseId: textColumn(row, "case_id"),
    name: textColumn(row, "name"),
  };
}

/** Оставляет только номера слайдов, которые можно сохранить. */
export function keptPlaces(places: readonly SourcePlace[] | undefined): SourcePlace[] {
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

/** Текстовая колонка, которой прежняя форма не знала. NULL читается пустой строкой. */
function textOrEmpty(row: Row, column: string): string {
  const value = row[column];
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new Error("Запись хранилища повреждена");
  }
  return value;
}

/** Вопросы сессии по роли. Пустая колонка — вопросов нет. */
function mustAskQuestions(raw: string): string[] {
  if (raw === "") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Запись хранилища повреждена");
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("Запись хранилища повреждена");
  }
  return [...parsed];
}

export function readSessionRecord(row: Row): SessionRecord {
  const role = textColumn(row, "role");
  const kind = textOrEmpty(row, "kind") || "project";
  const sideText = textOrEmpty(row, "side");
  const side: Side | "" = isSide(sideText) ? sideText : "";
  const status = textColumn(row, "status");
  if (
    !isPerformerRole(role) ||
    (kind !== "project" && kind !== "role") ||
    !isSessionStatus(status) ||
    (kind === "project" && side === "")
  ) {
    throw new Error("Запись хранилища повреждена");
  }
  return {
    id: textColumn(row, "id"),
    kind,
    caseId: textOrEmpty(row, "case_id"),
    dossierId: textOrEmpty(row, "dossier_id"),
    side,
    character: textColumn(row, "character_name"),
    role,
    executorId: textColumn(row, "executor_id"),
    keyId: textColumn(row, "key_id"),
    status,
    createdAt: textColumn(row, "created_at"),
    configuration: textOrEmpty(row, "configuration"),
    knowledgeArea: textOrEmpty(row, "knowledge_area"),
    mustAsk: mustAskQuestions(textOrEmpty(row, "must_ask")),
  };
}

export function trainerRecords(database: DatabaseSync, databaseFile: string) {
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
    if (!secret) {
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

  function loadSourceFileSummaries(caseId: string): SourceFileSummary[] {
    const rows = database
      .prepare(
        `SELECT id, case_id, name, layer, text_units, recognized
         FROM source_files WHERE case_id = ? ORDER BY rowid`,
      )
      .all(caseId) as Row[];
    return rows.map((row) => readSourceFileSummary(row));
  }

  function loadUnreadFiles(caseId: string): UnreadFileRecord[] {
    const rows = database
      .prepare("SELECT id, case_id, name FROM unread_files WHERE case_id = ? ORDER BY rowid")
      .all(caseId) as Row[];
    return rows.map((row) => readUnreadFileRecord(row));
  }

  /** Копируем только вычитанные тексты. Снимки сессий до версии 9 остаются прежними. */
  function rememberSessionFiles(sessionId: string, dossierId: string): void {
    const insert = database.prepare(
      "INSERT INTO session_files (id, session_id, name, layer, extracted_text, recognized) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const files = database.prepare(
      "SELECT name, layer, extracted_text, recognized FROM dossier_files WHERE dossier_id = ? ORDER BY rowid",
    );
    for (const file of files.iterate(dossierId)) {
      insert.run(randomUUID(), sessionId, file.name, file.layer, file.extracted_text, file.recognized);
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
      .prepare("SELECT id, case_id, material, service_layer, crib, created_at, files_revision FROM dossiers WHERE id = ?")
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

  /**
   * Пишет разбор, только если сессия ещё открыта.
   * Повтор или чужое завершение оставляет прежний статус и ход.
   */
  function saveFinishedReview(
    sessionId: string,
    prose: string,
    facts: ReviewFacts | undefined,
    apply: (session: SessionRecord, facts: ReviewFacts) => void,
  ): void {
    inTransaction(database, () => {
      const stillOpen = loadSession(sessionId);
      if (!stillOpen || stillOpen.status !== "open") {
        throw new Error("Сессия уже закончена");
      }
      database
        .prepare(
          "UPDATE sessions SET status = 'finished', review = ?, review_facts = ? WHERE id = ? AND status = 'open'",
        )
        .run(prose, facts ? JSON.stringify(facts) : "", sessionId);
      if (facts) {
        apply(stillOpen, facts);
      }
    });
  }

  return {
    applyReviewFacts,
    applyRoleReviewFacts,
    assignmentExists,
    caseExists,
    caseQuery,
    hasOpeningQuestion,
    insertCase,
    loadCase,
    loadDossier,
    loadHeldFiles,
    loadKey,
    loadPreparationEntries,
    loadPreparationEntry,
    loadProfile,
    loadSession,
    loadSourceFileSummaries,
    loadSourceFiles,
    loadUnreadFiles,
    portfolioMarked,
    readPreparationRecord,
    readReviewRow,
    readTranscriptRows,
    recordWhileOpen,
    rememberSessionFiles,
    sameUnanswered,
    saveFinishedReview,
  };
}
