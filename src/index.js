import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import { Client, EmbedBuilder, Events, GatewayIntentBits, Options, REST, Routes, SlashCommandBuilder } from 'discord.js';
import { MusicManager, OPUS_PASSTHROUGH, pluralTracks, shuffleTracks } from './player.js';
import { collectPlaylist, loadPlaylists } from './history.js';
import { cacheStats, isDirectStreamActive, isYtDlpStreamActive, jsRuntimeInfo, pruneCache, searchTrackDetailed, warmupYtDlp, ytDlpInfo, ytDlpQuickInfo } from './ytdlp.js';
import { extractHttpUrl, resolveUrl } from './sources.js';

const TOKEN = process.env.DISCORD_TOKEN;
if (!TOKEN) {
  console.error('Нет DISCORD_TOKEN в .env — скопируй .env.example в .env и вставь токен.');
  process.exit(1);
}

const ALIAS = (process.env.PLAYLIST_ALIAS || 'вайперы').toLowerCase();
const MUSIC_CHANNEL_ID = process.env.MUSIC_CHANNEL_ID || '';
const HISTORY_LIMIT = Number(process.env.HISTORY_LIMIT || 1000);
const PLAYLIST_SIZE = Number(process.env.PLAYLIST_SIZE || 25);
const GUILD_ID = process.env.GUILD_ID || '';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
  // На 256 МБ не держим в памяти то, что боту не нужно.
  makeCache: Options.cacheWithLimits({
    ...Options.DefaultMakeCacheSettings,
    MessageManager: 20,
    ReactionManager: 0,
    PresenceManager: 0,
    GuildStickerManager: 0,
    GuildEmojiManager: 0,
  }),
  sweepers: {
    ...Options.DefaultSweeperSettings,
    messages: { interval: 600, lifetime: 900 },
  },
});

const music = new MusicManager();

const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
const stem = (s) => norm(s).replace(/[^a-zа-я0-9]/g, '').slice(0, 6);
const ALIAS_STEM = stem(ALIAS);

function aliasTracks() {
  const list = loadPlaylists()[ALIAS] || [];
  return list.map((t) => ({ id: t.id, title: t.title || '' }));
}

async function buildFromHistory(guild) {
  if (!MUSIC_CHANNEL_ID) return { error: 'не задан MUSIC_CHANNEL_ID в .env' };
  return collectPlaylist(guild, MUSIC_CHANNEL_ID, { alias: ALIAS, limit: HISTORY_LIMIT, size: PLAYLIST_SIZE });
}

function helpPayload() {
  const count = aliasTracks().length;
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('Команды бота')
    .setDescription(`Плейлист по умолчанию: **${ALIAS}** (${pluralTracks(count)})`)
    .addFields(
      {
        name: 'Музыка',
        value: [
          '`включи` / `вруби` — зайти в твой войс и играть',
          `\`включи ${ALIAS}\` — играть плейлист «${ALIAS}»`,
          '`включи <трек / ссылка>` — YouTube (+ плейлисты), Spotify, Яндекс Музыка, SoundCloud, Twitch и др.',
          '`скип` / `дальше` — следующий трек',
          '`рандом` / `перемешай` — перемешать очередь (или включить плейлист вперемешку)',
          '`стоп` / `выйди` — остановить и выйти',
          '`очередь` — что играет и что дальше',
        ].join('\n'),
      },
      {
        name: 'Плейлист и прочее',
        value: [
          '`собери` / `обнови` — пересобрать из истории канала',
          '`команды` / `help` — этот список',
          '`айди` — ID сервера и канала',
        ].join('\n'),
      },
    )
    .setFooter({ text: `Слэш-команды: ${commands.map((c) => `/${c.name}`).join(' ')}` });
  return { content: '', embeds: [embed] };
}

function cleanQuery(q) {
  return String(q || '')
    .trim()
    .replace(/^(?:нам|пожалуйста|плиз|плз|давай|ка|ну)\s+/i, '')
    .replace(/\s+пожалуйста$/i, '')
    .trim();
}

function isAliasQuery(query) {
  return norm(query).split(/\s+/).some((w) => {
    const s = stem(w);
    return s.length >= 4 && s === ALIAS_STEM;
  });
}

const SHUFFLE_CMD_RE = /^(?:[!/])?(?:рандом|перемешай|перемешать|вперемешку|шафл|микс|shuffle)$/;
const SHUFFLE_TOKEN_RE = /(?:^|\s)(?:рандом\S*|перемеша\S*|вперемешку|шафл|микс|shuffle)(?=\s|$)/g;

function extractShuffleQuery(query) {
  const raw = String(query || '').trim();
  const normalized = norm(raw);
  if (!SHUFFLE_TOKEN_RE.test(normalized)) {
    SHUFFLE_TOKEN_RE.lastIndex = 0;
    return { query: raw, shuffle: false };
  }
  SHUFFLE_TOKEN_RE.lastIndex = 0;
  // Сохраняем регистр исходной строки (важно для YouTube/Spotify ID в ссылках).
  const restOriginal = raw
    .replace(/(?:^|\s)(?:рандом\S*|перемеша\S*|вперемешку|шафл|микс|shuffle)(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!restOriginal || isAliasQuery(restOriginal) || extractHttpUrl(restOriginal)) {
    return { query: restOriginal || ALIAS, shuffle: true };
  }
  return { query: raw, shuffle: false };
}

function say(channel, text) {
  return channel?.send?.(text).catch(() => {});
}

async function playFlow({ guild, member, channel, query, shuffle = false, respond }) {
  const vc = member?.voice?.channel;
  if (!vc) {
    await respond('Зайди сначала в голосовой канал, я подрублюсь к тебе.');
    return;
  }

  const parsed = extractShuffleQuery(query);
  const effectiveQuery = parsed.query;
  const shouldShuffle = shuffle || parsed.shuffle;

  let tracks = [];
  let note = '';

  if (isAliasQuery(effectiveQuery)) {
    tracks = aliasTracks();
    if (!tracks.length) {
      if (MUSIC_CHANNEL_ID) {
        await respond(`Плейлист «${ALIAS}» пустой, читаю историю канала...`);
        const res = await buildFromHistory(guild);
        if (res.error) {
          note = `Историю собрать не вышло (${res.error}). Ищу по слову.`;
        } else {
          tracks = aliasTracks();
          note = `Собрал «${ALIAS}» из истории канала: ${tracks.length} треков.`;
        }
      }
    }
  }

  if (!tracks.length) {
    const q = effectiveQuery || ALIAS;
    const directUrl = extractHttpUrl(q);
    if (directUrl) {
      const resolved = await resolveUrl(directUrl);
      if (!resolved?.tracks?.length) {
        await respond(`Не удалось открыть ссылку: ${resolved?.error || 'неподдерживаемый источник'}.`);
        return;
      }
      tracks = resolved.tracks;
      if (resolved.label) note = resolved.label;
    } else {
      const res = await searchTrackDetailed(q);
      if (!res.track) {
        await respond(
          res.reason
            ? `Поиск «${q}» не сработал: ${res.reason}.`
            : `Не нашёл ничего по запросу «${q}».`,
        );
        return;
      }
      tracks = [res.track];
    }
  }

  if (shouldShuffle && tracks.length > 1) {
    tracks = shuffleTracks(tracks);
  }

  const list = tracks
    .slice(0, 5)
    .map((t, idx) => (tracks.length > 1 ? `\`${idx + 1}.\` ${t.title || t.id || t.url}` : `**${t.title || t.id || t.url}**`))
    .join('\n');
  const tail = tracks.length > 5 ? `\n*…и ещё ${pluralTracks(tracks.length - 5)}*` : '';
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setAuthor({
      name: shouldShuffle && tracks.length > 1 ? `Врубаю вперемешку в ${vc.name}` : `Врубаю в ${vc.name}`,
    })
    .setDescription(`${list}${tail}`)
    .setFooter({ text: note || `Добавлено: ${pluralTracks(tracks.length)}` });
  await Promise.all([
    respond({ content: '', embeds: [embed] }),
    music.play(guild, vc, channel, tracks),
  ]);
}

async function shuffleFlow({ guild, member, channel, respond }) {
  const res = music.shuffle(guild.id);
  if (res.status === 'shuffled') {
    const list = res.preview
      .map((t, idx) => `\`${idx + 1}.\` ${t.title || t.id || t.url}`)
      .join('\n');
    const tail = res.count > res.preview.length ? `\n*…и ещё ${pluralTracks(res.count - res.preview.length)}*` : '';
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setAuthor({ name: `Перемешал очередь (${pluralTracks(res.count)})` })
      .setDescription(`${list}${tail}`);
    await respond({ content: '', embeds: [embed] });
    return;
  }

  if (res.status === 'too_short') {
    await respond(
      res.count === 1
        ? 'В очереди остался 1 трек — перемешивать нечего.'
        : 'В очереди нет следующих треков — перемешивать нечего.',
    );
    return;
  }

  if (member?.voice?.channel) {
    await playFlow({
      guild,
      member,
      channel,
      query: ALIAS,
      shuffle: true,
      respond,
    });
    return;
  }

  await respond(`Очередь пустая. Зайди в голосовой канал, чтобы включить «${ALIAS}» вперемешку.`);
}

async function collectFlow(guild, channel) {
  if (!MUSIC_CHANNEL_ID) {
    return say(channel, 'Не задан MUSIC_CHANNEL_ID в .env — не знаю, какой канал с музыкой читать.');
  }
  await say(channel, 'Читаю историю канала, это может занять минуту...');
  const res = await buildFromHistory(guild);
  if (res.error) return say(channel, `Не получилось: ${res.error}`);
  const list = res.top.slice(0, 10).map((t, i) => `${i + 1}. ${t.title || t.id} (${t.count}×)`).join('\n');
  return say(channel, `Готово. Плейлист «${ALIAS}»: ${res.top.length} треков из #${res.channel}.\n${list}`);
}

function memLimitMb() {
  for (const f of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const raw = fs.readFileSync(f, 'utf8').trim();
      if (!raw || raw === 'max') continue;
      const mb = Math.round(Number(raw) / 1048576);
      if (mb > 0 && mb < 1_000_000) return mb;
    } catch {}
  }
  return Math.round(os.totalmem() / 1048576);
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Бот в сети: ${c.user.tag}`);
  console.log(`Триггер: "включи ${ALIAS}", алиас: ${ALIAS}, канал истории: ${MUSIC_CHANNEL_ID || 'нет'}`);
  pruneCache();
  console.log(`Кэш: ${JSON.stringify(cacheStats())}`);
  const directActive = isDirectStreamActive();
  const [bin, js] = await Promise.all([
    directActive ? Promise.resolve(ytDlpQuickInfo()) : ytDlpInfo(),
    directActive ? Promise.resolve({ label: 'ленивая проверка' }) : jsRuntimeInfo(),
    registerCommands().catch((e) => console.error('[commands]', e?.message || e)),
  ]);
  console.log(
    bin.path
      ? `yt-dlp: ${bin.version} (${bin.source}: ${bin.path})`
      : directActive
        ? 'yt-dlp: резерв (проверится при необходимости)'
        : 'yt-dlp: НЕ НАЙДЕН, поиск и скачивание не будут работать',
  );
  if (!bin.path && !directActive) console.error('Поставь yt-dlp на хост или задай YTDLP_PATH в окружении.');
  console.log(`JS-рантайм: ${js.label}`);
  const streamLabel = directActive
    ? 'вкл (InnerTube)'
    : isYtDlpStreamActive()
      ? 'вкл (yt-dlp стрим)'
      : 'выкл (yt-dlp кэш)';
  console.log(`Прямой стрим: ${streamLabel}, Opus passthrough: ${OPUS_PASSTHROUGH ? 'вкл (без перекодирования)' : 'выкл'}`);

  const limitMb = memLimitMb();
  const heapArg = [...process.execArgv, String(process.env.NODE_OPTIONS || '')]
    .join(' ')
    .match(/--max-old-space-size=(\d+)/)?.[1];
  console.log(`Память: лимит ${limitMb} МБ, heap ${heapArg ? heapArg + ' МБ' : 'по умолчанию'}`);
  if (limitMb < 400 && !heapArg) {
    console.warn(
      'Мало RAM: запускай через npm start или задай NODE_OPTIONS=--max-old-space-size=96, иначе бот, yt-dlp и ffmpeg могут не влезть в лимит.',
    );
  }

  if (!aliasTracks().length && MUSIC_CHANNEL_ID) {
    const guild = c.guilds.cache.first();
    if (guild) {
      console.log('Плейлист пустой, собираю из истории...');
      const res = await buildFromHistory(guild).catch((e) => ({ error: e.message }));
      console.log(res.error ? `Автосбор не удался: ${res.error}` : `Автосбор: ${res.top?.length || 0} треков`);
    }
  }

  console.log(`[READY] Бот готов к работе (${c.user.tag})`);

  // На достаточной RAM греем yt-dlp и EJS-кэш в фоне после запуска, чтобы первый трек не ждал холодный старт.
  if (!directActive && bin.path && limitMb >= 400 && process.env.YTDLP_WARMUP !== '0') {
    const sampleId = aliasTracks().find((t) => /^[A-Za-z0-9_-]{11}$/.test(t.id))?.id || '';
    const timer = setTimeout(() => {
      warmupYtDlp(sampleId).catch(() => {});
    }, 1000);
    timer.unref?.();
  }
});

client.on(Events.MessageCreate, async (msg) => {
  if (!msg.guild || msg.author.bot || !msg.content) return;
  const raw = msg.content.trim();
  const low = norm(raw);
  const respond = (text) => say(msg.channel, text);

  if (/^(?:[!/])?(?:скип|next|дальше)$/.test(low)) {
    if (music.skip(msg.guild.id)) await msg.react('⏭️').catch(() => {});
    return;
  }
  if (/^(?:[!/])?(?:стоп|stop|leave|выйди|выключи)$/.test(low)) {
    music.stop(msg.guild.id);
    return respond('Вышел из канала.');
  }
  if (/^(?:[!/])?(?:очередь|queue)$/.test(low)) {
    return respond(music.describeQueue(msg.guild.id));
  }
  if (SHUFFLE_CMD_RE.test(low)) {
    return shuffleFlow({
      guild: msg.guild,
      member: msg.member,
      channel: msg.channel,
      respond,
    });
  }
  if (/^(?:[!/])?(?:команды|команда|помощь|помоги|help|\?)$/.test(low)) {
    return respond(helpPayload());
  }
  if (/^(?:[!/])?(?:айди|id)$/.test(low)) {
    return respond(`Guild ID: \`${msg.guild.id}\`\nChannel ID: \`${msg.channel.id}\``);
  }
  if (/^(?:[!/])?(?:собери|собрать|обнови)$/.test(low)) {
    return collectFlow(msg.guild, msg.channel);
  }

  let query = null;
  const m = raw.match(/^(?:[!/])?(?:включи|вкл|вруби|играй|сыграй|play)(?:\s+(.*))?$/i);
  if (m) query = cleanQuery(m[1] || '');
  if (query === null) {
    const m2 = raw.match(/(?:^|\s)(?:включи|вруби)(?:\s+(.*))?$/i);
    if (m2) query = cleanQuery(m2[1] || '');
  }
  if (query === null) return;

  if (!query) query = ALIAS;
  await playFlow({
    guild: msg.guild,
    member: msg.member,
    channel: msg.channel,
    query,
    respond,
  });
});

// ==== слэш-команды ====
const commands = [
  new SlashCommandBuilder()
    .setName('включи')
    .setDescription('Включить музыку в твоём голосовом канале')
    .addStringOption((o) =>
      o.setName('что').setDescription(`Трек, ссылка или плейлист (например: ${ALIAS})`).setRequired(false)),
  new SlashCommandBuilder().setName('скип').setDescription('Следующий трек'),
  new SlashCommandBuilder().setName('рандом').setDescription('Перемешать очередь или включить плейлист в случайном порядке'),
  new SlashCommandBuilder().setName('стоп').setDescription('Остановить и выйти из канала'),
  new SlashCommandBuilder().setName('очередь').setDescription('Что играет и что дальше'),
  new SlashCommandBuilder().setName('собрать').setDescription('Пересобрать плейлист из истории канала с музыкой'),
  new SlashCommandBuilder().setName('команды').setDescription('Список всех команд бота и текущий плейлист'),
].map((c) => c.toJSON());

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand() || !i.inGuild()) return;
  const respond = (text) => i.followUp({ content: text, ephemeral: false }).catch(() => {});
  try {
    await i.deferReply();
    if (i.commandName === 'включи') {
      const query = i.options.getString('что') || ALIAS;
      await playFlow({
        guild: i.guild,
        member: i.member,
        channel: i.channel,
        query,
        respond: (payload) => i.editReply(payload).catch(() => {}),
      });
    } else if (i.commandName === 'скип') {
      music.skip(i.guild.id);
      await i.editReply('⏭️');
    } else if (i.commandName === 'рандом') {
      await shuffleFlow({
        guild: i.guild,
        member: i.member,
        channel: i.channel,
        respond: (payload) => i.editReply(payload).catch(() => {}),
      });
    } else if (i.commandName === 'стоп') {
      music.stop(i.guild.id);
      await i.editReply('Вышел из канала.');
    } else if (i.commandName === 'очередь') {
      await i.editReply(music.describeQueue(i.guild.id));
    } else if (i.commandName === 'команды') {
      await i.editReply(helpPayload());
    } else if (i.commandName === 'собрать') {
      await i.editReply('Читаю историю канала...');
      const res = await buildFromHistory(i.guild);
      await i.editReply(res.error ? `Не получилось: ${res.error}` : `Собрал «${ALIAS}»: ${res.top.length} треков.`);
    }
  } catch (e) {
    console.error('[interaction]', e);
    i.editReply('Что-то сломалось: ' + (e?.message || e)).catch(() => {});
  }
});

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  const body = commands;
  if (GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(client.user.id, GUILD_ID), { body });
    console.log(`Слэш-команды зарегистрированы на сервере ${GUILD_ID}`);
  } else {
    await rest.put(Routes.applicationCommands(client.user.id), { body });
    console.log('Слэш-команды зарегистрированы глобально (до часа на распространение)');
  }
}

process.on('SIGINT', () => {
  console.log('Выхожу...');
  client.destroy();
  process.exit(0);
});

process.on('uncaughtException', (e) => console.error('[uncaughtException]', e?.stack || e));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e?.stack || e));

client.login(TOKEN);