import { draftScript, sessionScript } from "./web-client.ts";

import {
  customerVoices,
  DRAFT_LIMIT,
  PERFORMER_ROLES,
  type AccountRole,
  type AccountSummary,
  type ApproveDossierResult,
  type CaseRecord,
  type ChangePasswordResult,
  type CreateAccountResult,
  type CustomerRecord,
  type AddSourceFileResult,
  type DisableAccountResult,
  type NoteUnreadFileResult,
  type DossierLayerName,
  type DossierLayers,
  type DossierRecord,
  type DraftDossierResult,
  type EntranceActor,
  type FirstAdministratorResult,
  type KeyDraft,
  type KeySummary,
  type AcceptProposalResult,
  type AssignExecutorResult,
  type AssignmentRecord,
  type DismissPreparationResult,
  type DeleteKeyResult,
  type DeleteRecordResult,
  type FinishSessionResult,
  type OpenEntranceResult,
  type OpenSessionResult,
  type OwnerProfile,
  type PreparationEntry,
  type ReviewRecord,
  type RevokeAssignmentResult,
  type SaveCaseResult,
  type SaveKeyResult,
  type SaveProfileResult,
  type SaveProxyResult,
  type SaveRoleTextResult,
  type SessionRecord,
  type SetPortfolioSentResult,
  type SourceFileSummary,
  type SpeechEvent,
  type TranscriptLine,
  type UnreadFileRecord,
} from "./trainer.ts";

/** Ядро, которым веб пользуется тем же путём, что и проверка. */
export type Trainer = {
  saveKey(draft: KeyDraft & { actor?: EntranceActor }): SaveKeyResult;
  listKeys(actor?: EntranceActor): KeySummary[];
  saveProxy(draft: { proxyUrl: string; actor?: EntranceActor }): SaveProxyResult;
  clearProxy(draft?: { actor?: EntranceActor }): { ok: true } | { ok: false; reason: "forbidden" };
  proxyPreview(actor?: EntranceActor): string | undefined;
  saveCase(draft: { customerName: string; title: string; characters?: string[]; actor?: EntranceActor }): SaveCaseResult;
  addCase(draft: { customerId: string; title: string; characters?: string[]; actor?: EntranceActor }): SaveCaseResult;
  listCustomers(actor?: EntranceActor): CustomerRecord[];
  listCases(actor?: EntranceActor): CaseRecord[];
  readCase(caseId: string, actor?: EntranceActor): CaseRecord | undefined;
  saveProfile(draft: OwnerProfile & { actor?: EntranceActor }): SaveProfileResult;
  readProfile(executorId?: string, actor?: EntranceActor): OwnerProfile | undefined;
  addSourceFile(draft: {
    caseId: string;
    name: string;
    layer: string;
    extractedText: string;
    actor?: EntranceActor;
  }): AddSourceFileResult;
  noteUnreadFile(draft: { caseId: string; name: string; executorId?: string; actor?: EntranceActor }): NoteUnreadFileResult;
  listSourceFiles(caseId: string, actor?: EntranceActor): SourceFileSummary[];
  draftDossier(
    draft: { caseId: string; keyId: string; actor?: EntranceActor } & DossierLayers,
    onText?: (received: number) => void,
  ): Promise<DraftDossierResult>;
  approveDossier(
    draft: { caseId: string; filesRevision?: string; actor?: EntranceActor } & DossierLayers,
  ): ApproveDossierResult;
  readApprovedDossier(caseId: string, actor?: EntranceActor): DossierRecord | undefined;
  readDossier(dossierId: string, actor?: EntranceActor): DossierRecord | undefined;
  openSession(draft: {
    caseId: string;
    dossierId: string;
    side: string;
    character: string;
    role: string;
    executorId: string;
    keyId: string;
    actor?: EntranceActor;
  }): OpenSessionResult;
  openRoleSession(draft: {
    role: string;
    configuration?: string;
    knowledgeArea?: string;
    mustAsk?: string[];
    executorId: string;
    keyId: string;
    actor?: EntranceActor;
  }): OpenSessionResult;
  saveRoleText(draft: { role: string; text: string; actor?: EntranceActor }): SaveRoleTextResult;
  readRoleText(role: string, actor?: EntranceActor): string;
  readSession(sessionId: string, actor?: EntranceActor): SessionRecord | undefined;
  readTranscript(sessionId: string, actor?: EntranceActor): TranscriptLine[] | undefined;
  readReview(sessionId: string, actor?: EntranceActor): ReviewRecord | undefined;
  finishSession(sessionId: string, actor?: EntranceActor): Promise<FinishSessionResult>;
  listSessions(actor?: EntranceActor): SessionRecord[];
  openingQuestion(sessionId: string, signal?: AbortSignal, actor?: EntranceActor): AsyncIterable<SpeechEvent>;
  reply(sessionId: string, line: string, signal?: AbortSignal, actor?: EntranceActor): AsyncIterable<SpeechEvent>;
  listOpenSessions(actor?: EntranceActor): SessionRecord[];
  setPortfolioSent(caseId: string, sent: boolean, actor?: EntranceActor): SetPortfolioSentResult;
  readPreparationEntries(
    caseId: string,
    role: string,
    executorId: string,
    actor?: EntranceActor,
  ): PreparationEntry[];
  readPreparationEntry(entryId: string, actor?: EntranceActor): PreparationEntry | undefined;
  dismissPreparation(entryId: string, actor?: EntranceActor): DismissPreparationResult;
  acceptProposal(entryId: string, actor?: EntranceActor): AcceptProposalResult;
  assignExecutor(draft: {
    executorId: string;
    caseId: string;
    actorId?: string;
    actor?: EntranceActor;
  }): AssignExecutorResult;
  revokeAssignment(draft: {
    executorId: string;
    caseId: string;
    actorId?: string;
    actor?: EntranceActor;
  }): RevokeAssignmentResult;
  listUnreadFiles(caseId: string, actor?: EntranceActor): UnreadFileRecord[];
  listAssignments(caseId: string, actor?: EntranceActor): AssignmentRecord[];
  deleteCustomer(draft: { customerId: string; actor?: EntranceActor }): DeleteRecordResult;
  deleteCase(draft: { caseId: string; actor?: EntranceActor }): DeleteRecordResult;
  deleteKey(draft: { keyId: string; actor?: EntranceActor }): DeleteKeyResult;
  deleteSourceFile(draft: { fileId: string; actor?: EntranceActor }): DeleteRecordResult;
  listDossiers(caseId: string, actor?: EntranceActor): DossierRecord[];
  deleteDossier(draft: { dossierId: string; actor?: EntranceActor }): DeleteRecordResult;
  hasActingAdministrator(): boolean;
  inEntranceMode(): boolean;
  createFirstAdministrator(draft: { login: string; password: string }): FirstAdministratorResult;
  createAccount(draft: {
    actor?: EntranceActor;
    login: string;
    password: string;
    role: string;
  }): CreateAccountResult;
  changePassword(draft: { actor?: EntranceActor; login: string; password: string }): ChangePasswordResult;
  changeRole(draft: { actor?: EntranceActor; login: string; role: string }): DisableAccountResult | { ok: false; reason: "role" };
  enableAccount(draft: { actor?: EntranceActor; login: string }): DisableAccountResult;
  disableAccount(draft: { actor?: EntranceActor; login: string }): DisableAccountResult;
  listAccounts(actor?: EntranceActor): AccountSummary[];
  openEntrance(draft: { login: string; password: string }): OpenEntranceResult;
  resumeEntrance(token: string): EntranceActor | undefined;
  endEntrance(token: string): boolean;
};

export type CaseAction =
  | "draft"
  | "approve"
  | "session"
  | "file"
  | "portfolio"
  | "preparation"
  | "assignment"
  | "delete"
  | "file-delete"
  | "dossier-delete";
export type SessionAction = "opening" | "ask" | "finish";

const PROTOCOL_LABEL: Record<KeySummary["protocol"], string> = {
  anthropic: "Anthropic",
  "openai-compatible": "Совместимый с OpenAI",
};

export const KEY_ERROR: Record<Exclude<SaveKeyResult, { ok: true }>["reason"], string> = {
  incomplete: "Заполните протокол, базовый адрес, имя модели и секрет.",
  protocol: "Выберите протокол Anthropic или совместимый с OpenAI.",
  forbidden: "Ключ записывает владелец.",
};

export const PROXY_ERROR: Record<Exclude<SaveProxyResult, { ok: true }>["reason"], string> = {
  address: "Укажите адрес прокси: схема http или https и хост.",
  forbidden: "Прокси записывает владелец.",
};

export const CASE_ERROR: Record<Exclude<SaveCaseResult, { ok: true }>["reason"], string> = {
  incomplete: "Укажите заказчика и название проекта.",
  missing: "Заказчик не найден.",
  forbidden: "Проект создаёт владелец.",
};

export const APPROVE_ERROR: Record<"incomplete" | "forbidden", string> = {
  incomplete: "Пустое досье не утверждается: заполните хотя бы один слой.",
  forbidden: "Досье утверждает владелец.",
};

/** Фразы отказа удаления. Причина относится к той записи, которую владелец убирает. */
export const DELETE_ERROR: Record<
  Exclude<DeleteRecordResult, { ok: true }>["reason"] | Exclude<DeleteKeyResult, { ok: true }>["reason"] | "confirm",
  string
> = {
  missing: "Запись не найдена.",
  forbidden: "Удаляет владелец.",
  referenced: "Заказчика нельзя удалить: у него есть проекты.",
  sessions: "Проект нельзя удалить: по нему есть сессии.",
  current: "Текущую утверждённую версию досье удалить нельзя.",
  used: "Версию досье нельзя удалить: с ней открывали сессию.",
  open: "Ключ нельзя удалить: его использует открытая сессия.",
  confirm: "Подтвердите удаление.",
  secret: "Средства ОС не убрали секрет ключа. Ключ остался на месте.",
};

/** Что страница говорит после удаления. */
export const DELETED_NOTICE: Record<string, string> = {
  customer: "Заказчик удалён.",
  project: "Проект удалён вместе с файлами, версиями досье, назначениями и ходом подготовки.",
  key: "Ключ удалён.",
  "key-secret": "Секрет ключа удалён. Название осталось в истории завершённых сессий.",
  file: "Файл удалён. Утверждённое досье и снимки сессий сохранили текст.",
  dossier: "Версия досье удалена.",
};

export const SESSION_ERROR: Record<Exclude<OpenSessionResult, { ok: true }>["reason"] | "character" | "voice", string> = {
  incomplete: "Заполните проект, сторону, персонажа, роль исполнителя и ключ.",
  missing: "Проект, досье или ключ не найдены.",
  role: "Выберите роль исполнителя.",
  side: "Выберите сторону сессии.",
  open: "Сессия этой тройки уже открыта.",
  assignment: "Назначения на этот проект нет.",
  forbidden: "Действие недоступно этой учётной записи.",
  character: "Выберите персонажа заказчика.",
  voice: "Выберите голос внутренней команды.",
};

/** Отказ открыть сессию по роли: роль вне каталога, ключа нет или не заполнено поле. */
export const ROLE_SESSION_ERROR: Record<"role" | "missing" | "incomplete" | "forbidden", string> = {
  role: "Выберите роль исполнителя.",
  missing: "Ключ не найден или его секрет удалён.",
  incomplete: "Заполните роль и ключ.",
  forbidden: "Действие недоступно этой учётной записи.",
};

/** Отказ записать текст роли. */
export const ROLE_TEXT_ERROR: Record<"role" | "forbidden", string> = {
  role: "Выберите роль исполнителя.",
  forbidden: "Текст роли записывает владелец.",
};

export const SPEECH_ERROR: Record<"timeout" | "model" | "missing" | "secret", string> = {
  timeout: "Модель не ответила вовремя.",
  model: "Модель вернула ошибку.",
  missing: "Сессия не найдена.",
  secret: "Секрет ключа не читается.",
};

/** Голоса стороны «внутренняя команда». Голоса заказчика среди них нет. */
export const INTERNAL_VOICES = ["руководитель проекта", "функциональный архитектор", "технический архитектор"] as const;

type FailureEvent = Extract<SpeechEvent, { kind: "failure" }>;

/** Класс сбоя модели. Текст поставщика сюда не входит. */
export const MODEL_DETAIL_TEXT: Record<NonNullable<FailureEvent["detail"]>, string> = {
  auth: "Секрет ключа не принят. Откройте страницу ключей и запишите секрет заново.",
  busy: "Модель просит подождать: слишком много запросов. Повторите позже.",
  rejected: "Сбой на стороне модели. Повторите позже.",
  name: "Имя модели или базовый адрес не найдены. Проверьте оба поля на странице ключей.",
  large: "Текст сессии слишком большой для одного вызова.",
  cut: "Ответ оборвался на потолке длины вывода.",
  unreachable: "Машина не соединилась с базовым адресом ключа. Проверьте адрес на странице ключей.",
  proxy: "Прокси установки не открылся или не пропустил соединение. Проверьте адрес на странице ключей.",
};

/** Фраза сбоя для страницы: класс сбоя важнее общей фразы. */
export function speechFailureText(event: FailureEvent): string {
  return (event.detail && MODEL_DETAIL_TEXT[event.detail]) || event.message;
}

export const DRAFT_ERROR: Record<Exclude<DraftDossierResult, { ok: true }>["reason"], string> = {
  incomplete: "Вставьте текст хотя бы одного слоя и выберите ключ. Пустые поля и файлы без текста черновик не собирают.",
  missing: "Проект или ключ не найдены. Черновик не собирался.",
  forbidden: "Черновик досье собирает руководитель.",
  timeout:
    "Модель не ответила вовремя: пауза между кусками ответа длиннее срока ожидания. Черновик не собран, досье не изменилось.",
  model:
    "Вызов не дошёл до текста черновика. Проверьте базовый адрес, имя модели и секрет на странице ключей, затем соберите черновик ещё раз. Текст ответа на страницу не выводится. Черновик не собран, досье не изменилось.",
  secret: "Секрет ключа не читается. Черновик не собирался.",
  limit: `Ответ модели длиннее ${DRAFT_LIMIT / 1024} КиБ. Черновик такой длины не записывается. Досье не изменилось.`,
  shape:
    "Ответ модели не является JSON с тремя строками: материал проекта, служебный слой и шпаргалка проекта. Текст ответа на страницу не выводится. Черновик не собран, досье не изменилось.",
};

export const FILE_ERROR: Record<Exclude<AddSourceFileResult, { ok: true }>["reason"], string> = {
  layer: "Выберите слой. Тренажёр слой не назначает сам.",
  forbidden: "Слой файла называет владелец.",
  incomplete: "Выберите файл.",
  missing: "Проект не найден.",
};

export const ASSIGNMENT_ERROR: Record<Exclude<AssignExecutorResult, { ok: true }>["reason"], string> = {
  incomplete: "Укажите исполнителя.",
  missing: "Назначения на этот проект нет.",
  forbidden: "Назначение записывает владелец.",
};

/** Отказ операции с людьми установки. */
export const ACCOUNT_ERROR: Record<
  Exclude<CreateAccountResult, { ok: true }>["reason"] |
    Exclude<ChangePasswordResult, { ok: true }>["reason"] |
    Exclude<DisableAccountResult, { ok: true }>["reason"],
  string
> = {
  forbidden: "Людей ведёт администратор.",
  incomplete: "Укажите логин.",
  role: "Выберите роль: администратор, руководитель или исполнитель.",
  duplicate: "Такой логин уже есть.",
  password: "Пароль короче 8 знаков.",
  missing: "Учётная запись не найдена.",
  lastAdmin: "Последнего действующего администратора нельзя отключить и нельзя перевести на другую роль.",
};

export const BOOTSTRAP_ERROR: Record<
  Exclude<FirstAdministratorResult, { ok: true }>["reason"],
  string
> = {
  forbidden: "Первый администратор уже заведён. Войдите с ним.",
  incomplete: "Укажите логин.",
  duplicate: "Такой логин уже есть.",
  password: "Пароль короче 8 знаков.",
};

export const LAYER_LABEL: Record<DossierLayerName, string> = {
  material: "Материал проекта",
  serviceLayer: "Служебный слой",
  crib: "Шпаргалка проекта",
};

/** Экранирует текст владельца, чтобы вставленный слой не стал разметкой. */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

type ShellSection = "overview" | "projects" | "session" | "review" | "profile" | "keys";

/** Разделы оболочки. Обзор — первая страница, ключи — своя. */
const SHELL_SECTIONS: Array<{ id: ShellSection; label: string; href: string }> = [
  { id: "overview", label: "Обзор", href: "/" },
  { id: "projects", label: "Проекты", href: "/cases" },
  { id: "session", label: "Сессия", href: "/sessions" },
  { id: "review", label: "Разбор", href: "/reviews" },
  { id: "profile", label: "Профиль", href: "/profile" },
  { id: "keys", label: "Ключи", href: "/keys" },
];

const SHELL_ICONS = ["◫", "▤", "◉", "▧", "♙", "⌘"] as const;

/** Оболочка установки: вид макета, шесть разделов, крошка и подпись локальной установки. */
function page(
  title: string,
  body: string,
  section: ShellSection,
  options?: { crumb?: string; navCurrent?: boolean; actor?: EntranceActor; public?: boolean },
): string {
  const current = SHELL_SECTIONS.find((item) => item.id === section) ?? SHELL_SECTIONS[0];
  const crumb = options?.crumb ?? current.label;
  const navCurrent = options?.navCurrent !== false;
  const link = (item: (typeof SHELL_SECTIONS)[number], index: number): string => {
    const mark = navCurrent && item.id === section ? ` aria-current="page"` : "";
    return `<a href="${item.href}"${mark}><span aria-hidden="true">${SHELL_ICONS[index]}</span>${item.label}</a>`;
  };
  const workspace = SHELL_SECTIONS.slice(0, 4)
    .map((item, index) => link(item, index))
    .join("");
  const settings = SHELL_SECTIONS.slice(4)
    .map((item, index) => link(item, index + 4))
    .join("");
  const peopleLink =
    options?.actor?.role === "администратор"
      ? `<a href="/people"><span aria-hidden="true">♙</span>Люди</a>`
      : "";
  const account = options?.actor
    ? `<div class="sidebar-bottom"><div class="avatar" aria-hidden="true">${escapeHtml(options.actor.login.slice(0, 1).toUpperCase())}</div><div><strong>${escapeHtml(options.actor.login)}</strong><small>${escapeHtml(options.actor.role)}</small></div></div>
      <form method="post" action="/logout"><button type="submit">Выйти</button></form>`
    : `<div class="sidebar-bottom"><div class="avatar" aria-hidden="true">В</div><div><strong>Владелец</strong><small>Локальная установка</small></div></div>`;
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <script>
    try { document.documentElement.dataset.theme = localStorage.getItem("theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"); } catch { document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"; }
  </script>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root, [data-theme="light"] { --error: #9f1239; --bg: #f3f6f4; --ink: #1a2421; --muted: #3d4f49; --line: #d9e3de; --accent: #0f6e62; --accent-dark: #0b564d; --soft: #e5f3ef; --surface: #ffffff; --on-accent: #ffffff; --shadow: 0 6px 25px #28284a08; }
    [data-theme="dark"] { --error: #ffabb8; --bg: #121916; --ink: #e7f0ec; --muted: #c5d5ce; --line: #2a3833; --accent: #3dbeb0; --accent-dark: #2a9d90; --soft: #1c2e29; --surface: #1a2420; --on-accent: #121916; }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
    button, input, select, textarea { font: inherit; }
    button { cursor: pointer; }
    button:focus-visible,
    input:focus-visible,
    select:focus-visible,
    textarea:focus-visible,
    a:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
    .shell { min-height: 100vh; display: grid; grid-template-columns: 242px minmax(0, 1fr); }
    aside { position: sticky; top: 0; height: 100vh; overflow: auto; background: var(--surface); border-right: 1px solid var(--line); padding: 27px 16px 20px; display: flex; flex-direction: column; gap: 32px; }
    .brand { display: flex; align-items: center; gap: 11px; margin: 0; padding: 0 9px; font-size: 15px; font-weight: 800; line-height: 1.25; }
    .logo { height: 37px; width: 37px; display: grid; place-items: center; background: var(--accent); color: var(--on-accent); border-radius: 12px; font-size: 20px; }
    .brand small { display: block; font-size: 11px; color: var(--muted); font-weight: 500; margin-top: 3px; }
    .nav-title { color: var(--muted); font-size: 10px; font-weight: 800; letter-spacing: 0.11em; text-transform: uppercase; padding: 0 12px; margin: 18px 0 10px; }
    nav .nav-title:first-child { margin-top: 0; }
    aside nav { display: grid; gap: 4px; }
    .crumb { display: block; }
    nav a { display: flex; align-items: center; gap: 12px; text-decoration: none; border-radius: 10px; color: var(--muted); padding: 11px 12px; font-weight: 600; }
    nav a:hover { background: var(--soft); }
    nav a[aria-current="page"] { color: var(--accent); background: var(--soft); }
    nav a span[aria-hidden="true"] { font-size: 18px; width: 20px; text-align: center; }
    dialog { width: min(32rem, calc(100% - 2rem)); max-height: calc(100% - 2rem); border: 1px solid var(--line); border-radius: 16px; padding: 24px; color: var(--ink); background: var(--surface); }
    dialog::backdrop { background: #191c2c66; }
    .sidebar-bottom { margin-top: auto; border-top: 1px solid var(--line); padding: 19px 9px 0; display: flex; align-items: center; gap: 10px; }
    .avatar { width: 35px; height: 35px; background: var(--soft); color: var(--accent); border-radius: 12px; display: grid; place-items: center; font-weight: 800; }
    .sidebar-bottom small { display: block; color: var(--muted); font-weight: 500; }
    .workspace { min-width: 0; }
    header { min-height: 76px; background: var(--surface); border-bottom: 1px solid var(--line); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 0 44px; }
    .crumb { margin: 0; color: var(--muted); }
    .crumb strong { color: var(--muted); font-weight: 600; }
    .local { margin: 0; color: var(--muted); font-size: 12px; }
    main { max-width: 1450px; margin: auto; padding: 36px 44px 60px; }
    .card { background: var(--surface); border: 1px solid var(--line); border-radius: 16px; box-shadow: var(--shadow); padding: 24px; }
    h1 { margin: 5px 0 3px; font-size: 29px; letter-spacing: -0.045em; line-height: 1.2; }
    h2 { font-size: 16px; letter-spacing: -0.02em; }
    main a { color: var(--accent); font-weight: 600; text-decoration: underline; text-underline-offset: 2px; }
    .actions a, a.primary { text-decoration: none; font-weight: 700; }
    .heading { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; margin-bottom: 22px; }
    .heading h1 { margin: 5px 0 3px; }
    .eyebrow { margin: 0; color: var(--accent); font-size: 11px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; }
    .lede { margin: 0; color: var(--muted); }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .actions a, .actions button { margin-top: 0; text-decoration: none; }
    .actions a { display: inline-flex; align-items: center; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); color: var(--muted); padding: 10px 15px; font-weight: 700; }
    label { display: block; margin: 15px 0; color: var(--muted); font-weight: 700; font-size: 12px; }
    input, select, textarea { display: block; width: 100%; margin-top: 7px; border: 1px solid var(--line); background: var(--surface); border-radius: 10px; padding: 11px 12px; color: var(--ink); font-weight: 400; }
    textarea { min-height: 100px; resize: vertical; }
    button { margin-top: 0.5rem; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); color: var(--muted); padding: 10px 15px; font-weight: 700; }
    button.danger { border-color: #fecdd3; color: var(--error); }
    button:hover, .actions a:hover { border-color: var(--accent); }
    button.primary, a.primary { display: inline-flex; align-items: center; background: var(--accent); border: 1px solid var(--accent); border-radius: 10px; color: var(--on-accent); padding: 10px 15px; text-decoration: none; font-weight: 700; }
    button.primary:hover, a.primary:hover { background: var(--accent-dark); color: var(--on-accent); }
    .sheet { max-width: 760px; }
    .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 16px; }
    .columns { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(16rem, 0.8fr); gap: 28px; align-items: start; }
    .stack { display: grid; gap: 28px; }
    .stack > * { margin: 0; }
    .hero { background: var(--soft); border-radius: 16px; padding: 28px; margin: 0 0 28px; }
    .hero h2 { margin: 6px 0; font-size: 22px; }
    .status { display: inline-block; border-radius: 999px; padding: 2px 10px; background: #e7f7f1; color: #198b69; font-size: 12px; font-weight: 700; }
    .status.warn { background: #fff6e8; color: #8a5a0c; }
    .project { display: block; padding: 16px 0 4px; border-top: 1px solid var(--line); }
    .project-top { display: flex; gap: 12px; align-items: flex-start; flex-wrap: wrap; }
    .project-top > div { flex: 1; min-width: 10rem; }
    .project-top .status { margin-left: auto; }
    .meta-row { display: flex; flex-wrap: wrap; gap: 8px 32px; }
    .project-top .mark, .session-row .mark { width: 36px; height: 36px; flex: none; display: grid; place-items: center; border-radius: 10px; background: var(--soft); color: var(--accent); }
    .meta-label { display: block; color: var(--muted); font-size: 12px; font-weight: 700; }
    .meta-val { font-weight: 700; }
    .session-row { display: flex; gap: 12px; align-items: center; padding: 10px 0; border-top: 1px solid var(--line); }
    .how-start { display: grid; gap: 0; }
    .how-start li { display: flex; gap: 12px; align-items: center; margin: 0; padding: 12px 0; border: none; border-top: 1px solid var(--line); background: transparent; color: var(--ink); }
    .step-num { color: var(--accent); font-weight: 800; font-variant-numeric: tabular-nums; }
    details { margin-top: 16px; }
    summary { cursor: pointer; font-weight: 700; }
    form[aria-label="Слои досье"] { display: flex; flex-wrap: wrap; gap: 6px; }
    form[aria-label="Слои досье"] button { background: transparent; border-color: transparent; color: var(--muted); }
    form[aria-label="Слои досье"] button[aria-pressed="true"] { background: var(--soft); color: var(--accent); }
    .layer-panel { margin-top: 12px; padding: 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
    .chat-layout { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(16rem, 0.8fr); gap: 28px; align-items: start; }
    ol#transcript { list-style: none; padding: 0; margin: 0; }
    .message { display: flex; gap: 10px; max-width: 80%; margin: 12px 0; }
    .message.mine { margin-left: auto; flex-direction: row-reverse; }
    .message .avatar { width: 32px; height: 32px; flex: none; display: grid; place-items: center; border-radius: 10px; background: var(--soft); color: var(--accent); font-weight: 800; }
    .bubble { background: var(--surface); border-radius: 14px; padding: 10px 14px; min-width: 0; overflow-wrap: anywhere; }
    .message.mine .bubble { background: var(--soft); }
    .who { display: block; font-size: 12px; font-weight: 700; color: var(--muted); }
    .chat-form form { display: flex; gap: 8px; align-items: flex-end; border: 1px solid var(--line); border-radius: 14px; padding: 8px; }
    .chat-form label { flex: 1; margin: 0; }
    .chat-form textarea { border: none; margin-top: 0; min-height: 72px; }
    .chat-form button { flex: none; }
    .modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
    .modal-head h2 { margin: 0; }
    button.close { border: none; background: transparent; font-size: 20px; line-height: 1; padding: 4px 8px; }
    .error { color: var(--error); }
    li { margin: 0.4rem 0; }
    pre, #live { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; max-width: 100%; }
    .layers { list-style: none; padding: 0; margin: 1rem 0; }
    .layers li { display: grid; gap: 0.15rem; margin: 0; padding: 0.75rem 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
    .layers .meta { color: var(--muted); }
    .steps { list-style: none; display: flex; gap: 0.5rem; padding: 0; margin: 0.4rem 0 0.8rem; }
    .steps li { flex: 1; margin: 0; padding: 0.55rem 0.7rem; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); color: var(--muted); }
    .steps li.done { color: var(--ink); border-color: var(--line); background: var(--surface); }
    .steps li.current { color: var(--ink); border-color: var(--accent); background: var(--soft); }
    .steps li.bad { color: #9f1239; border-color: #fecdd3; background: #fff1f2; }
    ol.steps.how-start { display: grid; }
    ol.steps.how-start li { flex: none; display: flex; gap: 12px; align-items: center; border: none; border-top: 1px solid var(--line); border-radius: 0; background: transparent; color: var(--ink); }
    ol.steps.how-start li.done { color: var(--muted); }
    ol.steps.how-start li.done .step-num { color: var(--muted); }
    ol.steps.how-start li.current { color: var(--ink); font-weight: 700; }
    #draft-count { font-variant-numeric: tabular-nums; color: var(--ink); }
    .error-box { white-space: pre-wrap; margin: 0.8rem 0; padding: 0.8rem 1rem; border: 1px solid #fecdd3; border-radius: 0.45rem; background: #fff1f2; color: #9f1239; }
    code { letter-spacing: 0.04em; }
    section { margin: 1.5rem 0; }
    ol { padding-left: 1.2rem; }
    @media (max-width: 1000px) {
      header { padding: 0 24px; }
      main { padding: 28px 24px 50px; }
      .columns, .chat-layout { grid-template-columns: 1fr; }
      .context { order: -1; }
    }
    @media (max-width: 720px) {
      .shell { display: block; max-width: 100%; overflow-x: clip; }
      aside { position: static; height: auto; overflow: visible; padding: 12px 14px; gap: 10px; }
      .brand small, .sidebar-bottom, .nav-title { display: none; }
      aside nav { display: flex; flex-wrap: wrap; overflow: visible; max-width: 100%; gap: 4px; }
      nav a { width: auto; white-space: normal; padding: 8px 10px; font-size: 12px; }
      header { min-height: 54px; padding: 0 16px; }
      main { padding: 24px 16px 40px; }
      h1 { font-size: 25px; }
      .heading { align-items: flex-start; flex-direction: column; }
      .form-grid { grid-template-columns: 1fr; }
      .steps { flex-wrap: wrap; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <aside>
      <p class="brand"><span class="logo" aria-hidden="true">✳</span><span>Тренажёр<small>собеседований</small></span></p>
      ${options?.public ? "" : `<nav aria-label="Разделы"><span class="nav-title">Рабочее пространство</span>${workspace}<span class="nav-title">Настройки</span>${settings}${peopleLink}</nav>
      ${account}`}
    </aside>
    <div class="workspace">
      <header>
        <nav class="crumb" aria-label="Крошка">Тренажёр / <strong>${escapeHtml(crumb)}</strong></nav>
        <button type="button" id="theme-toggle" aria-label="Сменить тему">Светлая / тёмная тема</button>
      </header>
      <main>
        ${body}
      </main>
    </div>
  </div>
  <script>
    let themeChoice = "";
    try {
      const stored = localStorage.getItem("theme");
      if (stored === "light" || stored === "dark") themeChoice = stored;
    } catch {}
    document.getElementById("theme-toggle")?.addEventListener("click", () => {
      const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = theme;
      themeChoice = theme;
      try { localStorage.setItem("theme", theme); } catch {}
    });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", event => {
      if (!themeChoice) document.documentElement.dataset.theme = event.matches ? "dark" : "light";
    });
    for (const opener of document.querySelectorAll("[data-open]")) {
      opener.addEventListener("click", () => {
        const dialog = document.getElementById(opener.getAttribute("data-open") ?? "");
        if (dialog instanceof HTMLDialogElement) dialog.showModal();
      });
    }
    for (const closer of document.querySelectorAll("[data-close]")) {
      closer.addEventListener("click", () => {
        const dialog = closer.closest("dialog");
        if (dialog instanceof HTMLDialogElement) dialog.close();
      });
    }
  </script>
</body>
</html>`;
}

function notice(error?: string): string {
  return error ? `<p class="error">${escapeHtml(error)}</p>` : "";
}

/** Отметка об удалении: страница говорит, что именно убрано. */
function done(text?: string): string {
  return text ? `<p class="status" id="deleted">${escapeHtml(text)}</p>` : "";
}

/** Страница входа. Единственная страница режима входа без действующего входа. */
export function renderLogin(error?: string): string {
  return page("Вход", `<section class="card sheet"><h1>Вход на установку</h1>
    ${notice(error)}
    <form method="post" action="/login">
      <label>Логин<input name="login" autocomplete="username" required></label>
      <label>Пароль<input name="password" type="password" autocomplete="current-password" required></label>
      <button type="submit" class="primary">Войти</button>
    </form></section>`, "profile", { public: true, crumb: "Вход" });
}

/** Страница первого администратора. */
export function renderBootstrap(error?: string): string {
  return page("Первый администратор", `<section class="card sheet"><h1>Первый администратор установки</h1>
    <p>Учётная запись создаётся один раз на этом компьютере. Пароль не короче 8 знаков.</p>
    ${notice(error)}
    <form method="post" action="/bootstrap">
      <label>Логин<input name="login" autocomplete="username" required></label>
      <label>Пароль<input name="password" type="password" autocomplete="new-password" required></label>
      <button type="submit" class="primary">Завести администратора</button>
    </form></section>`, "profile", { public: true, crumb: "Первый администратор" });
}

const ROLE_LABEL: Record<AccountRole, string> = { "администратор": "Администратор", "руководитель": "Руководитель", "исполнитель": "Исполнитель" };
function accountDetails(account: AccountSummary): string {
  return `<span>Роль: ${ROLE_LABEL[account.role]}</span> <span>Состояние: ${account.state === "действует" ? "Действует" : "Отключена"}</span> <span>Идентификатор исполнителя: <code>${escapeHtml(account.executorId)}</code></span>`;
}

/** Страница людей установки. Сверки пароля на странице нет. */
export function renderPeople(accounts: AccountSummary[], actor: EntranceActor, error?: string): string {
  const items =
    accounts.length === 0
      ? "<p>Учётных записей пока нет.</p>"
      : `<ul id="accounts">${accounts
          .map(
            (account) =>
              `<li><a href="/people/account?login=${encodeURIComponent(account.login)}">${escapeHtml(account.login)}</a> ${accountDetails(account)}</li>`,
          )
          .join("")}</ul>`;
  const roles = (["администратор", "руководитель", "исполнитель"] as const)
    .map((role) => `<option value="${escapeHtml(role)}">${escapeHtml(role)}</option>`)
    .join("");
  return page(
    "Люди",
    `${pageHeading("Люди", {
      eyebrow: "Люди",
      subtitle: "Учётные записи установки. Пароли после записи не показываются.",
    })}
    ${notice(error)}
    <section class="card">
      <h2>Учётные записи</h2>
      ${items}
    </section>
    <section class="card sheet">
      <h2>Завести учётную запись</h2>
      <form method="post" action="/people">
        <label>Логин
          <input name="login" autocomplete="off" required>
        </label>
        <label>Пароль
          <input name="password" type="password" autocomplete="new-password" required>
        </label>
        <label>Роль
          <select name="role" required>${roles}</select>
        </label>
        <button type="submit" class="primary">Завести</button>
      </form>
    </section>
`,
    "profile",
    { crumb: "Люди", navCurrent: false, actor },
  );
}

export function renderAccount(account: AccountSummary, actor: EntranceActor, error?: string): string {
  const login = escapeHtml(account.login);
  const hidden = `<input type="hidden" name="login" value="${login}">`;
  const roles = (["администратор", "руководитель", "исполнитель"] as const).map(role => `<option value="${role}"${role === account.role ? " selected" : ""}>${ROLE_LABEL[role]}</option>`).join("");
  return page("Учётная запись", `<section class="card sheet"><h1>${login}</h1>${notice(error)}<p>${accountDetails(account)}</p>
    <form method="post" action="/people/account/role">${hidden}<label>Роль<select name="role">${roles}</select></label><button type="submit">Сменить роль</button></form>
    ${account.login === actor.login ? '<p><a href="/profile">Сменить свой пароль на профиле</a></p>' : `<form method="post" action="/people/account/password">${hidden}<label>Новый пароль<input type="password" name="password" autocomplete="new-password" required></label><button type="submit">Сменить пароль</button></form>`}
    <form method="post" action="/people/account/${account.state === "действует" ? "disable" : "enable"}">${hidden}<button type="submit">${account.state === "действует" ? "Отключить" : "Включить"}</button></form>
    </section>`, "profile", { actor, crumb: "Люди", navCurrent: false });
}

/**
 * Кнопка удаления и окно подтверждения.
 * Окно называет запись; форма несёт подтверждение и, если нужно, идентификатор записи.
 */
function deleteControl(options: {
  id: string;
  title: string;
  text: string;
  action: string;
  field?: { name: string; value: string };
  button: string;
}): string {
  const hidden = options.field
    ? `<input type="hidden" name="${escapeHtml(options.field.name)}" value="${escapeHtml(options.field.value)}">`
    : "";
  return `<button type="button" class="danger" data-open="${escapeHtml(options.id)}">${escapeHtml(options.button)}</button>
    ${shellDialog(
      options.id,
      options.title,
      `<p>${escapeHtml(options.text)}</p>
      <form method="post" action="${escapeHtml(options.action)}">
        ${hidden}
        <input type="hidden" name="confirm" value="1">
        <button type="submit" class="danger">${escapeHtml(options.button)}</button>
      </form>`,
    )}`;
}

/** Шапка страницы. Общая карточка на всё тело не надевается: карточка остаётся у блока. */
function pageHeading(
  title: string,
  options?: { eyebrow?: string; subtitle?: string; actions?: string },
): string {
  const eyebrow = options?.eyebrow ? `<p class="eyebrow">${escapeHtml(options.eyebrow)}</p>` : "";
  const subtitle = options?.subtitle ? `<p class="lede">${escapeHtml(options.subtitle)}</p>` : "";
  const actions = options?.actions ? `<div class="actions">${options.actions}</div>` : "";
  return `<div class="heading"><div>${eyebrow}<h1>${escapeHtml(title)}</h1>${subtitle}</div>${actions}</div>`;
}

export function casePath(id: string, suffix = ""): string {
  return `/cases/${encodeURIComponent(id)}${suffix}`;
}

/** Собирает страницу ключей. Секрет берётся только из уже скрытого списка. */
export function renderKeys(
  keys: KeySummary[],
  proxy: string | undefined,
  error?: string,
  proxyError?: string,
  deleteError?: string,
  deleted?: string,
  actor?: EntranceActor,
): string {
  const canEdit = !actor || actor.role === "администратор";
  const items =
    keys.length === 0
      ? "<p>Ключей пока нет.</p>"
      : `<ul>${keys
          .map((key) => {
            const state = key.secretRemoved
              ? `<span class="status warn">Секрет удалён</span>`
              : canEdit
                ? deleteControl({
                  id: `delete-key-${key.id}`,
                  title: "Удалить ключ",
                  text: `Удалить ключ «${key.modelName}»? Неиспользованный ключ исчезнет целиком. У ключа завершённых сессий секрет удалится, а название останется в их истории. Ключ открытой сессии удалить нельзя.`,
                  action: "/keys/delete",
                  field: { name: "keyId", value: key.id },
                  button: "Удалить ключ",
                })
                : "";
            return `<li><span>${escapeHtml(PROTOCOL_LABEL[key.protocol])}</span> <span>${escapeHtml(key.baseAddress)}</span> <span>${escapeHtml(key.modelName)}</span> <code>${escapeHtml(key.secretPreview)}</code> ${state}</li>`;
          })
          .join("")}</ul>`;
  const manageForms = canEdit
    ? `<form method="post" action="/keys">
    <div class="form-grid">
    <label>Протокол
      <select name="protocol" required>
        ${Object.entries(PROTOCOL_LABEL)
          .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
          .join("")}
      </select>
    </label>
    <label>Базовый адрес
      <input name="baseAddress" required autocomplete="off">
    </label>
    <label>Имя модели
      <input name="modelName" required autocomplete="off">
    </label>
    <label>Секрет
      <input name="secret" type="password" required autocomplete="off">
    </label>
    </div>
    <button type="submit" class="primary">Сохранить ключ</button>
  </form>
  <h2>Прокси</h2>
  <p>${proxy ? "Прокси записан. Адрес, логин и пароль на странице не показываются." : "Прямое соединение, прокси не записан."}</p>
  ${notice(proxyError)}
  <form method="post" action="/proxy">
    <label>Адрес
      <input name="proxyUrl" type="password" autocomplete="off">
    </label>
    <button type="submit" class="primary" name="act" value="save">Записать прокси</button>
    <button type="submit" name="act" value="clear">Убрать прокси</button>
  </form>`
    : "<p>Ключи и прокси меняет администратор.</p>";

  return page(
    "Ключи",
    `${pageHeading("Ключи", {
      eyebrow: "Ключи",
      subtitle: installationSubtitle(actor),
    })}
  ${notice(error)}
  ${notice(deleteError)}
  ${done(deleted)}
  <div class="card sheet">
  ${manageForms}
  <h2>Сохранённые</h2>
  ${items}
  </div>`,
    "keys",
    { actor },
  );
}

function profileFields(profile: OwnerProfile): string {
  return `<form method="post" action="/profile">
      <label>Резюме
        <textarea name="resume">${escapeHtml(profile.resume)}</textarea>
      </label>
      <label>Портфолио
        <textarea name="portfolio">${escapeHtml(profile.portfolio)}</textarea>
      </label>
      <label>Кейсы
        <textarea name="cases">${escapeHtml(profile.cases)}</textarea>
      </label>
      <button type="submit" class="primary">Сохранить профиль</button>
    </form>`;
}

/** Страница профиля. Запись уходит на `/profile` и возвращает на эту же страницу. */
export function renderProfilePage(trainer: Trainer, actor?: EntranceActor, error?: string): string {
  const profile = trainer.readProfile(actor ? actor.executorId : undefined, actor) ?? {
    resume: "",
    portfolio: "",
    cases: "",
  };
  return page(
    "Профиль",
    `${pageHeading("Профиль", { eyebrow: "Профиль", subtitle: actor ? "Резюме, портфолио и кейсы этой учётной записи." : "Резюме, портфолио и кейсы одни на владельца и общие для всех проектов." })}
    <div class="card sheet">${profileFields(profile)}</div>
    ${actor ? `<section class="card sheet"><h2>Сменить пароль</h2>${notice(error)}<form method="post" action="/profile/password"><label>Новый пароль<input name="password" type="password" autocomplete="new-password" required></label><button type="submit">Сменить пароль</button></form></section>` : ""}`,
    "profile",
    { actor },
  );
}

/** Ссылки на сессии. Список сам не открывает последнюю. */
function sessionLinks(trainer: Trainer, sessions: SessionRecord[], actor?: EntranceActor): string {
  return `<ul>${sessions
    .map((session) => {
      if (session.kind === "role") {
        const clarification = [session.configuration, session.knowledgeArea].filter(Boolean).join(" · ");
        return `<li><a href="/sessions/${encodeURIComponent(session.id)}">${escapeHtml(session.role)}: ${escapeHtml(clarification || "уточнение не задано")}</a></li>`;
      }
      const item = trainer.readCase(session.caseId, actor);
      const title = item ? `${item.customerName} — ${item.title}` : "Сессия";
      return `<li><a href="/sessions/${encodeURIComponent(session.id)}">${escapeHtml(title)}: ${escapeHtml(session.character)}, ${escapeHtml(session.role)}</a></li>`;
    })
    .join("")}</ul>`;
}

/** Список сессий установки. Сам не открывает последнюю сессию. */
export function renderSessionIndex(trainer: Trainer, actor?: EntranceActor): string {
  const sessions = trainer.listSessions(actor);
  const cases = trainer.listCases(actor);
  const roleSessions = sessions.filter((session) => session.kind === "role");
  const projectSessions = sessions.filter((session) => session.kind === "project");
  const roleItems =
    roleSessions.length === 0 ? "<p>Сессий по роли пока нет.</p>" : sessionLinks(trainer, roleSessions, actor);
  const projectLinks =
    projectSessions.length === 0 && cases.length > 0
      ? `<ul>${cases
          .map(
            (item) =>
              `<li><a href="${escapeHtml(casePath(item.id))}">${escapeHtml(`${item.customerName} — ${item.title}`)}</a></li>`,
          )
          .join("")}</ul>`
      : "";
  const projectItems =
    projectSessions.length === 0
      ? `<p>Сессий по проектам пока нет.</p>${projectLinks}`
      : sessionLinks(trainer, projectSessions, actor);
  return page(
    "Сессия",
    `${pageHeading("Сессия", { eyebrow: "Сессия" })}
    <section class="card">
      <h2>Сессии по роли</h2>
      <p><a class="primary" href="/roles">Открыть сессию по роли →</a></p>
      ${roleItems}
    </section>
    <section class="card">
      <h2>Сессии по проектам</h2>
      ${projectItems}
    </section>`,
    "session",
    { actor },
  );
}

/** Список сессий, у которых уже есть разбор. Сам не открывает последнюю. */
export function renderReviewIndex(trainer: Trainer, actor?: EntranceActor): string {
  const sessions = trainer.listSessions(actor).filter((session) => trainer.readReview(session.id, actor));
  const items = sessions.length === 0 ? "<p>Разбора пока нет.</p>" : sessionLinks(trainer, sessions, actor);
  return page(
    "Разбор",
    `${pageHeading("Разбор", { eyebrow: "Разбор" })}<div class="card">${items}</div>`,
    "review",
    { actor },
  );
}

/**
 * Страница сессии по роли: текст каждой роли и открытие новой репетиции.
 * Проект и досье сюда не входят.
 */
export function renderRoles(
  trainer: Trainer,
  error?: string,
  textError?: string,
  saved?: string,
  actor?: EntranceActor,
): string {
  const keys = trainer.listKeys(actor).filter((key) => !key.secretRemoved);
  const canEditText = !actor || actor.role === "администратор";
  const textForms = PERFORMER_ROLES.map(
    (role, index) => `<details${index === 0 ? " open" : ""}>
      <summary>${escapeHtml(role)}</summary>
      ${canEditText ? `<form method="post" action="/roles">
        <input type="hidden" name="role" value="${escapeHtml(role)}">
        <label>Текст роли «${escapeHtml(role)}»
          <textarea name="text">${escapeHtml(trainer.readRoleText(role, actor))}</textarea>
        </label>
        <button type="submit">Сохранить текст роли «${escapeHtml(role)}»</button>
      </form>` : `<pre>${escapeHtml(trainer.readRoleText(role, actor))}</pre>`}
    </details>`,
  ).join("");
  const openForm =
    keys.length === 0
      ? "<p>Сначала сохраните рабочий ключ на странице ключей. Сессия по роли без ключа не открывается.</p>"
      : `<form method="post" action="/sessions/role">
        <label>Роль исполнителя
          <select name="role" required>
            ${PERFORMER_ROLES.map((role) => `<option value="${escapeHtml(role)}">${escapeHtml(role)}</option>`).join("")}
          </select>
        </label>
        <label>Конфигурация
          <input name="configuration" autocomplete="off">
        </label>
        <label>Область знаний
          <input name="knowledgeArea" autocomplete="off">
        </label>
        <label>Вопросы, которые должны прозвучать, по одному в строке
          <textarea name="mustAsk"></textarea>
        </label>
        <label>Ключ
          <select name="keyId" required>
            ${keys
              .map(
                (key) =>
                  `<option value="${escapeHtml(key.id)}">${escapeHtml(PROTOCOL_LABEL[key.protocol])} — ${escapeHtml(key.modelName)}</option>`,
              )
              .join("")}
          </select>
        </label>
        <button type="submit" class="primary">Открыть сессию по роли</button>
      </form>`;
  return page(
    "Сессия по роли",
    `${pageHeading("Сессия по роли", {
      eyebrow: "Сессия по роли",
      subtitle: "Репетиция по роли без проекта заказчика. Голос один — интервьюер по роли.",
    })}
    ${notice(error)}
    ${notice(textError)}
    ${done(saved)}
    <section class="card">
      <h2>Текст роли</h2>
      <p>${canEditText ? "Текст задаёт владелец один раз для каждой роли. Уточнение задаётся при открытии сессии." : "Текст роли ведёт администратор. Уточнение задаётся при открытии сессии."}</p>
      ${textForms}
    </section>
    <section class="card">
      <h2>Открыть сессию по роли</h2>
      <p>Конфигурацию и область знаний можно оставить пустыми. Вопросы сохраняются на этой сессии.</p>
      ${openForm}
    </section>
    <p><a href="/sessions">Все сессии</a></p>`,
    "session",
    { crumb: "Сессия по роли", navCurrent: false, actor },
  );
}

/** Постоянные шаги обзора. В ход подготовки и в досье не пишутся. */
const OVERVIEW_STEPS = ["Создайте проект.", "Сохраните ключ.", "Утвердите досье.", "Откройте сессию."] as const;

const EXECUTOR_OVERVIEW_STEPS = [
  "Дождитесь назначения на проект.",
  "Ключ модели хранит установка.",
  "Дождитесь утверждения досье.",
  "Откройте сессию.",
] as const;

function installationSubtitle(actor?: EntranceActor): string {
  return actor
    ? "Вход этой учётной записи. Ключи и файлы остаются на установке."
    : "Тренажёр открыт только на этом компьютере и не спрашивает пароль.";
}

function overviewSteps(actor?: EntranceActor): readonly string[] {
  return actor?.role === "исполнитель" ? EXECUTOR_OVERVIEW_STEPS : OVERVIEW_STEPS;
}

/**
 * Шаги до первой сессии по всей установке.
 * Текущий — первый несделанный. Сессия закрывает список, текущего тогда нет.
 */
function overviewStepList(trainer: Trainer, actor?: EntranceActor): string {
  const reached = [
    trainer.listCases(actor).length > 0,
    trainer.listKeys(actor).some((key) => !key.secretRemoved),
    trainer
      .listCases(actor)
      .some((item) => trainer.readApprovedDossier(item.id, actor) !== undefined),
    trainer.listSessions(actor).length > 0,
  ];
  const current = reached.indexOf(false);
  return overviewSteps(actor).map((step, index) => {
    const state = current === -1 || index < current ? "done" : index === current ? "current" : "";
    const classAttr = state ? ` class="${state}"` : "";
    const currentAttr = state === "current" ? ` aria-current="step"` : "";
    return `<li${classAttr}${currentAttr}><span class="step-num">${String(index + 1).padStart(2, "0")}</span> ${step}</li>`;
  }).join("");
}

/** Карточка читает проект, досье, голоса заказчика и сессии. Отдельной записи у неё нет. */
function projectCard(trainer: Trainer, item: CaseRecord, actor?: EntranceActor): string {
  const approved = trainer.readApprovedDossier(item.id, actor) !== undefined;
  const voices = customerVoices(item.characters).join(", ");
  const sessions = trainer.listSessions(actor).filter((session) => session.caseId === item.id).length;
  const status = approved
    ? `<span class="status">Досье утверждено</span>`
    : `<span class="status warn">Досье не утверждено</span>`;
  return `<article class="project">
    <div class="project-top">
      <span class="mark" aria-hidden="true">▤</span>
      <div>
        <h3>${escapeHtml(item.title)}</h3>
        <p>Заказчик: ${escapeHtml(item.customerName)}</p>
      </div>
      ${status}
    </div>
    <div class="meta-row">
      <p><span class="meta-label">Персонаж</span><span class="meta-val">${escapeHtml(voices)}</span></p>
      <p><span class="meta-label">Сессии</span><span class="meta-val">${sessions}</span></p>
    </div>
    <a href="${escapeHtml(casePath(item.id))}">Открыть проект →</a>
  </article>`;
}

/** Последняя сессия установки в порядке открытия, любого статуса. Списка сессий эта ссылка не заменяет. */
function latestSessionBlock(trainer: Trainer, actor?: EntranceActor): string {
  const latest = trainer.listSessions(actor).at(-1);
  if (!latest) {
    return "<p>Сессий пока нет.</p>";
  }
  const item = latest.kind === "role" ? undefined : trainer.readCase(latest.caseId, actor);
  const title = latest.kind === "role" ? `Сессия по роли: ${latest.role}` : item ? `${item.customerName} — ${item.title}` : "Сессия";
  return `<div class="session-row"><span class="mark" aria-hidden="true">◉</span><a href="/sessions/${encodeURIComponent(latest.id)}">${escapeHtml(title)}: ${escapeHtml(latest.character)}, ${escapeHtml(latest.role)}</a></div>`;
}

/** Следующий шаг обзора: к сессии, к проекту или к первому проекту. Текст постоянный. */
function overviewHero(trainer: Trainer, actor?: EntranceActor): string {
  const latest = trainer.listSessions(actor).at(-1);
  if (latest) {
    const item = latest.kind === "role" ? undefined : trainer.readCase(latest.caseId, actor);
    const title = latest.kind === "role" ? `Сессия по роли: ${latest.role}` : item ? `${item.customerName} — ${item.title}` : "Сессия";
    return `<section class="hero">
      <p class="eyebrow">Следующий шаг</p>
      <h2>Вернитесь к разговору</h2>
      <p>${escapeHtml(`${title}: ${latest.character}, ${latest.role}`)}</p>
      <a class="primary" href="/sessions/${encodeURIComponent(latest.id)}">Открыть сессию →</a>
    </section>`;
  }
  const cases = trainer.listCases(actor);
  const ready = [...cases]
    .reverse()
    .find((item) => trainer.readApprovedDossier(item.id, actor) !== undefined);
  const target = ready ?? cases.at(-1);
  if (target) {
    const text = ready
      ? "Досье утверждено. Откройте сессию на странице проекта."
      : actor?.role === "исполнитель"
        ? "Дождитесь, пока руководитель утвердит досье."
        : "Утвердите досье, чтобы открыть сессию.";
    return `<section class="hero">
      <p class="eyebrow">Следующий шаг</p>
      <h2>${escapeHtml(target.title)}</h2>
      <p>${text}</p>
      <a class="primary" href="${escapeHtml(casePath(target.id))}">Открыть проект →</a>
    </section>`;
  }
  if (actor?.role === "исполнитель") {
    return `<section class="hero">
    <p class="eyebrow">Следующий шаг</p>
    <h2>Ожидайте назначение</h2>
    <p>Проект и досье заводит руководитель. Сессию по проекту можно открыть после назначения.</p>
  </section>`;
  }
  return `<section class="hero">
    <p class="eyebrow">Следующий шаг</p>
    <h2>Заведите первый проект</h2>
    <p>Заказчик и проект записываются вместе.</p>
    ${!actor || actor.role === "руководитель" || actor.role === "администратор" ? '<button type="button" class="primary" data-open="new-customer">Новый проект</button>' : ""}
  </section>`;
}

/** Обзор установки: проекты, три шага и путь к последней сессии. */
export function renderOverview(trainer: Trainer, actor?: EntranceActor): string {
  const cases = trainer.listCases(actor);
  const projects =
    cases.length === 0 ? "<p>Проектов пока нет.</p>" : cases.map((item) => projectCard(trainer, item, actor)).join("");
  const steps = overviewStepList(trainer, actor);
  const canCreate = !actor || actor.role === "руководитель" || actor.role === "администратор";
  return page(
    "Обзор",
    `${pageHeading("Обзор", {
      eyebrow: "Обзор",
      subtitle: installationSubtitle(actor),
      actions: `<a href="/cases">Все проекты</a>${canCreate ? firstProjectForm() : ""}`,
    })}
    ${overviewHero(trainer, actor)}
    <div class="columns">
      <div class="stack">
        <section class="card">
          <h2>Проекты</h2>
          ${projects}
        </section>
        <section class="card">
          <h2>Последняя сессия</h2>
          ${latestSessionBlock(trainer, actor)}
        </section>
      </div>
      <section class="card">
        <h2>Как начать</h2>
        <p>Шаги до первой сессии.</p>
        <ol class="steps how-start">${steps}</ol>
      </section>
    </div>`,
    "overview",
    { actor },
  );
}

/** Окно оболочки. Запись остаётся у формы внутри, отдельного маршрута у окна нет. */
function shellDialog(id: string, title: string, body: string): string {
  return `<dialog id="${id}" aria-labelledby="${id}-title">
    <div class="modal-head">
      <h2 id="${id}-title">${escapeHtml(title)}</h2>
      <button type="button" class="close" data-close aria-label="Закрыть">×</button>
    </div>
    ${body}
  </dialog>`;
}

/** Первый проект заводится тем же `POST /customers`, что и со страницы проектов. */
function firstProjectForm(): string {
  return `<button type="button" class="primary" data-open="new-customer">Новый проект</button>
    ${shellDialog(
      "new-customer",
      "Новый проект",
      `<form method="post" action="/customers">
        <label>Заказчик
          <input name="customerName" required>
        </label>
        <label>Название первого проекта
          <input name="title" required>
        </label>
        <label>Персонажи заказчика, по одному в строке
          <textarea name="characters"></textarea>
        </label>
        <button type="submit" class="primary">Завести заказчика и проект</button>
      </form>`,
    )}`;
}

export function renderCases(
  trainer: Trainer,
  error?: string,
  deleteError?: string,
  deleted?: string,
  actor?: EntranceActor,
): string {
  const canEdit = !actor || actor.role === "руководитель" || actor.role === "администратор";
  const customers = trainer.listCustomers(actor);
  const cases = trainer.listCases(actor);
  const items =
    cases.length === 0
      ? "<p>Проектов пока нет.</p>"
      : `<ul>${cases
          .map(
            (item) =>
              `<li>${escapeHtml(item.customerName)} — <a href="${escapeHtml(casePath(item.id))}">${escapeHtml(item.title)}</a></li>`,
          )
          .join("")}</ul>`;
  const customerItems =
    customers.length === 0
      ? "<p>Заказчиков пока нет.</p>"
      : `<ul id="customers">${customers
          .map((customer) => {
            const projects = cases.filter((item) => item.customerId === customer.id).length;
            const count = projects === 0 ? "проектов нет" : `проектов: ${projects}`;
            return `<li><span>${escapeHtml(customer.name)} — ${escapeHtml(count)}</span> ${canEdit ? deleteControl({
              id: `delete-customer-${customer.id}`,
              title: "Удалить заказчика",
              text: `Удалить заказчика «${customer.name}»? Заказчика с проектами удалить нельзя.`,
              action: "/customers/delete",
              field: { name: "customerId", value: customer.id },
              button: "Удалить заказчика",
            }) : ""}</li>`;
          })
          .join("")}</ul>`;
  const addCase =
    customers.length === 0 || !canEdit
      ? ""
      : `<button type="button" data-open="new-case">Ещё один проект</button>
        ${shellDialog(
          "new-case",
          "Ещё один проект",
          `<form method="post" action="/cases">
          <label>Заказчик
            <select name="customerId" required>
              ${customers
                .map((customer) => `<option value="${escapeHtml(customer.id)}">${escapeHtml(customer.name)}</option>`)
                .join("")}
            </select>
          </label>
          <label>Название проекта
            <input name="title" required>
          </label>
          <label>Персонажи заказчика, по одному в строке
            <textarea name="characters"></textarea>
          </label>
          <button type="submit" class="primary">Добавить проект</button>
        </form>`,
        )}`;
  const noCustomerHint =
    customers.length === 0
      ? actor?.role === "исполнитель"
        ? "<p>Заказчика и проект заводит руководитель.</p>"
        : "<p>Сначала заведите заказчика.</p>"
      : "";

  return page(
    "Проекты",
    `${pageHeading("Проекты", {
      eyebrow: "Проекты",
      subtitle: actor?.role === "исполнитель"
        ? "Проекты появляются после назначения. Заказчика и проект заводит руководитель."
        : "Заказчик и первый проект заводятся вместе. Следующий проект остаётся у того же заказчика.",
      actions: `${canEdit ? firstProjectForm() : ""}${addCase}`,
    })}
    ${noCustomerHint}
    ${notice(error)}
    ${notice(deleteError)}
    ${done(deleted)}
    <section class="card">
      <h2>Все проекты</h2>
      ${items}
    </section>
    <section class="card">
      <h2>Заказчики</h2>
      <p>Заказчик удаляется, только когда у него не осталось проектов.</p>
      ${customerItems}
    </section>`,
    "projects",
    { actor },
  );
}

function layerAreas(layers: DossierLayers): string {
  return `<label>Материал проекта
      <textarea name="material">${escapeHtml(layers.material)}</textarea>
    </label>
    <label>Служебный слой
      <textarea name="serviceLayer">${escapeHtml(layers.serviceLayer)}</textarea>
    </label>
    <label>Шпаргалка проекта
      <textarea name="crib">${escapeHtml(layers.crib)}</textarea>
    </label>`;
}

function projectSessionList(trainer: Trainer, item: CaseRecord, actor?: EntranceActor): string {
  const sessions = trainer.listSessions(actor).filter((session) => session.caseId === item.id);
  if (sessions.length === 0) {
    return `<p id="project-sessions">Сессий этого проекта пока нет.</p>`;
  }
  return `<ul id="project-sessions">${sessions
    .map((session) => {
      const label = session.status === "finished" ? "Разбор" : "Стенограмма";
      return `<li><a href="/sessions/${encodeURIComponent(session.id)}">${label}: ${escapeHtml(session.character)}, ${escapeHtml(session.role)}</a></li>`;
    })
    .join("")}</ul>`;
}

function approvedBlock(
  trainer: Trainer,
  item: CaseRecord,
  sessionError?: string,
  layer: DossierLayerName = "material",
  actor?: EntranceActor,
): string {
  const dossier = trainer.readApprovedDossier(item.id, actor);
  if (!dossier) {
    return `<section class="card">
    <h2>Утверждённое досье</h2>
    <p><span class="status warn">Досье не утверждено</span></p>
    <p>Утверждённого досье ещё нет. Сессия не открывается.</p>
  </section>`;
  }
  const keys = trainer.listKeys(actor).filter((key) => !key.secretRemoved);
  const voices = customerVoices(item.characters);
  const hiddenService = actor?.role === "исполнитель";
  const shownLayer = hiddenService && layer === "serviceLayer" ? "material" : layer;
  const buttons = (Object.entries(LAYER_LABEL) as [DossierLayerName, string][])
    .filter(([value]) => !hiddenService || value !== "serviceLayer")
    .map(
      ([value, label]) =>
        `<button type="submit" name="layer" value="${value}" aria-pressed="${value === shownLayer ? "true" : "false"}">${escapeHtml(label)}</button>`,
    )
    .join("");
  const form =
    keys.length === 0
      ? '<p><a href="/keys">Сначала сохраните ключ.</a></p>'
      : `<form method="post" action="${escapeHtml(casePath(item.id, "/session"))}">
          <label>Сторона
            <select name="side" required>
              <option value="заказчик">заказчик</option>
              <option value="внутренняя команда">внутренняя команда</option>
            </select>
          </label>
          <label>Персонаж
            <select name="character" required>
              ${voices
                .map(
                  (voice) => `<option value="${escapeHtml(voice)}" data-side="заказчик">${escapeHtml(voice)}</option>`,
                )
                .join("")}
              ${INTERNAL_VOICES.map(
                (voice) =>
                  `<option value="${escapeHtml(voice)}" data-side="внутренняя команда" disabled>${escapeHtml(voice)}</option>`,
              ).join("")}
            </select>
          </label>
          <label>Роль исполнителя
            <select name="role" required>
              ${PERFORMER_ROLES.map((role) => `<option value="${escapeHtml(role)}">${escapeHtml(role)}</option>`).join("")}
            </select>
          </label>
          <label>Ключ
            <select name="keyId" required>
              ${keys
                .map(
                  (key) =>
                    `<option value="${escapeHtml(key.id)}">${escapeHtml(PROTOCOL_LABEL[key.protocol])} — ${escapeHtml(key.modelName)}</option>`,
                )
                .join("")}
            </select>
          </label>
          <button type="submit" class="primary">Открыть сессию</button>
        </form>
        <script>
          (() => {
            const side = document.querySelector('select[name="side"]');
            const characters = document.querySelector('select[name="character"]');
            const apply = () => {
              let first = null;
              for (const option of characters.options) {
                const matches = option.dataset.side === side.value;
                option.disabled = !matches;
                if (matches && first === null) first = option;
              }
              if (first !== null && characters.selectedOptions[0]?.disabled) characters.value = first.value;
            };
            side.addEventListener("change", apply);
            apply();
          })();
        </script>`;
  return `<section class="card">
    <h2>Утверждённое досье</h2>
    <p><span class="status">Досье утверждено</span></p>
    ${dossier.filesUnknown ? '<p role="alert">Состав файлов этой версии неизвестен. Новая сессия будет использовать только текст досье без поиска по файлам. Для поиска соберите и утвердите новый черновик.</p>' : ""}
    <form method="get" action="${escapeHtml(casePath(item.id))}" aria-label="Слои досье">
      ${buttons}
    </form>
    <div class="layer-panel">
      <h3>${escapeHtml(LAYER_LABEL[shownLayer])}</h3>
      <pre>${escapeHtml(dossier[shownLayer])}</pre>
    </div>
    <p>Сессия читает это досье и держит его до конца. Персонаж заказчика отвечает по материалу проекта.</p>
    <div id="open-session">
      <h2>Сессия</h2>
      ${notice(sessionError)}
      ${form}
    </div>
  </section>`;
}

const ENTRY_LABEL: Record<PreparationEntry["kind"], string> = {
  gap: "Пробел",
  watch: "Сигнал следить",
  divergence: "Расхождение",
  line: "Линия",
  proposal: "Правка",
};

/** Ход владельца по ролям. Снять можно сигнал и расхождение. Правку можно принять. */
function preparationBlock(trainer: Trainer, item: CaseRecord, actor?: EntranceActor): string {
  const rows: string[] = [];
  const executorId = actor ? actor.executorId : "владелец";
  for (const role of PERFORMER_ROLES) {
    const entries = trainer
      .readPreparationEntries(item.id, role, executorId, actor)
      .filter((entry) => entry.status === "open")
      .filter((entry) => !(actor?.role === "исполнитель" && entry.layer === "serviceLayer"));
    for (const entry of entries) {
      const label = entry.layer === "serviceLayer" ? "Правка служебного слоя" : ENTRY_LABEL[entry.kind];
      const action =
        entry.kind === "watch" || entry.kind === "divergence"
          ? `<form method="post" action="${escapeHtml(casePath(item.id, "/preparation"))}">
              <input type="hidden" name="entryId" value="${escapeHtml(entry.id)}">
              <button type="submit" name="act" value="dismiss">Снять</button>
            </form>`
          : entry.kind === "proposal"
            ? !actor || actor.role === "руководитель" || actor.role === "администратор"
              ? `<form method="post" action="${escapeHtml(casePath(item.id, "/preparation"))}">
              <input type="hidden" name="entryId" value="${escapeHtml(entry.id)}">
              <button type="submit" name="act" value="accept">Принять правку</button>
            </form>`
              : ""
            : "";
      rows.push(
        `<li><span>${escapeHtml(role)}</span> <span>${escapeHtml(label)}</span> <span>${escapeHtml(entry.text)}</span> ${action}</li>`,
      );
    }
  }
  const list = rows.length === 0 ? "<p>Ход подготовки пока пуст.</p>" : `<ul id="preparation">${rows.join("")}</ul>`;
  return `<section class="card">
    <h2>Ход подготовки</h2>
    <p>Сигнал следить и расхождение снимает владелец. Пробел закрывает поздний разбор. Правка входит в досье после приёмки.</p>
    ${list}
  </section>`;
}

function transcriptList(lines: TranscriptLine[], voiceLabel = "Персонаж", voiceLetter = "П"): string {
  if (lines.length === 0) {
    return `<p id="empty-transcript">Стенограмма пока пуста.</p>`;
  }
  return `<ol id="transcript">${lines
    .map((line) =>
      bubbleItem(
        line.speaker === "персонаж" ? voiceLabel : "Исполнитель",
        escapeHtml(line.text),
        line.kind,
        line.speaker === "персонаж" ? voiceLetter : "И",
      ),
    )
    .join("")}</ol>`;
}

/** Пузырь стенограммы. Текст уже экранирован. */
function bubbleItem(who: string, htmlText: string, kind: TranscriptLine["kind"], letter = "П"): string {
  const mine = who === "Исполнитель" ? " mine" : "";
  return `<li class="message${mine}" data-kind="${kind}"><span class="avatar" aria-hidden="true">${letter}</span><div class="bubble"><span class="who">${who}</span> ${htmlText}</div></li>`;
}

/** Отказ закончить сессию. Текст ответа модели сюда не входит. */
export function sessionFailureText(reason: string | null, detail: string | null, baseAddress?: string): string | undefined {
  if (reason === "timeout") {
    return "Модель не ответила вовремя. Сессия осталась открытой, разбор не записан. Закончите сессию ещё раз.";
  }
  if (reason === "missing") {
    return "Сессия не найдена.";
  }
  if (reason === "secret") {
    return "Секрет ключа не читается. Откройте страницу ключей и запишите секрет заново. Сессия осталась открытой, разбор не записан.";
  }
  if (reason === "forbidden") {
    return "Эта сессия принадлежит другой учётной записи.";
  }
  if (reason !== "model") {
    return undefined;
  }
  if (detail === "unreachable") {
    const address = baseAddress?.trim();
    const where = address ? `с базовым адресом ${address}` : "с базовым адресом ключа";
    return `Машина не соединилась ${where}: срок ожидания соединения вышел, ответа не было. Проверьте этот адрес на странице ключей и что с этой машины он открывается. Сессия осталась открытой, разбор не записан.`;
  }
  if (detail === "proxy") {
    return "Прокси установки не открылся или не пропустил соединение. Проверьте адрес на странице ключей. Логин и пароль на страницу не выводятся. Сессия осталась открытой, разбор не записан.";
  }
  if (detail === "auth") {
    return "Секрет ключа не принят. Откройте страницу ключей и запишите секрет заново. Сессия осталась открытой, разбор не записан.";
  }
  if (detail === "name") {
    return "Имя модели или базовый адрес не найдены. Проверьте оба поля на странице ключей. Сессия осталась открытой, разбор не записан.";
  }
  if (detail === "busy") {
    return "Адрес ключа ответил, что сейчас занят. Подождите и закончите сессию ещё раз. Сессия осталась открытой, разбор не записан.";
  }
  if (detail === "large") {
    return "Текст сессии слишком большой для одного вызова. Сессия осталась открытой, разбор не записан.";
  }
  if (detail === "cut") {
    return "Ответ оборвался на потолке длины вывода. Сессия осталась открытой, разбор не записан. Закончите сессию ещё раз.";
  }
  if (detail === "empty") {
    return "Модель ответила, но текста разбора в ответе нет. Сессия осталась открытой, разбор не записан. Закончите сессию ещё раз.";
  }
  return "Вызов не дошёл до текста разбора. Проверьте базовый адрес, имя модели и секрет на странице ключей, затем закончите сессию ещё раз. Текст ответа на страницу не выводится. Сессия осталась открытой, разбор не записан.";
}

/** Реплика, на которую персонаж не ответил. Вопрос персонажа между попытками поле не очищает. */
function unansweredLine(lines: TranscriptLine[]): string {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line) {
      continue;
    }
    if (line.speaker === "персонаж" && line.kind === "ответ") {
      return "";
    }
    if (line.speaker === "исполнитель" && line.kind === "реплика") {
      return line.text;
    }
  }
  return "";
}

/** Досье, с которым открыта сессия. Позднее утверждение сюда не подставляется. */
function sessionBasis(
  trainer: Trainer,
  session: SessionRecord,
  keyLabel: string,
  actor?: EntranceActor,
): string {
  if (session.kind === "role") {
    const questions =
      session.mustAsk.length === 0
        ? "<p>Вопросы не заданы.</p>"
        : `<ul id="session-questions">${session.mustAsk.map((question) => `<li>${escapeHtml(question)}</li>`).join("")}</ul>`;
    return `<section id="session-basis">
    <h2>Параметры сессии</h2>
    <p class="meta-label">Роль</p>
    <p>Роль исполнителя: ${escapeHtml(session.role)}</p>
    <p class="meta-label">Уточнение</p>
    <p>${escapeHtml(`Конфигурация: ${session.configuration || "не задана"}`)}</p>
    <p>${escapeHtml(`Область знаний: ${session.knowledgeArea || "не задана"}`)}</p>
    <p class="meta-label">Вопросы, которые должны прозвучать</p>
    ${questions}
    <p class="meta-label">Ключ</p>
    <p>${escapeHtml(`Сессия помнит ключ: ${keyLabel}`)}</p>
  </section>`;
  }
  const dossier = trainer.readDossier(session.dossierId, actor);
  return `<section id="session-basis">
    <h2>Параметры сессии</h2>
    <p class="meta-label">Персонаж</p>
    <p>Персонаж: ${escapeHtml(session.character)}</p>
    <p class="meta-label">Роль исполнителя</p>
    <p>Роль исполнителя: ${escapeHtml(session.role)}</p>
    <p class="meta-label">Основа разговора</p>
    <p>Утверждённое досье</p>
    <p>Сессия держит это досье до конца.</p>
    <p class="meta-label">Ключ</p>
    <p>${escapeHtml(`Сессия помнит ключ: ${keyLabel}`)}</p>
    <h3>Материал проекта</h3>
    <pre id="session-dossier">${escapeHtml(dossier?.material ?? "")}</pre>
    <p>${escapeHtml(`Сторона: ${session.side}.`)}</p>
  </section>`;
}

/** Факты того окончания сессии: пробелы, засчитанное, сигнал, расхождения, линия, правки. */
function reviewFactsBlock(review: ReviewRecord): string {
  const facts = review.facts;
  if (!facts) {
    return "";
  }
  const list = (title: string, items: readonly string[]): string =>
    items.length === 0
      ? ""
      : `<h3>${title}</h3><ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
  const proposals = facts.proposals.map(
    (proposal) => `${proposal.layer === "material" ? "Материал проекта" : "Служебный слой"}: ${proposal.text}`,
  );
  return `<section id="review-facts">
    ${list("Пробелы", facts.gaps)}
    ${list("Засчитано", facts.covered)}
    ${list("Сигнал следить", facts.watch)}
    ${list("Расхождения", facts.divergence)}
    ${facts.line ? `<h3>Линия</h3><p>${escapeHtml(facts.line)}</p>` : ""}
    ${list("Предложения правок", proposals)}
  </section>`;
}

export function renderSession(
  trainer: Trainer,
  session: SessionRecord,
  error?: string,
  speechError?: string,
  actor?: EntranceActor,
): string {
  const roleSession = session.kind === "role";
  const item = roleSession ? undefined : trainer.readCase(session.caseId, actor);
  const lines = trainer.readTranscript(session.id, actor) ?? [];
  const review = trainer.readReview(session.id, actor);
  const key = trainer.listKeys(actor).find((itemKey) => itemKey.id === session.keyId);
  const keyLabel = key ? `${PROTOCOL_LABEL[key.protocol]} — ${key.modelName}` : "ключ сессии не найден";
  const open = session.status === "open";
  const hasQuestion = lines.some((line) => line.kind === "вопрос");
  const needsOpening = open && !hasQuestion;
  const title = roleSession ? `Сессия по роли: ${session.role}` : item ? `${item.customerName} — ${item.title}` : "Сессия";
  const voiceLabel = roleSession ? "Интервьюер по роли" : "Персонаж";
  const voiceLetter = roleSession ? "И" : "П";
  const ask = open
    ? `<div id="opening"></div>
    <div id="live" aria-live="polite"></div>
    <div class="chat-form">
    <form id="ask" method="post" action="/sessions/${encodeURIComponent(session.id)}/ask">
      <label>Ответ
        <textarea name="line" required>${escapeHtml(unansweredLine(lines))}</textarea>
      </label>
      <button type="submit" class="primary">Ответить</button>
    </form>
    </div>`
    : "";
  const finish = open
    ? `<form method="post" action="/sessions/${encodeURIComponent(session.id)}/finish"><button type="submit"${hasQuestion ? ' class="primary"' : ""}>Закончить сессию</button></form>`
    : "";
  const back = roleSession
    ? `<a href="/roles">К сессии по роли</a>`
    : item
      ? `<a href="${escapeHtml(casePath(item.id))}">К проекту</a>`
      : "";
  const reviewText = review
    ? `<h2>Разбор</h2>
    <pre id="review">${escapeHtml(review.text)}</pre>
    ${reviewFactsBlock(review)}`
    : "";
  const speech = speechError ? `<p class="error" id="speech-error">${escapeHtml(speechError)}</p>` : "";
  return page(
    title,
    `${pageHeading(title, {
      eyebrow: roleSession ? "Сессия по роли" : "Сессия",
      subtitle: roleSession
        ? [session.configuration, session.knowledgeArea].filter(Boolean).join(" · ") || "уточнение не задано"
        : item
          ? `${item.title} · ${item.customerName}`
          : undefined,
      actions: `${back}${finish}`,
    })}
    ${speech}
    ${notice(error)}
    <div class="chat-layout">
      <section class="card">
        <h2>Стенограмма</h2>
        ${transcriptList(lines, voiceLabel, voiceLetter)}
        ${ask}
        ${reviewText}
      </section>
      <div class="context card">
        ${sessionBasis(trainer, session, keyLabel, actor)}
      </div>
    </div>
    ${open ? sessionScript(session.id, needsOpening, voiceLabel, voiceLetter) : ""}`,
    "session",
    { actor },
  );
}

/** Список файлов и форма слоя. Первый пункт списка пустой: слой не выбран заранее. */
function renderSourceFiles(
  trainer: Trainer,
  item: CaseRecord,
  files: readonly SourceFileSummary[],
  error?: string,
  actor?: EntranceActor,
): string {
  const readNames = new Set(files.map((file) => file.name));
  // Имя в названном слое уже прочитано. Поздняя отметка без текста страницу не перебивает и текст слоя не стирает.
  const unread = trainer.listUnreadFiles(item.id, actor).filter((file) => !readNames.has(file.name));
  const items =
    files.length === 0 && unread.length === 0
      ? "<p>Файлов проекта пока нет.</p>"
      : (Object.entries(LAYER_LABEL) as [DossierLayerName, string][])
          .map(([layer, label]) => {
            const own = files.filter((file) => file.layer === layer);
            const list =
              own.length === 0
                ? "<p>В этом слое файлов нет.</p>"
                : `<div class="files">${own
                    .map(
                      (file) =>
                        `<div class="session-row"><span class="mark" aria-hidden="true">▤</span><span>${escapeHtml(file.name)} — ${escapeHtml(label)}, ${file.textUnits} знаков</span><span class="status">Прочитан</span>${deleteControl(
                          {
                            id: `delete-file-${file.id}`,
                            title: "Удалить файл",
                            text: `Удалить файл «${file.name}»? Он исчезнет из будущих черновиков. Утверждённое досье и снимки открытых и завершённых сессий сохранят текст.`,
                            action: casePath(item.id, "/file-delete"),
                            field: { name: "fileId", value: file.id },
                            button: "Удалить файл",
                          },
                        )}</div>`,
                    )
                    .join("")}</div>`;
            return `<h3>${escapeHtml(label)}</h3>${list}`;
          })
          .join("");
  const unreadItems =
    unread.length === 0
      ? ""
      : `<h3>Не прочитаны</h3><div id="unread-files">${unread
          .map(
            (file) =>
              `<div class="session-row"><span class="mark" aria-hidden="true">▤</span><span>${escapeHtml(file.name)} — не прочитан</span><span class="status warn">Не прочитан</span></div>`,
          )
          .join("")}</div>`;
  const options = (Object.entries(LAYER_LABEL) as [DossierLayerName, string][])
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join("");
  return `<section class="card">
    <h2>Файлы проекта</h2>
    <p>Слой назначает владелец. Новый файл не меняет утверждённое досье и в сессию не попадает.</p>
    ${notice(error)}
    ${unreadItems}
    ${items}
    <button type="button" data-open="project-file">Добавить файл</button>
    ${shellDialog(
      "project-file",
      "Добавить файл",
      `<form method="post" action="${escapeHtml(casePath(item.id, "/file"))}" enctype="multipart/form-data">
      <label>Файл
        <input name="file" type="file" required>
      </label>
      <label>Слой
        <select name="layer">
          <option value="">Выберите слой</option>
          ${options}
        </select>
      </label>
      <button type="submit" class="primary">Добавить файл</button>
    </form>`,
    )}
  </section>`;
}

/** Запись и отзыв назначения. Строку хранит ядро, страница второго списка не заводит. */
function assignmentBlock(trainer: Trainer, item: CaseRecord, error?: string, actor?: EntranceActor): string {
  const assignments = trainer.listAssignments(item.id, actor);
  const items =
    assignments.length === 0
      ? "<p>Назначений пока нет.</p>"
      : `<ul id="assignments">${assignments
          .map((assignment) => `<li>${escapeHtml(assignment.executorId)}</li>`)
          .join("")}</ul>`;
  return `<h2>Назначение</h2>
    <p>${actor ? "Руководитель записывает назначение исполнителя на этот проект. Администратор и руководитель открывают сессию проекта без назначения." : "Владелец записывает назначение исполнителя на этот проект. Сессию по своему проекту владелец открывает без назначения. Отдельного входа для исполнителя, который не владелец, нет."}</p>
    ${notice(error)}
    ${items}
    <form method="post" action="${escapeHtml(casePath(item.id, "/assignment"))}">
      <label>Исполнитель
        <input name="executorId" autocomplete="off">
      </label>
      <button type="submit" name="act" value="assign">Записать назначение</button>
      <button type="submit" name="act" value="revoke">Отозвать назначение</button>
    </form>`;
}

function draftInventory(files: readonly SourceFileSummary[], paste?: DossierLayers): string {
  const items = (Object.entries(LAYER_LABEL) as [DossierLayerName, string][])
    .map(([layer, label]) => {
      const own = files.filter((file) => file.layer === layer);
      const pasted = (paste?.[layer] ?? "").trim().length;
      const fromFiles = own.reduce((sum, file) => sum + file.textUnits, 0);
      const names = own.length === 0 ? "Файлов в этом слое нет." : own.map((file) => file.name).join(", ");
      return `<li><strong>${escapeHtml(label)}</strong><span>${escapeHtml(names)}</span><span class="meta">Вставленный текст ${pasted} знаков. Файлы ${fromFiles} знаков.</span></li>`;
    })
    .join("");
  return `<ul class="layers" id="draft-plan">${items}</ul>`;
}

export function draftFailureText(result: Exclude<DraftDossierResult, { ok: true }>, baseAddress?: string): string {
  if (result.reason !== "model" || !result.detail) return DRAFT_ERROR[result.reason];
  if (result.detail === "proxy") {
    return "Прокси установки не открылся. Проверьте адрес на странице ключей. Черновик не собран, досье не изменилось.";
  }
  if (result.detail === "unreachable") {
    const address = baseAddress?.trim();
    const where = address ? `с базовым адресом ${address}` : "с базовым адресом ключа";
    return `Машина не соединилась ${where}: срок ожидания соединения вышел, ответа не было. Проверьте этот адрес на странице ключей и что с этой машины он открывается. Черновик не собран, досье не изменилось.`;
  }
  if (result.detail === "auth") {
    return "Секрет ключа не принят. Откройте страницу ключей и запишите секрет заново. Черновик не собран, досье не изменилось.";
  }
  if (result.detail === "name") {
    return "Имя модели или базовый адрес не найдены. Проверьте оба поля на странице ключей. Черновик не собран, досье не изменилось.";
  }
  if (result.detail === "busy") {
    return "Адрес ключа ответил, что сейчас занят. Подождите и соберите черновик ещё раз. Досье не изменилось.";
  }
  if (result.detail === "large") {
    return "Текст слоёв слишком большой для одного вызова. Уберите часть файлов или сократите вставленный текст и соберите черновик снова. Досье не изменилось.";
  }
  if (result.detail === "cut") {
    return "Ответ оборвался на потолке длины вывода. Черновик не собран, досье не изменилось.";
  }
  return "Вызов не принят. Проверьте имя модели и базовый адрес на странице ключей. Если они верны, сократите текст слоёв и соберите черновик снова. Досье не изменилось.";
}

/** Версии досье проекта. Текущую страница не предлагает удалить: ядро её всё равно не отдаст. */
function dossierVersionsBlock(trainer: Trainer, item: CaseRecord, actor?: EntranceActor): string {
  const versions = trainer.listDossiers(item.id, actor);
  if (versions.length === 0) {
    return `<section class="card">
      <h2>Версии досье</h2>
      <p>Утверждённых версий пока нет.</p>
    </section>`;
  }
  const current = trainer.readApprovedDossier(item.id, actor);
  const rows = versions
    .map((version) => {
      const when = version.createdAt ? version.createdAt.slice(0, 16).replace("T", " ") : "версия прежней формы";
      const state =
        version.id === current?.id
          ? `<span class="status">Текущая</span>`
          : deleteControl({
              id: `delete-dossier-${version.id}`,
              title: "Удалить версию досье",
              text: `Удалить версию досье от ${when}? Версию, с которой открывали сессию, удалить нельзя. Текущая версия остаётся.`,
              action: casePath(item.id, "/dossier-delete"),
              field: { name: "dossierId", value: version.id },
              button: "Удалить версию",
            });
      return `<li><span>${escapeHtml(when)}</span> ${state}</li>`;
    })
    .join("");
  return `<section class="card">
    <h2>Версии досье</h2>
    <p>Текущая утверждённая версия — последняя. Удалить можно только версию старше неё, с которой не открывали сессию.</p>
    <ul id="dossier-versions">${rows}</ul>
  </section>`;
}

export function renderCase(
  trainer: Trainer,
  item: CaseRecord,
  error?: string,
  paste?: DossierLayers & { keyId: string },
  sessionError?: string,
  fileError?: string,
  assignmentError?: string,
  layer: DossierLayerName = "material",
  deleteError?: string,
  deleted?: string,
  actor?: EntranceActor,
): string {
  const canEdit = !actor || actor.role === "руководитель" || actor.role === "администратор";
  const keys = trainer.listKeys(actor).filter((key) => !key.secretRemoved);
  const files = canEdit ? trainer.listSourceFiles(item.id, actor) : [];
  if (!canEdit) {
    const openLink =
      trainer.readApprovedDossier(item.id, actor) !== undefined && keys.length > 0
        ? `<a class="primary" href="#open-session">Открыть сессию →</a>`
        : "";
    return page(
      item.title,
      `${pageHeading(`${item.customerName} — ${item.title}`, {
        eyebrow: "Проекты",
        subtitle: `Голоса заказчика: ${customerVoices(item.characters).join(", ")}`,
        actions: openLink,
      })}
      ${notice(deleteError)}
      ${done(deleted)}
      <div class="columns">
        <div class="stack">
          ${approvedBlock(trainer, item, sessionError, layer, actor)}
          ${preparationBlock(trainer, item, actor)}
        </div>
        <div class="stack">
          <section class="card">
            <h2>Сессии проекта</h2>
            ${projectSessionList(trainer, item, actor)}
          </section>
        </div>
      </div>
      ${notice(error)}`,
      "projects",
      { actor },
    );
  }
  const draftForm =
    keys.length === 0
      ? `<p><a href="/keys">Сначала сохраните ключ.</a></p>${paste ? layerAreas(paste) : ""}`
      : `<form id="draft" method="post" action="${escapeHtml(casePath(item.id, "/draft"))}">
          ${layerAreas(paste ?? { material: "", serviceLayer: "", crib: "" })}
          <label>Ключ
            <select name="keyId" required>
              ${keys
                .map(
                  (key) =>
                    `<option value="${escapeHtml(key.id)}"${key.id === paste?.keyId ? " selected" : ""}>${escapeHtml(PROTOCOL_LABEL[key.protocol])} — ${escapeHtml(key.modelName)}</option>`,
                )
                .join("")}
            </select>
          </label>
          <button type="submit" class="primary">Собрать черновик</button>
        </form>
        ${draftScript()}`;

  const openLink =
    trainer.readApprovedDossier(item.id, actor) !== undefined && keys.length > 0
      ? `<a class="primary" href="#open-session">Открыть сессию →</a>`
      : "";
  return page(
    item.title,
    `${pageHeading(`${item.customerName} — ${item.title}`, {
      eyebrow: "Проекты",
      subtitle: `Голоса заказчика: ${customerVoices(item.characters).join(", ")}`,
      actions: `${keys.length === 0 ? '<a class="primary" href="/keys">Сохранить ключ</a>' : ""}<button type="button" data-open="project-file">Добавить файл</button>${openLink}`,
    })}
    ${notice(deleteError)}
    ${done(deleted)}
    <div class="columns">
      <div class="stack">
        ${approvedBlock(trainer, item, sessionError, layer, actor)}
        ${dossierVersionsBlock(trainer, item, actor)}
        ${renderSourceFiles(trainer, item, files, fileError, actor)}
      </div>
      <div class="stack">
        ${preparationBlock(trainer, item, actor)}
        <section class="card">
          <h2>Сессии проекта</h2>
          ${projectSessionList(trainer, item, actor)}
        </section>
      </div>
    </div>
    ${notice(error)}
    <section class="card">
      <h2>Черновик</h2>
      <p>В модель уходит вставленный текст и текст файлов того же слоя. Черновик сессия не читает.</p>
      ${draftInventory(files, paste)}
      <div id="draft-run" hidden>
        <ol id="draft-steps" class="steps">
          <li data-step="pack">Слои</li>
          <li data-step="wait">Ответ</li>
          <li data-step="read">Текст</li>
        </ol>
        <p id="draft-status"></p>
        <p id="draft-count" hidden></p>
        <p id="draft-error" class="error-box" hidden></p>
      </div>
      ${draftForm}
    </section>
    <section class="card">
      <h2>Дополнительно</h2>
      <p>${escapeHtml(item.portfolioSent ? "Отметка «портфолио уже отправлено» стоит." : "Отметка «портфолио уже отправлено» снята.")}</p>
      <form method="post" action="${escapeHtml(casePath(item.id, "/portfolio"))}">
        <button type="submit" name="sent" value="${item.portfolioSent ? "0" : "1"}">${item.portfolioSent ? "Снять" : "Поставить"} отметку «портфолио уже отправлено»</button>
      </form>
      ${assignmentBlock(trainer, item, assignmentError, actor)}
      <h2>Удаление проекта</h2>
      <p>Проект без сессий удаляется вместе с файлами, всеми версиями досье, назначениями и ходом подготовки. Проект с открытой или завершённой сессией удалить нельзя: стенограммы и разборы остаются.</p>
      ${deleteControl({
        id: `delete-case-${item.id}`,
        title: "Удалить проект",
        text: `Удалить проект «${item.title}»? Если по нему есть сессии, удаление не пройдёт.`,
        action: casePath(item.id, "/delete"),
        button: "Удалить проект",
      })}
    </section>`,
    "projects",
    { actor },
  );
}

/** Страница правки. Утверждение записывает текст из этих полей, не ответ модели сам по себе. */
export function renderDraft(
  item: CaseRecord,
  draft: DossierLayers & { filesRevision?: string },
  error?: string,
  actor?: EntranceActor,
): string {
  return page(
    item.title,
    `${pageHeading(`${item.customerName} — ${item.title}`, {
      eyebrow: "Проекты",
      subtitle: "Черновик. Сессия его не читает, пока текст не поправлен и не утверждён.",
    })}
    <div class="card sheet">
    ${notice(error)}
    <form method="post" action="${escapeHtml(casePath(item.id, "/approve"))}">
      ${draft.filesRevision ? `<input type="hidden" name="filesRevision" value="${escapeHtml(draft.filesRevision)}">` : ""}
      ${layerAreas(draft)}
      <button type="submit" class="primary">Утвердить досье</button>
    </form>
    </div>`,
    "projects",
    { actor },
  );
}
