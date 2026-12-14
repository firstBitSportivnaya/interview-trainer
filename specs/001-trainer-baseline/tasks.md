# Проверенные задачи действующей версии

Отметки фиксируют ретроспективную сверку исходников и тестов. Это не журнал запуска speckit-implement. Пути тестов указаны от корня проекта.

## Phase 1 — Установка

- [x] T001 [US1] FR-001 Ограничить веб машиной владельца в src/web.ts. Проверки Host и Origin в test/web.test.ts. Проверить отсутствие data/ и tmp/ через git ls-files.
- [x] T002 [US1] FR-002 SC-001 Обрабатывать два протокола в src/model.ts и защищать секрет в src/os-secret.ts по data-model.md Key.protocol, Key.secret, Session.keyId. Проверки в test/model.test.ts, test/trainer.test.ts, test/os-secret.test.ts и test/store-migration.test.ts.

## Phase 2 — Проект

- [x] T003 [US2] FR-003 Сохранить выбор слоя и извлечь текст в src/trainer.ts, src/project-file.ts и src/recognize.ts по data-model.md SourceFile.layer. Проверки в test/project-file.test.ts и test/recognize.test.ts.
- [x] T004 [US2] FR-004 SC-002 Разделить запросы и утверждение в src/trainer-prompts.ts и src/trainer.ts по data-model.md Dossier.caseId. Проверка в test/trainer.test.ts и дополнительный опыт из audit.md.

## Phase 3 — Сессия по проекту

- [x] T005 [US3] FR-005 SC-003 Проверить назначение в src/trainer.ts и уникальность открытой тройки в src/trainer-store.ts по data-model.md Session.status, Session.role, Session.keyId. Проверки в test/assignment.test.ts и test/trainer.test.ts.
- [x] T006 [US3] FR-006 Зафиксировать версию и файлы в src/trainer.ts по data-model.md Session.dossierId. Проверки в test/session.test.ts и test/delete.test.ts.
- [x] T007 [US3] FR-007 Разделить стороны и первый вопрос в src/trainer-domain.ts, src/trainer.ts и src/trainer-prompts.ts по data-model.md Session.side. Проверки в test/sides.test.ts, test/profile.test.ts и test/web.test.ts.
- [x] T008 [US3] FR-008 SC-003 Отбирать фрагменты и связи в src/trainer-fragments.ts. Проверки в test/fragment.test.ts, test/graph.test.ts и test/embeddings.test.ts.
- [x] T009 [US3] FR-009 Сохранять реплики с учётом обрыва в src/trainer.ts и src/web.ts. Проверки в test/session.test.ts, test/trainer.test.ts и test/web.test.ts.

## Phase 4 — Сессия по роли

- [x] T010 [US4] FR-010 Открывать сессию без проекта в src/trainer.ts по data-model.md Session.kind, Session.role. Проверки в test/role.test.ts и test/role-session.test.ts.
- [x] T011 [US4] FR-011 SC-004 Разделить ход подготовки и передать вопросы в src/trainer.ts и src/trainer-prompts.ts по data-model.md Session.configuration, Session.knowledgeArea, Session.mustAsk. Проверки в test/role.test.ts и test/role-session.test.ts.

## Phase 5 — Разбор и сохранность

- [x] T012 [US5] FR-012 Обработать части разбора в src/trainer-review.ts и src/trainer-fragments.ts. Проверки в test/review.test.ts.
- [x] T013 [US5] FR-013 SC-005 Завершать сессию после разбора в src/trainer.ts по data-model.md Session.status. Проверки в test/review.test.ts и test/role-session.test.ts.
- [x] T014 [US5] FR-014 Применять записи отдельно от досье в src/trainer-records.ts и src/trainer.ts. Проверки в test/preparation.test.ts.
- [x] T015 [US5] FR-015 SC-005 Проверять подтверждение и связи перед удалением в src/web.ts и src/trainer.ts по data-model.md Key.secret. Проверки в test/delete.test.ts.

Зависимости при повторении вручную — US1 перед US2 и US4, US2 перед US3, завершение US3 или US4 в US5.
