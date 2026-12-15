# Разделение завершения #183

## Подготовка

- [x] T001 Сопоставить завершение обоих видов в src/trainer.ts с ADR-0019 и ADR-0024.

## Основа

- [x] T002 В test/core-boundary.test.ts зафиксировать границу: src/trainer-review.ts и src/trainer-finish.ts без хранилища, запись Сессия.status только в src/trainer-records.ts.

## US1. Оба вида (P1)

- [x] T003 [US1] Опереться на test/role-session.test.ts и test/review.test.ts: прежнее действие и разные материалы (FR-001, FR-002, SC-001).
- [x] T004 [US1] В src/trainer-finish.ts собрать общий порядок и вызывать его из src/trainer.ts для обоих видов.

## US2. Сбой (P1)

- [x] T005 [US2] Сохранить проверки отказа в test/review.test.ts и test/role-session.test.ts (FR-006, SC-002).
- [x] T006 [US2] В src/trainer-records.ts писать Сессия.status и Сессия.review из data-model.md только целиком и дописывать ХодПодготовки.scope своего вида (FR-004, FR-005).

## US3. История (P2)

- [x] T007 [US3] Сохранить в test/review.test.ts повторное открытие базы и второй вызов завершения (FR-007, SC-003).
- [x] T008 [US3] Не менять схему. Повторная запись Сессия.status из data-model.md не выполняется для уже законченной сессии.

## Проверки и зависимости

- [x] T009 Пройти specs/005-core-modularity/quickstart.md и сверить diff с .cursor/agents/pr-review.md.

После T001 сначала зафиксировать границу в T002. Затем один порядок в T004 и запись в T006 и T008. Поведение US2 и US3 уже покрыто названными тестами и должно остаться зелёным. До публикации выполнить T009. Виды сессий проверяются независимо.
