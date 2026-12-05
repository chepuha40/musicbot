# discord-music

Бот для Discord: сидишь в голосовом канале, пишешь `включи нам вайперов` — он заходит, качает треки через yt-dlp в локальный кэш и играет. Плейлист `вайперы` собирается сам из истории канала с музыкой: считает, какие YouTube-ссылки вы там кидали чаще всего.

## Что нужно один раз сделать руками

1. **Discord Developer Portal** (https://discord.com/developers/applications) → твоё приложение → **Bot**:
   - включить **MESSAGE CONTENT INTENT** (без него бот не увидит текст сообщений);
   - скопировать токен (Reset Token).
2. **OAuth2 → URL Generator**: scopes `bot` + `applications.commands`, права:
   `Send Messages`, `Read Message History`, `Connect`, `Speak`, `Use Slash Commands`. Зайти по ссылке и добавить бота на сервер.
3. Скопировать `.env.example` в `.env` и заполнить `DISCORD_TOKEN`, `GUILD_ID`, `MUSIC_CHANNEL_ID`.
4. `npm install` и `npm start`.

## Команды

| В чате | Что делает |
|---|---|
| `включи нам вайперов` | играет плейлист «вайперы» (если пустой — сначала соберёт из истории) |
| `включи <название или ссылка>` | качает и играет первый результат |
| `скип` / `стоп` / `очередь` | управление |
| `рандом` / `перемешай` | перемешать очередь (или включить плейлист вперемешку, если очередь пуста) |
| `собрать` | пересобрать плейлист из истории канала `MUSIC_CHANNEL_ID` |

То же самое есть слэшем: `/включи`, `/скип`, `/рандом`, `/стоп`, `/очередь`, `/собрать`.

## Как это работает

- `src/ytdlp.js` — поиск и скачивание аудио через `yt-dlp` в `data/cache/`. Скачался один раз — дальше играется с диска, YouTube больше не дёргается.
- `src/history.js` — читает последние `HISTORY_LIMIT` сообщений канала, вытаскивает id видео из текста и из эмбедов, считает повторы, пишет топ в `data/playlists.json`.
- `src/player.js` — голос, очередь, автовыход через `IDLE_LEAVE_MIN` минут тишины.
- `src/index.js` — команды и разбор фраз.

## Если YouTube тупит

Из РФ YouTube режут. Варианты в `.env`:
- `YTDLP_PROXY=http://127.0.0.1:10809` (у тебя Happ поднимает http-прокси на 10809 — подойдёт);
- `YTDLP_COOKIES=путь\к\cookies.txt` (экспорт куков из Firefox, если YouTube просит подтвердить, что ты не бот);
- `YTDLP_EXTRA_ARGS=--extractor-args youtube:player_client=web_safari`.
- `YTDLP_CLIENTS=tv,mweb` — перебрать конкретные клиенты. По умолчанию `default,tv,mweb`, где `default` значит «не передавать `player_client`» (как запуск без аргументов).

Кэш уже скачанных треков играет независимо от всего этого.

## Проверено на этой машине

```
npm run selftest
ffmpeg: ...\ffmpeg-static\ffmpeg.exe (есть)
OK   голосовые модули грузятся, opus-энкодер создаётся
OK   поиск: 4Ua1g8hU81A — Miyagi - Captain (2018)
OK   скачано: data\cache\4Ua1g8hU81A.webm (3.5 MB)
OK   ffmpeg декодирует файл
```

Что выяснилось по ходу:
- без прокси YouTube вообще не резолвится (`Could not resolve host`), с `YTDLP_PROXY=http://127.0.0.1:10809` (Happ) работает;
- дефолтный клиент YouTube отдаёт `Sign in to confirm you're not a bot`, а `tv_embedded` отдаёт файл нормально;
- свой `--user-agent` для `tv_embedded` ломает загрузку (таймаут), поэтому он не ставится, если не задан `YTDLP_USER_AGENT`;
- npm 12 блокирует install-скрипты зависимостей, поэтому ffmpeg-static докачивается через `npm run postinstall`.

## Автозапуск

`start-bot.bat` рядом с проектом — двойной клик. Для автозагрузки положи ярлык на него в `shell:startup`.


## Запуск на хостинге (панель)

Бот сам ищет `yt-dlp`: `YTDLP_PATH` -> `bin/yt-dlp` -> PATH -> скачивает бинарник в `bin/`. При старте в логе есть строка `yt-dlp: <версия> (<источник>)`, по ней сразу видно, чем он работает.

IP дата-центров YouTube часто режет проверкой «Sign in to confirm you're not a bot». Лечится куками:

1. Поставь в браузере расширение **Get cookies.txt LOCALLY**, залогинься в YouTube, экспортируй куки в `cookies.txt`.
2. В этой папке: `node scripts/make-cookies-b64.mjs cookies.txt` — получится `cookies.txt.b64`.
3. В панели хостинга добавь переменную `YTDLP_COOKIES_B64` и вставь туда содержимое файла целиком (одной строкой).
4. Перезапусти бота. В логе появится `[ytdlp] куки из окружения разложены в /app/data/cookies.txt`.

Альтернативы: `YTDLP_COOKIES=/путь/к/cookies.txt` (если файл можно залить) или `YTDLP_PROXY=http://логин:пароль@host:port` на резидентном прокси.

Куки живут месяцами, но иногда протухают. Если снова пошла проверка на бота, экспортируй заново.

## Хостинг с 256 МБ RAM

yt-dlp для n-challenge запускает отдельный `node`. В контейнере на 256 МБ этот ребёнок может получить SIGKILL (`returncode: -9`), после чего yt-dlp пишет `n challenge solving failed` и `Requested format is not available`. Что делает бот:

- дочернему процессу yt-dlp принудительно ставит ограниченный heap: `NODE_OPTIONS=--max-old-space-size=128` (меняется через `YTDLP_NODE_MAX_OLD_SPACE_MB`);
- если формат не нашёлся, повторяет попытку с более мягким `-f bestaudio/best`;
- в чат отдаёт причину `не хватает RAM на JS-движок yt-dlp (n-challenge)` вместо «не нашёл»;
- при старте пишет `Память: лимит X МБ, heap Y` и ругается, если heap не задан, а лимит меньше 400 МБ.

Под тариф 256 МБ RAM / 25% CPU / 512 МБ диска бот настроен сам:

- звук кодирует ffmpeg сразу в Opus с громкостью (`-af volume`), без PCM-громкости и opusscript в JS. Нагрузка на CPU в разы ниже;
- кэш треков ограничен `CACHE_MAX_MB` (по умолчанию 200), старые файлы удаляются сами; треки больше `YTDLP_MAX_FILE_MB` (40) не качаются;
- yt-dlp по умолчанию получает `--js-runtimes node:<текущий node>` (на хостинге нет deno). `YTDLP_JS_RUNTIMES=none` отключает;
- если на хосте нет python3, качается самодостаточная сборка `yt-dlp_linux`;
- `npm start` запускает бота с `--max-old-space-size=96`, кэши discord.js урезаны.

Если панель запускает `node src/index.js` напрямую, добавь `NODE_OPTIONS=--max-old-space-size=96`. `YTDLP_NODE_MAX_OLD_SPACE_MB=128` (или 96, если всё равно ловит -9).

Если после этого всё равно `-9`, значит 256 МБ мало для node + yt-dlp + ffmpeg одновременно: бери тариф с 512 МБ либо играй только из кэша.
