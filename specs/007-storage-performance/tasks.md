# Чтение списка файлов #185

## Подготовка

- [x] T001 Сверить план с замером в `specs/007-storage-performance/research.md`: перечень на 100 файлах сейчас читает места по файлу, дважды за страницу.

## Основа

- [x] T002 Добавить `source_files.text_units` и шаг версии 10 в `src/trainer-store.ts`. Поле `SourceFileSummary.textUnits` — по `specs/007-storage-performance/data-model.md`. Заполнение шага считает длину текста в JavaScript. Обновить ожидание версии в `test/store-migration.test.ts` и `test/role.test.ts`.

## US1. Перечень не дорожает (P1)

- [x] T003 [US1] В `test/` зафиксировать: на 1 и 100 файлах число чтений `listSourceFiles` совпадает, в запросе нет `extracted_text` и нет чтения `source_places`, а `renderCase` берёт перечень один раз.
- [x] T004 [US1] В `src/trainer-records.ts` и `src/trainer.ts` разделить сводку `listSourceFiles` и полное чтение `readSourceFiles`. Сводка читает одну выборку на проект.
- [x] T005 [US1] В `src/web-pages.ts` передать один перечень в список файлов и в сводку черновика.

## US2. Прежние числа знаков (P1)

- [x] T006 [US2] В `test/web.test.ts` сохранить `14 знаков` и добавить файл с U+1F600: число на странице равно длине строки, для разных слоёв названия прежние.
- [x] T007 [US2] В `src/trainer.ts` писать `text_units` при записи файла. В `src/web-pages.ts` и `src/web.ts` показывать `textUnits` вместо длины загруженного текста.

## US3. Пустой список (P1)

- [x] T008 [US3] В `test/web.test.ts` сохранить `Файлов проекта пока нет.` и `В этом слое файлов нет.` Неизвестный проект по-прежнему даёт пустой перечень.

## US4. Полный текст черновика (P1)

- [x] T009 [US4] Перевести проверки текста и мест с `listSourceFiles` на `readSourceFiles` в `test/project-file.test.ts`, `test/store-migration.test.ts`, `test/fragment.test.ts`, `test/web.test.ts`. Черновик в `src/trainer.ts` читает полный текст через `readSourceFiles`.
- [x] T010 [US4] Проверить, что шаг 10 не стирает досье, сессию и ключ: существующий сценарий в `test/store-migration.test.ts`.

## Проверки

- [x] T011 Повторить замер из `specs/007-storage-performance/quickstart.md` и приложить числа к pull request. Пройти `npm run verify`.

Сначала T002, затем T004 и T007, затем страница T005. Тесты T003, T006, T008, T009, T010 идут вместе с кодом, который они держат. `session_files` и `dossier_files` не менять. Hono и новые адреса не добавлять.
