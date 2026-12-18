# Issue 200 — разбиение

Задача шире одного файла. Смысл приёмки, глоссарий и ADR остаются у родителя. Код режима входа — один блок: файлы ядра и веба общие, параллельно их не править.

Квота на старте: Codex сессия 100% (закрыт до 2026-12-18T15:09:07Z). Провайдера `acp-cursor-harness` в `bb provider list` нет, предпочитаемая модель web-developer недоступна. Разработчик и проверка идут на запасной `acp-dsh` `["deepseek-account","deepseek-flash"]` high. Баланс DeepSeek на пороге предупреждения (80.2%). Ревью — `acp-opencode` `corp/deepseek-v4.1-flash` high, потому что запасной harness для ревьюера тоже отсутствует.

| # | Блок | Исполнитель | Проверка |
|---|---|---|---|
| 1 | ADR-0026, глоссарий, принцип IV конституции | родитель | чтение `docs/adr/0026-server-entrance.md`, `GLOSSARY.md`, `.specify/memory/constitution.md` |
| 2 | Схема 11, учётные записи, вход, страницы, субъект, HTTPS, блокировка процесса, тесты T004–T016 и T018–T023 | developer | `node --test test/account.test.ts test/web.test.ts test/trainer.test.ts` |
| 3 | Полная проверка | tester | `npm run verify` |
| 4 | Ревью diff | code-reviewer | замечания по diff ветки `issue-200-entrance` |

Родитель: ветка `issue-200-entrance` от `origin/master` `19ddf46`, эта таблица, приёмка, строка покрытия T017, команда в quickstart T024, коммит и pull request. Merge не делает.
