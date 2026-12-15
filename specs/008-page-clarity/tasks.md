# Ясность страниц #195

## Подготовка

- [x] T001 Сверить решения в `specs/008-page-clarity/research.md` с контрактом `specs/008-page-clarity/contracts/page-clarity.md`.

## Основа

- [x] T002 В `src/web-pages.ts` опереть шаги хода и ссылку абзаца на токены оболочки по `specs/008-page-clarity/research.md`. Убрать Inter и точку шапки.

## US1. Сделанный шаг (P1)

- [x] T003 [US1] В `test/web.test.ts` зафиксировать пять состояний списка и возврат к шагу ключа, когда неиспользованный ключ удалён. Поля — `specs/008-page-clarity/data-model.md` `InstallationSteps.project`, `InstallationSteps.key`, `InstallationSteps.dossier`, `InstallationSteps.session`.
- [x] T004 [US1] В `src/web-pages.ts` помечать пункты «Как начать» по этим полям: `done`, `current` с `aria-current="step"`, без класса у ещё не наступившего.

## US2. Блок «Дополнительно» (P1)

- [x] T005 [US2] В `test/web.test.ts` оставить одну кнопку отметки и требовать блок «Дополнительно» ниже колонок. Поле `PortfolioMark` — `specs/008-page-clarity/data-model.md`.
- [x] T006 [US2] В `src/web-pages.ts` собрать отметку, назначение и удаление в один блок и оставить одну кнопку `sent`.

## US3. Один текст роли (P2)

- [x] T007 [US3] В `test/web.test.ts` требовать пять `details`, один `open` у «руководитель проекта» и прежние кнопки сохранения. Поле `RoleTextPanel.open` — `specs/008-page-clarity/data-model.md`.
- [x] T008 [US3] В `src/web-pages.ts` свернуть тексты ролей в `details` без сценария на клиенте.

## US4. Ровный вид (P2)

- [x] T009 [US4] В `test/web.test.ts` проверить подчёркивание ссылки абзаца, отсутствие `Inter` и `dot`, и контраст пар `#4a5164`/`#ffffff` и `#191c2c`/`#f1efff` не ниже 4,5.

## Проверки

- [x] T010 Пройти `specs/008-page-clarity/quickstart.md`: `node --test test/web.test.ts` и `npm run verify`. Дописать строку в `specs/coverage.md`.

Сначала T002, затем T004, T006 и T008. Тесты T003, T005, T007 и T009 идут вместе с соответствующим показом. Адреса записи, четыре фразы шагов и подтверждение удаления не менять.
