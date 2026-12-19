# MyOS

Все сессии [Claude Code](https://claude.com/claude-code) в одном окне терминала.
Слева — панель со списком сессий и их статусами (работает / ждёт ответа / готово), справа — сама сессия Claude. Без браузера и веба: только tmux и Node.js.

*All your Claude Code sessions in one terminal window: a sidebar with live session statuses on the left, the active Claude session on the right. Pure terminal — tmux + Node.js, no dependencies.*

## Что умеет

- Плоский список всех сессий Claude Code (подтягивает переписки из `~/.claude/projects` с их названиями), недавние сверху, поиск по `/`.
- Живые статусы из хуков Claude Code: кто работает, кто ждёт ответа.
- Сессии продолжают работать, когда окно закрыто; после перезагрузки поднимаются сами через `claude --resume`.
- Свои папки для сессий, перетаскивание мышью, ширина панели меняется мышью или `[` `]`.
- Панель кода (`⌥E`): проводник [yazi](https://github.com/sxyazi/yazi) + редактор [micro](https://github.com/zyedidia/micro) по папке проекта текущей сессии.
- Глобальная горячая клавиша `⌃⌥⎋` (macOS), чтобы открыть MyOS откуда угодно.

## Требования

- macOS (Linux — частично: хоткей и интеграция с Терминалом только для macOS)
- [tmux](https://github.com/tmux/tmux) 3.x: `brew install tmux`
- Node.js 18+
- Claude Code (`claude` в PATH)
- по желанию для панели кода: `brew install yazi micro`

## Установка

```bash
git clone https://github.com/alikbek3002/myos.git
cd myos
ln -s "$PWD/bin/myos" /opt/homebrew/bin/myos   # или любая папка из PATH
myos
```

Горячая клавиша `⌃⌥⎋` (по желанию):

```bash
bash hotkey/install.sh            # собрать и включить
bash hotkey/install.sh uninstall  # удалить
```

В Терминале macOS включите «Использовать Option как Meta-клавишу» (Настройки → Профили → Клавиатура), иначе сочетания с `⌥` не работают.

## Команды

```
myos          открыть (если уже запущено — вернуться к своим сессиям)
myos stop     закрыть MyOS и все сессии (история сохранится)
myos restart  перезапустить
myos status   запущено ли
myos logs     лог левой панели
```

## Горячие клавиши

| Клавиши | Действие |
|---|---|
| `⌃\` | панель ⇄ Claude |
| `⌥↑` `⌥↓` | соседняя сессия |
| `⌃⌥↑` `⌃⌥↓` | соседний проект |
| `⌥1…9` | сессия по номеру |
| `⌥N` | новая сессия |
| `⌥G` | кто ждёт ответа |
| `⌥E` | панель кода |
| `?` в панели | все клавиши |

## Как устроено

- `bin/myos` — команда запуска; отдельный tmux-сервер `tmux -L myos` (ваш обычный tmux не трогается).
- `sidebar.js` — левая панель на чистом Node без зависимостей и локальный HTTP на `127.0.0.1:7717`, куда хуки Claude Code шлют статусы (запросы защищены случайным токеном из `~/.myos/token`).
- `bin/myos-claude` — обёртка над `claude`, хуки подключаются через `--settings ~/.myos/hooks.json` только для сессий MyOS — ваши настройки Claude Code не меняются.
- Данные и состояние — в `~/.myos`.

Тестовая копия рядом с рабочей: `MYOS_SOCKET`, `MYOS_PORT`, `MYOS_DATA`.

## Лицензия

[MIT](LICENSE)
