# Контракт веба #184

Публичная точка входа — `startWeb` из `src/web.ts`. Слушает `127.0.0.1`.

Страницы GET: `/`, `/keys`, `/cases`, `/sessions`, `/roles`, `/reviews`, `/profile`, `/cases/<id>`, `/sessions/<id>`.

Формы POST без смены адресов: `/proxy`, `/keys`, `/keys/delete`, `/profile`, `/customers`, `/customers/delete`, `/cases`, `/roles`, `/sessions/role`, действия проекта (`draft`, `approve`, `session`, `file`, `portfolio`, `preparation`, `assignment`, `delete`, `file-delete`, `dossier-delete`) и действия сессии (`opening`, `ask`, `finish`).

Чужой Host и чужой Origin — отказ без записи. Свой Origin и отсутствие Origin запись не запрещают. Неизвестный адрес — отказ после этих проверок.

Поток речи по-прежнему отдаёт события частями. Отказ модели — отдельное событие, не реплика. Текст поставщика в страницу не входит.
