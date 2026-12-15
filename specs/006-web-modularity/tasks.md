# Разделение веба #184

## Подготовка

- [x] T001 Сопоставить `src/web.ts` с ADR-0004 и ADR-0017: локальный `node:http` и строковые шаблоны.

## Основа

- [x] T002 В `test/web-boundary.test.ts` зафиксировать границу: `src/web-pages.ts` и `src/web-client.ts` без `node:http`, `export function startWeb` и `listen` только в `src/web.ts`, прослушивание `127.0.0.1`.

## US1. Прежние страницы и поток (P1)

- [x] T003 [US1] Опереться на `test/web.test.ts`: открытие проекта и сессии, формы и события потока (FR-001, FR-002, SC-001).
- [x] T004 [US1] Перенести `sessionScript` и `draftScript` в `src/web-client.ts` дословно. Страницы вызывают их из `src/web-pages.ts`.

## US2 и US3. Origin и текст (P1)

- [x] T005 [US2] Сохранить в `test/web.test.ts` отказ чужого Origin без изменения данных (FR-003, SC-002).
- [x] T006 [US3] Сохранить экранирование названия в `test/web.test.ts` (FR-004, SC-003). `escapeHtml` живёт в `src/web-pages.ts`.

## US4. Обрыв (P2)

- [x] T007 [US4] Сохранить в `test/web.test.ts` продолжение разговора после ошибки потока (FR-005, SC-004). Приём тела, маршруты, Host, Origin и поток остаются в `src/web.ts`.

## Проверки и зависимости

- [x] T008 Пройти `specs/006-web-modularity/quickstart.md` и сверить diff с `.cursor/agents/pr-review.md`.

После T001 сначала зафиксировать границу в T002. Затем перенос скриптов в T004 и разрезание страниц и обработчиков в T006 и T007. Поведение US1–US4 уже покрыто `test/web.test.ts` и должно остаться зелёным. До публикации выполнить T008. Hono, htmx и серверный JSX не добавлять. `src/main.ts` продолжает импортировать `startWeb` из `src/web.ts`.
