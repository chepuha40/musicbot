import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EmbedBuilder } from 'discord.js';
import ffmpegPath from 'ffmpeg-static';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  demuxProbe,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import {
  downloadExternalTrack,
  ensureTrackWithReason,
  isDirectStreamActive,
  resolveDirectStream,
  resolveExternalStream,
  resolveYtDlpStream,
  searchCandidates,
} from './ytdlp.js';
import { coreKey, norm, trackDedupKey } from './history.js';
import { sourceLabel } from './sources.js';

if (ffmpegPath) process.env.FFMPEG_PATH = ffmpegPath;
const FFMPEG = ffmpegPath && fs.existsSync(ffmpegPath) ? ffmpegPath : 'ffmpeg';

const DATA_DIR = path.resolve('data');
const RESOLVED_FILE = path.join(DATA_DIR, 'resolved.json');

const VOLUME = Math.min(1, Math.max(0.05, Number(process.env.VOLUME || 0.8)));
const IDLE_LEAVE_MS = Number(process.env.IDLE_LEAVE_MIN || 5) * 60_000;
const MAX_ATTEMPTS_PER_TRACK = 3;
const OPUS_BITRATE = process.env.OPUS_BITRATE || '96k';
const OPUS_COMPRESSION = process.env.OPUS_COMPRESSION || '0';
// По умолчанию WebM/Ogg Opus идёт без перекодирования (экономит >90% CPU на хостинге).
// Чтобы вернуть принудительное перекодирование с VOLUME, задай OPUS_PASSTHROUGH=0.
export const OPUS_PASSTHROUGH = process.env.OPUS_PASSTHROUGH !== '0';

const COLORS = {
  playing: 0x2ecc71,
  queue: 0x5865f2,
  warn: 0xf39c12,
  muted: 0x747f8d,
};

export function pluralTracks(n) {
  const num = Math.abs(Number(n) || 0);
  const mod100 = num % 100;
  const mod10 = num % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${num} треков`;
  if (mod10 === 1) return `${num} трек`;
  if (mod10 >= 2 && mod10 <= 4) return `${num} трека`;
  return `${num} треков`;
}

export function shuffleTracks(list) {
  const src = Array.isArray(list) ? list : [];
  const arr = [...src];
  if (arr.length < 2) return arr;
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  if (arr.every((item, idx) => item === src[idx])) {
    [arr[0], arr[1]] = [arr[1], arr[0]];
  }
  return arr;
}

function trackLink(track) {
  const title = track?.title || track?.id || track?.url || 'без названия';
  const id = track?.id;
  if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) {
    return `[**${title}**](https://youtu.be/${id})`;
  }
  const href = track?.pageUrl || track?.url;
  if (href && /^https?:\/\//i.test(href)) {
    return `[**${title}**](${href})`;
  }
  return `**${title}**`;
}

function nowPlayingEmbed(track, queueLen, voiceName) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.playing)
    .setAuthor({ name: '▶ Сейчас играет' })
    .setDescription(trackLink(track));
  if (track?.thumbnail) {
    embed.setThumbnail(track.thumbnail);
  } else if (track?.id && /^[A-Za-z0-9_-]{11}$/.test(track.id)) {
    embed.setThumbnail(`https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`);
  }
  const src = track?.source && track.source !== 'youtube' ? sourceLabel(track.source) : '';
  const left = queueLen ? `В очереди: ${pluralTracks(queueLen)}` : 'Последний трек в очереди';
  const parts = [src, left, voiceName].filter(Boolean);
  embed.setFooter({ text: parts.join(' · ') });
  return embed;
}

function noteEmbed(text, color = COLORS.muted) {
  return new EmbedBuilder().setColor(color).setDescription(text);
}

// ffmpeg сам применяет громкость и кодирует в Opus. Так в JS нет ни PCM-громкости, ни opusscript:
// на хостинге с четвертью ядра именно это давало заикания.
function spawnOpus(source) {
  const isStream = source && typeof source === 'object' && typeof source.url === 'string';
  const inputArgs = isStream
    ? [
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-rw_timeout', '15000000',
        ...(source.proxy ? ['-http_proxy', source.proxy] : []),
        ...(source.userAgent ? ['-user_agent', source.userAgent] : []),
        ...(source.referer ? ['-headers', `Referer: ${source.referer}\r\n`] : []),
        '-i', source.url,
      ]
    : ['-i', source];

  const proc = spawn(
    FFMPEG,
    [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-threads', '1',
      ...inputArgs,
      '-vn', '-sn', '-dn',
      '-af', `volume=${VOLUME}`,
      '-ac', '2', '-ar', '48000',
      '-c:a', 'libopus', '-b:a', OPUS_BITRATE,
      '-compression_level', OPUS_COMPRESSION,
      '-application', 'audio',
      '-f', 'ogg', 'pipe:1',
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let err = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => {
    err = (err + d).slice(-500);
  });
  proc.on('error', (e) => console.error('[ffmpeg] не запустился:', e?.message || e));
  proc.on('close', (code, signal) => {
    if (code && !signal) console.error(`[ffmpeg] код ${code}: ${err.trim()}`);
  });
  proc.stdout.on('error', () => {});
  return proc;
}

function spawnOpusCopy(source) {
  const proc = spawn(
    FFMPEG,
    [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-threads', '1',
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-rw_timeout', '15000000',
      ...(source.proxy ? ['-http_proxy', source.proxy] : []),
      ...(source.userAgent ? ['-user_agent', source.userAgent] : []),
      ...(source.referer ? ['-headers', `Referer: ${source.referer}\r\n`] : []),
      '-i', source.url,
      '-vn', '-sn', '-dn',
      '-c:a', 'copy',
      '-f', 'webm', 'pipe:1',
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let err = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => {
    err = (err + d).slice(-500);
  });
  proc.on('error', (e) => console.error('[ffmpeg copy] не запустился:', e?.message || e));
  proc.on('close', (code, signal) => {
    if (code && !signal) console.error(`[ffmpeg copy] код ${code}: ${err.trim()}`);
  });
  proc.stdout.on('error', () => {});
  return proc;
}

async function createTrackResource(s, source) {
  const isStream = source && typeof source === 'object' && typeof source.url === 'string';

  // Локальный WebM/Ogg Opus играем напрямую через demuxProbe, вообще без ffmpeg.
  if (!isStream && OPUS_PASSTHROUGH && typeof source === 'string') {
    const ext = path.extname(source).toLowerCase();
    if (ext === '.webm' || ext === '.opus' || ext === '.ogg') {
      const fileStream = fs.createReadStream(source);
      try {
        const probe = await demuxProbe(fileStream);
        if (probe.type === StreamType.WebmOpus || probe.type === StreamType.OggOpus) {
          probe.stream.once('close', () => {
            if (!fileStream.destroyed) fileStream.destroy();
          });
          s.activeStream = probe.stream;
          return createAudioResource(probe.stream, { inputType: probe.type });
        }
        probe.stream.destroy();
        if (!fileStream.destroyed) fileStream.destroy();
      } catch {
        if (!fileStream.destroyed) fileStream.destroy();
      }
    }
  }

  // HTTP-стрим YouTube WebM/Opus: чистый ремукс -c:a copy без libopus (~12x меньше CPU).
  if (isStream && OPUS_PASSTHROUGH && source.opusWebm) {
    const proc = spawnOpusCopy(source);
    s.ffmpeg = proc;
    return createAudioResource(proc.stdout, { inputType: StreamType.WebmOpus });
  }

  const proc = spawnOpus(source);
  s.ffmpeg = proc;
  return createAudioResource(proc.stdout, { inputType: StreamType.OggOpus });
}

function killProc(s) {
  const p = s.ffmpeg;
  s.ffmpeg = null;
  if (p && p.exitCode === null && !p.killed) {
    try { p.kill('SIGKILL'); } catch {}
  }
  const st = s.activeStream;
  s.activeStream = null;
  if (st && !st.destroyed) {
    try { st.destroy(); } catch {}
  }
}

// Причина для чата: без переводов строк, ссылок и прочего мусора из stderr.
function brief(text) {
  const s = String(text || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return 'неизвестная причина';
  return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}

function readResolved() {
  try {
    return JSON.parse(fs.readFileSync(RESOLVED_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeResolved(data) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(RESOLVED_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

function titleCacheKey(title) {
  return coreKey(title) || norm(title);
}

function getCachedId(title) {
  const key = titleCacheKey(title);
  if (!key) return null;
  const cache = readResolved();
  return cache[key] || null;
}

function setCachedId(title, id) {
  const key = titleCacheKey(title);
  if (!key || !id) return;
  const cache = readResolved();
  cache[key] = id;
  writeResolved(cache);
}

function removeCachedId(title) {
  const key = titleCacheKey(title);
  if (!key) return;
  const cache = readResolved();
  if (cache[key]) {
    delete cache[key];
    writeResolved(cache);
  }
}

async function waitForTrackFinish(player, state) {
  if (player.state.status === AudioPlayerStatus.Idle) {
    await new Promise((r) => setTimeout(r, 150));
    if (player.state.status === AudioPlayerStatus.Idle) return;
  }

  await new Promise((resolve) => {
    let done = false;
    let sawPlaying = player.state.status === AudioPlayerStatus.Playing;

    const cleanup = () => {
      if (done) return;
      done = true;
      clearInterval(poll);
      player.off(AudioPlayerStatus.Playing, onPlaying);
      player.off(AudioPlayerStatus.Idle, onIdle);
      player.off('error', onError);
      resolve();
    };

    const onPlaying = () => {
      sawPlaying = true;
    };

    const onIdle = () => {
      // play() уже вызван, значит любой Idle относится к этому треку (в т.ч. ffmpeg упал до старта).
      cleanup();
    };

    const onError = (err) => {
      console.error('[player] ошибка аудиопотока:', err?.message || err);
      cleanup();
    };

    const poll = setInterval(() => {
      if (state.skipRequested || !state.connection) {
        cleanup();
        return;
      }
      if (sawPlaying && player.state.status === AudioPlayerStatus.Idle) {
        cleanup();
      }
    }, 2000);
    poll.unref?.();

    player.on(AudioPlayerStatus.Playing, onPlaying);
    player.on(AudioPlayerStatus.Idle, onIdle);
    player.on('error', onError);
  });
}

export class MusicManager {
  constructor() {
    this.states = new Map();
  }

  state(guildId) {
    let s = this.states.get(guildId);
    if (!s) {
      const player = createAudioPlayer({
        behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
      });
      s = {
        queue: [],
        seenKeys: new Set(),
        current: null,
        channel: null,
        voiceName: '',
        connection: null,
        player,
        loop: false,
        skipRequested: false,
        idleTimer: null,
        prefetchTimer: null,
        ffmpeg: null,
        activeStream: null,
      };
      player.on('error', (e) => {
        console.error('[audioPlayer error]', e?.message || e);
      });
      this.states.set(guildId, s);
    }
    return s;
  }

  async join(guild, voiceChannel, textChannel) {
    const s = this.state(guild.id);
    if (textChannel) s.channel = textChannel;
    if (voiceChannel?.name) s.voiceName = voiceChannel.name;

    if (s.connection && s.connection.joinConfig.channelId !== voiceChannel.id) {
      try { s.connection.destroy(); } catch {}
      s.connection = null;
    }

    if (!s.connection) {
      s.connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      s.connection.subscribe(s.player);

      s.connection.on('error', (err) => {
        console.error('[voice error]', err?.message || err);
        try { s.connection?.destroy(); } catch {}
        s.connection = null;
      });

      s.connection.on('stateChange', (_, next) => {
        if (next.status === VoiceConnectionStatus.Disconnected) {
          Promise.race([
            entersState(s.connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(s.connection, VoiceConnectionStatus.Connecting, 5_000),
          ]).catch(() => {
            try { s.connection?.destroy(); } catch {}
            s.connection = null;
          });
        } else if (next.status === VoiceConnectionStatus.Destroyed) {
          s.connection = null;
        }
      });

      try {
        await entersState(s.connection, VoiceConnectionStatus.Ready, 15_000);
      } catch {
        console.error('[voice] не дождался Ready за 15с, пробую продолжить');
      }
    }

    if (s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = null;
    }
    return s;
  }

  async play(guild, voiceChannel, textChannel, tracks) {
    const s = this.state(guild.id);
    if (textChannel) s.channel = textChannel;
    if (voiceChannel?.name) s.voiceName = voiceChannel.name;
    let added = 0;

    for (const raw of tracks || []) {
      if (!raw) continue;
      const key = trackDedupKey(raw);
      if (key && s.seenKeys.has(key)) continue;
      if (key) s.seenKeys.add(key);
      s.queue.push({
        id: raw.id || '',
        url: raw.url || '',
        title: raw.title || '',
        source: raw.source || '',
        pageUrl: raw.pageUrl || '',
        thumbnail: raw.thumbnail || '',
        directAudio: Boolean(raw.directAudio),
      });
      added += 1;
    }

    if (!added && !s.current && !s.queue.length) {
      await this.say(s, {
        embeds: [noteEmbed('Новых треков для добавления не нашлось (все уже в очереди или сыграны).')],
      });
      return;
    }

    // Подготовку первого трека запускаем параллельно с входом в голосовой канал,
    // чтобы бот не сидел в войсе молча лишние секунды.
    if (!s.loop && !s.current && s.queue.length && !s.queue[0]._prep) {
      const first = s.queue[0];
      first._prep = this.prepareTrack(s, first, { allowBeforeJoin: true }).catch((e) => ({
        source: null,
        reason: e?.message || 'ошибка подготовки трека',
      }));
    }

    await this.join(guild, voiceChannel, textChannel);
    if (!s.loop) this.start(s);
  }

  start(s) {
    if (s.loop) return;
    s.loop = true;
    this.cycle(s)
      .catch((e) => console.error('[cycle]', e))
      .finally(() => {
        s.loop = false;
        s.current = null;
        this.scheduleLeave(s);
      });
  }

  async resolveHeavy(track, id) {
    if (process.env.YTDLP_HEAVY_FALLBACK === '0') {
      return { source: null, title: track.title || '', reason: 'тяжёлый yt-dlp отключён' };
    }
    const streamed = await resolveYtDlpStream({ id, title: track.title });
    if (streamed?.source) {
      return { source: streamed.source, title: streamed.title || track.title || '', reason: null };
    }
    if (streamed?.fatalReason) {
      return { source: null, title: track.title || '', reason: streamed.fatalReason };
    }
    const res = await ensureTrackWithReason({ id, title: track.title });
    if (res.file) {
      return { source: res.file, title: res.title || track.title || '', reason: null };
    }
    return { source: null, title: track.title || '', reason: res.reason || 'ошибка скачивания' };
  }

  async prepareTrack(s, track, { allowBeforeJoin = false } = {}) {
    const aborted = () => s.skipRequested || (!allowBeforeJoin && !s.connection);

    // Прямая аудиоссылка или интернет-радио: сразу в ffmpeg без yt-dlp.
    if (track.directAudio && track.url) {
      return { source: { url: track.url }, reason: null };
    }

    // Внешний URL (SoundCloud, Bandcamp, Twitch, VK и др.): стрим через yt-dlp или кэш-загрузка.
    if (track.url && !track.id) {
      const extStream = await resolveExternalStream(track.url, { title: track.title });
      if (aborted()) return { source: null, reason: 'пропущено' };
      if (extStream?.source) {
        if (!track.title && extStream.title) track.title = extStream.title;
        return { source: extStream.source, reason: null };
      }
      const extDl = await downloadExternalTrack(track.url, { title: track.title });
      if (aborted()) return { source: null, reason: 'пропущено' };
      if (extDl.file) {
        if (!track.title && extDl.title) track.title = extDl.title;
        return { source: extDl.file, reason: null };
      }
      const reason = extDl.reason || 'не удалось загрузить аудио по ссылке';
      console.warn(`[track skip] "${track.title || track.url}" — причина: ${reason}`);
      return { source: null, reason };
    }

    const triedIds = new Set();
    const label = track.title || track.id || 'без названия';
    let attempts = 0;
    let lastReason = 'не удалось подготовить трек';
    let fallbackId = null;
    let fallbackTitle = track.title || '';

    const tryFast = async (id, candTitle = '') => {
      attempts += 1;
      triedIds.add(id);
      const fast = await resolveDirectStream({ id, title: track.title || candTitle });
      if (fast?.source) {
        track.id = id;
        if (!track.title && (fast.title || candTitle)) track.title = fast.title || candTitle;
        if (track.title) setCachedId(track.title, id);
        return { source: fast.source, reason: null };
      }
      if (fast?.fatalReason) {
        lastReason = fast.fatalReason;
      } else if (!fallbackId) {
        fallbackId = id;
        if (!fallbackTitle && candTitle) fallbackTitle = candTitle;
      }
      return null;
    };

    const initialId = track.id || getCachedId(track.title);
    if (initialId) {
      const ok = await tryFast(initialId);
      if (ok) return ok;
      // Не сбрасываем кэш ID в resolved.json просто потому что прямой InnerTube выключен (например, с прокси).
      if (!track.id && isDirectStreamActive()) removeCachedId(track.title);
    }

    if (aborted()) {
      return { source: null, reason: 'пропущено' };
    }

    // Если прямой InnerTube выключен и ID уже известен (из ссылки/resolved.json), не тратим 3-5с на лишний ytsearch3.
    const needSearch = !fallbackId || isDirectStreamActive();
    if (needSearch && attempts < MAX_ATTEMPTS_PER_TRACK && track.title) {
      const candidates = await searchCandidates(track.title, { limit: 3 });
      for (const cand of candidates) {
        if (aborted()) return { source: null, reason: 'пропущено' };
        if (attempts >= MAX_ATTEMPTS_PER_TRACK) break;
        if (!cand?.id || triedIds.has(cand.id)) continue;

        const ok = await tryFast(cand.id, cand.title);
        if (ok) return ok;
      }
    }

    if (attempts < MAX_ATTEMPTS_PER_TRACK && track.title && isDirectStreamActive()) {
      const base = coreKey(track.title) || track.title;
      const lyricsQuery = `${base} lyrics`.trim();
      const altCandidates = await searchCandidates(lyricsQuery, { limit: 2 });
      for (const cand of altCandidates) {
        if (aborted()) return { source: null, reason: 'пропущено' };
        if (attempts >= MAX_ATTEMPTS_PER_TRACK) break;
        if (!cand?.id || triedIds.has(cand.id)) continue;

        const ok = await tryFast(cand.id, cand.title);
        if (ok) return ok;
      }
    }

    // Тяжёлый yt-dlp запускаем максимум один раз на трек и только если быстрый InnerTube не справился.
    if (fallbackId && !aborted()) {
      const heavy = await this.resolveHeavy({ title: track.title || fallbackTitle }, fallbackId);
      if (heavy.source) {
        track.id = fallbackId;
        if (!track.title && (heavy.title || fallbackTitle)) track.title = heavy.title || fallbackTitle;
        if (track.title) setCachedId(track.title, fallbackId);
        return { source: heavy.source, reason: null };
      }
      if (!track.id && fallbackId === initialId) removeCachedId(track.title);
      lastReason = heavy.reason || lastReason;
    }

    console.warn(`[track skip] "${label}" — попыток: ${attempts}/${MAX_ATTEMPTS_PER_TRACK}, причина: ${lastReason}`);
    return { source: null, reason: lastReason };
  }

  async cycle(s) {
    while (s.queue.length) {
      if (s.skipRequested) {
        s.skipRequested = false;
        continue;
      }
      if (!s.connection) break;

      const track = s.queue.shift();
      const prep = track._prep;
      delete track._prep;
      const { source, reason } = prep ? await prep : await this.prepareTrack(s, track);

      if (s.skipRequested) {
        s.skipRequested = false;
        continue;
      }
      if (!s.connection) break;

      if (!source) {
        await this.say(s, {
          embeds: [
            noteEmbed(
              `⏭ Скипнул **${track.title || track.id || track.url}**: ${brief(reason)}.\nВ очереди еще ${pluralTracks(s.queue.length)}.`,
              COLORS.warn,
            ),
          ],
        });
        continue;
      }

      s.current = track;
      let resource;
      try {
        resource = await createTrackResource(s, source);
      } catch (e) {
        killProc(s);
        s.current = null;
        await this.say(s, {
          embeds: [
            noteEmbed(
              `⏭ Скипнул **${track.title || track.id || track.url}**: ошибка аудиопотока (${brief(e?.message || e)}).`,
              COLORS.warn,
            ),
          ],
        });
        continue;
      }

      s.player.play(resource);
      this.schedulePrefetch(s);
      await this.say(s, {
        embeds: [nowPlayingEmbed(track, s.queue.length, s.voiceName)],
      });

      await waitForTrackFinish(s.player, s);
      this.clearPrefetch(s);
      killProc(s);
      s.current = null;
    }

    s.current = null;
    s.seenKeys.clear();
    if (s.connection) {
      await this.say(s, {
        embeds: [noteEmbed('⏹ Очередь закончилась.')],
      });
    }
  }

  async say(s, payload) {
    try {
      if (s.channel?.isTextBased()) await s.channel.send(payload);
    } catch {}
  }

  skip(guildId) {
    const s = this.states.get(guildId);
    if (!s) return false;
    s.skipRequested = true;
    if (s.player.state.status !== AudioPlayerStatus.Idle) {
      s.player.stop(true);
    }
    return true;
  }

  shuffle(guildId) {
    const s = this.states.get(guildId);
    if (!s || (!s.current && !s.queue.length)) {
      return { status: 'empty', count: 0, preview: [] };
    }
    if (s.queue.length < 2) {
      return { status: 'too_short', count: s.queue.length, preview: [...s.queue] };
    }
    const shuffled = shuffleTracks(s.queue);
    s.queue.splice(0, s.queue.length, ...shuffled);
    if (s.current) this.schedulePrefetch(s);
    return { status: 'shuffled', count: s.queue.length, preview: s.queue.slice(0, 5) };
  }

  clearPrefetch(s) {
    if (s.prefetchTimer) {
      clearTimeout(s.prefetchTimer);
      s.prefetchTimer = null;
    }
  }

  schedulePrefetch(s) {
    this.clearPrefetch(s);
    // При активном прямом стриме следующий трек и так стартует за ~1с: не грузим CPU фоновым yt-dlp.
    if (isDirectStreamActive()) return;
    const next = s.queue[0];
    if (!next || next.directAudio || (next.url && !next.id)) return;
    const id = next.id || getCachedId(next.title);
    if (!id) return;
    s.prefetchTimer = setTimeout(() => {
      s.prefetchTimer = null;
      if (!s.connection || !s.current || s.queue[0] !== next) return;
      ensureTrackWithReason({ id, title: next.title }).catch(() => {});
    }, 300);
    s.prefetchTimer.unref?.();
  }

  stop(guildId) {
    const s = this.states.get(guildId);
    if (!s) return false;
    this.clearPrefetch(s);
    s.queue.length = 0;
    s.seenKeys.clear();
    s.current = null;
    s.skipRequested = false;
    try { s.player.stop(true); } catch {}
    killProc(s);
    try { s.connection?.destroy(); } catch {}
    s.connection = null;
    this.scheduleLeave(s, 0);
    return true;
  }

  describeQueue(guildId) {
    const s = this.states.get(guildId);
    if (!s || (!s.current && !s.queue.length)) {
      return { content: '', embeds: [noteEmbed('Очередь пустая.')] };
    }
    const embed = new EmbedBuilder().setColor(COLORS.queue).setTitle('Очередь воспроизведения');
    const lines = [];
    if (s.current) {
      lines.push(`**Сейчас играет:**\n▶ ${trackLink(s.current)}`);
    }
    if (s.queue.length) {
      const upcoming = s.queue
        .slice(0, 10)
        .map((t, i) => `\`${i + 1}.\` ${t.title || t.id || t.url}`)
        .join('\n');
      lines.push(`**Дальше (${pluralTracks(s.queue.length)}):**\n${upcoming}`);
      if (s.queue.length > 10) lines.push(`*…и ещё ${pluralTracks(s.queue.length - 10)}*`);
    }
    embed.setDescription(lines.join('\n\n'));
    if (s.voiceName) embed.setFooter({ text: `Канал: ${s.voiceName}` });
    return { content: '', embeds: [embed] };
  }

  scheduleLeave(s, ms = IDLE_LEAVE_MS) {
    if (s.idleTimer) clearTimeout(s.idleTimer);
    if (ms <= 0) {
      try { s.connection?.destroy(); } catch {}
      s.connection = null;
      return;
    }
    s.idleTimer = setTimeout(() => {
      if (s.loop || s.current) return;
      try { s.connection?.destroy(); } catch {}
      s.connection = null;
      this.say(s, { embeds: [noteEmbed('Тишина, вышел из канала.')] });
    }, ms);
    s.idleTimer.unref?.();
  }
}
