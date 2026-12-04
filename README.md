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
| `собрать` | пересобрать плейлист из истории канала `MUSIC_CHANNEL_ID` |

То же самое есть слэшем: `/включи`, `/скип`, `/стоп`, `/очередь`, `/собрать`.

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

