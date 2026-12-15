# План проверки действующей реализации

**Срез** `a498fe4` · [Сценарии](spec.md) · [Модель данных](data-model.md) · [Задачи](tasks.md)

Это карта существующего решения для повторной проверки. Новых миграций и изменений публичных интерфейсов нет.

## Архитектура

Node.js от 22.18, TypeScript, встроенные node:http, node:sqlite и node:test. Веб формирует HTML в src/web.ts, операции установки сосредоточены в src/trainer.ts. Составные операции хранения выполняются в SQLite. Распознавание и расчёт векторов происходят локально. Модель получает запросы через src/model.ts, поэтому локальная установка не означает автономную работу без сети.

## Этапы и решения

| Этап | Действующая граница | ADR |
|---|---|---|
| US1 | src/main.ts запускает веб. src/trainer-store.ts управляет схемой и миграциями. src/os-secret.ts обращается к средствам ОС | 0003, 0004, 0006, 0007, 0017 вместо 0005 |
| US2 | src/project-file.ts и src/recognize.ts извлекают текст. draftRequests и draftDossier делят вход, approveDossier отдельно создаёт версию | 0008, 0009, 0012, 0013 |
| US3 | openSession фиксирует набор материалов. src/embeddings.ts и src/trainer-fragments.ts подбирают фрагменты. src/trainer-prompts.ts разграничивает входы сторон | 0001, 0010, 0011 с поправкой 0018, 0014–0016, 0020 |
| US4 | openRoleSession и roleInterviewPrompt выбирают отдельный путь без проекта | 0023 |
| US5 | src/trainer-review.ts делит стенограмму и объединяет части. src/trainer-records.ts применяет результаты. src/trainer.ts проверяет ограничения удаления | 0002, 0019, 0021, 0022 |

## Constitution Check

I — проверить неизменность досье и файлов после открытия (T006). II — отделить записи хода подготовки от принятой версии (T014). III — отклонять неизвестный протокол (T002). IV — проверить локальную привязку и отсутствие данных владельца в Git (T001). V — сопоставить каждому требованию проверку, включая случаи отказа.

## Повторная проверка

1. Из корня выполнить `npm run verify`. Для отдельной проверки использовать `node --test test/role-session.test.ts` или соответствующий файл из задач.
2. В PowerShell на время проверки задать `$env:SPECIFY_FEATURE_NO_PERSIST = '1'` и `$env:SPECIFY_FEATURE_DIRECTORY = (Resolve-Path specs/001-trainer-baseline).Path`. Запустить `./.specify/scripts/powershell/check-prerequisites.ps1 -Json -RequireSpec -RequireTasks -IncludeTasks`. Без `SPECIFY_FEATURE_NO_PERSIST` скрипт запишет каталог 001 в `.specify/feature.json` (`Get-FeaturePathsEnv` в `.specify/scripts/powershell/common.ps1`). После проверки снять обе переменные. speckit-analyze запускать, явно назвав каталог 001, и не оставлять `SPECIFY_FEATURE_DIRECTORY` в сессии: она важнее файла указателя.
3. Сравнить наблюдаемое поведение с US1–US5 и [аудитом](audit.md). Проверка документов сама по себе не проверяет код. Для новых изменений создавать отдельные спецификации. Применять speckit-converge к ним после speckit-tasks и speckit-implement.
