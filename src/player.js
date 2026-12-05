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
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { ensureTrackWithReason, isDirectStreamActive, resolveDirectStream, resolveYtDlpStream, searchCandidates } from './ytdlp.js';
import { coreKey, norm, trackDedupKey } from './history.js';

if (ffmpegPath) process.env.FFMPEG_PATH = ffmpegPath;
const FFMPEG = ffmpegPath && fs.existsSync(ffmpegPath) ? ffmpegPath : 'ffmpeg';

const DATA_DIR = path.resolve('data');
const RESOLVED_FILE = path.join(DATA_DIR, 'resolved.json');

const VOLUME = Math.min(1, Math.max(0.05, Number(process.env.VOLUME || 0.8)));
const IDLE_LEAVE_MS = Number(process.env.IDLE_LEAVE_MIN || 5) * 60_000;
const MAX_ATTEMPTS_PER_TRACK = 3;
const OPUS_BITRATE = process.env.OPUS_BITRATE || '96k';
const OPUS_COMPRESSION = process.env.OPUS_COMPRESSION || '0';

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
  const title = track?.title || track?.id || 'без названия';
  const id = track?.id;
  return id && /^[A-Za-z0-9_-]{11}$/.test(id)
    ? `[**${title}**](https://youtu.be/${id})`
    : `**${title}**`;
}

function nowPlayingEmbed(track, queueLen, voiceName) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.playing)
    .setAuthor({ name: '▶ Сейчас играет' })
    .setDescription(trackLink(track));
  if (track?.id && /^[A-Za-z0-9_-]{11}$/.test(track.id)) {
    embed.setThumbnail(`https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`);
  }
  const left = queueLen ? `В очереди: ${pluralTracks(queueLen)}` : 'Последний трек в очереди';
  embed.setFooter({ text: voiceName ? `${left} · ${voiceName}` : left });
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
        ...(source.userAgent ? ['-user_agent', source.userAgent] : []),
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

function killProc(s) {
  const p = s.ffmpeg;
  s.ffmpeg = null;
  if (p && p.exitCode === null && !p.killed) {
    try { p.kill('SIGKILL'); } catch {}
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
    }, 500);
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
    const s = await this.join(guild, voiceChannel, textChannel);
    let added = 0;

    for (const raw of tracks || []) {
      if (!raw) continue;
      const key = trackDedupKey(raw);
      if (key && s.seenKeys.has(key)) continue;
      if (key) s.seenKeys.add(key);
      s.queue.push({ id: raw.id || '', title: raw.title || '' });
      added += 1;
    }

    if (!added && !s.current && !s.queue.length) {
      await this.say(s, {
        embeds: [noteEmbed('Новых треков для добавления не нашлось (все уже в очереди или сыграны).')],
      });
      return;
    }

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

  async resolvePlayable(track, id) {
    const fast = await resolveDirectStream({ id, title: track.title });
    if (fast?.source) {
      return { source: fast.source, title: fast.title || track.title || '', reason: null, fast: Boolean(fast.fast) };
    }
    if (fast?.fatalReason) {
      return { source: null, title: track.title || '', reason: fast.fatalReason, fast: false };
    }
    const streamed = await resolveYtDlpStream({ id, title: track.title });
    if (streamed?.source) {
      return { source: streamed.source, title: streamed.title || track.title || '', reason: null, fast: false };
    }
    if (streamed?.fatalReason) {
      return { source: null, title: track.title || '', reason: streamed.fatalReason, fast: false };
    }
    const res = await ensureTrackWithReason({ id, title: track.title });
    if (res.file) {
      return { source: res.file, title: res.title || track.title || '', reason: null, fast: false };
    }
    return { source: null, title: track.title || '', reason: res.reason || 'ошибка скачивания', fast: false };
  }

  async prepareTrack(s, track) {
    const triedIds = new Set();
    const label = track.title || track.id || 'без названия';
    let attempts = 0;
    let lastReason = 'не удалось подготовить трек';

    const initialId = track.id || getCachedId(track.title);
    if (initialId) {
      attempts += 1;
      triedIds.add(initialId);
      const res = await this.resolvePlayable(track, initialId);
      if (res.source) {
        track.id = initialId;
        if (!track.title && res.title) track.title = res.title;
        if (track.title) setCachedId(track.title, initialId);
        return { source: res.source, reason: null };
      }
      lastReason = res.reason;
      if (!track.id) removeCachedId(track.title);
    }

    if (s.skipRequested || !s.connection) {
      return { source: null, reason: 'пропущено' };
    }

    if (attempts < MAX_ATTEMPTS_PER_TRACK && track.title) {
      const candidates = await searchCandidates(track.title, { limit: 3 });
      for (const cand of candidates) {
        if (s.skipRequested || !s.connection) return { source: null, reason: 'пропущено' };
        if (attempts >= MAX_ATTEMPTS_PER_TRACK) break;
        if (!cand?.id || triedIds.has(cand.id)) continue;

        attempts += 1;
        triedIds.add(cand.id);
        const res = await this.resolvePlayable({ title: track.title || cand.title }, cand.id);
        if (res.source) {
          track.id = cand.id;
          if (!track.title && (res.title || cand.title)) track.title = res.title || cand.title;
          if (track.title) setCachedId(track.title, cand.id);
          return { source: res.source, reason: null };
        }
        lastReason = res.reason;
      }
    }

    if (attempts < MAX_ATTEMPTS_PER_TRACK && track.title) {
      const base = coreKey(track.title) || track.title;
      const lyricsQuery = `${base} lyrics`.trim();
      const altCandidates = await searchCandidates(lyricsQuery, { limit: 2 });
      for (const cand of altCandidates) {
        if (s.skipRequested || !s.connection) return { source: null, reason: 'пропущено' };
        if (attempts >= MAX_ATTEMPTS_PER_TRACK) break;
        if (!cand?.id || triedIds.has(cand.id)) continue;

        attempts += 1;
        triedIds.add(cand.id);
        const res = await this.resolvePlayable({ title: track.title || cand.title }, cand.id);
        if (res.source) {
          track.id = cand.id;
          if (track.title) setCachedId(track.title, cand.id);
          return { source: res.source, reason: null };
        }
        lastReason = res.reason;
      }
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
      const { source, reason } = await this.prepareTrack(s, track);

      if (s.skipRequested) {
        s.skipRequested = false;
        continue;
      }
      if (!s.connection) break;

      if (!source) {
        await this.say(s, {
          embeds: [
            noteEmbed(
              `⏭ Скипнул **${track.title || track.id}**: ${brief(reason)}.\nВ очереди еще ${pluralTracks(s.queue.length)}.`,
              COLORS.warn,
            ),
          ],
        });
        continue;
      }

      s.current = track;
      let resource;
      try {
        const proc = spawnOpus(source);
        s.ffmpeg = proc;
        resource = createAudioResource(proc.stdout, { inputType: StreamType.OggOpus });
      } catch (e) {
        killProc(s);
        s.current = null;
        await this.say(s, {
          embeds: [
            noteEmbed(
              `⏭ Скипнул **${track.title || track.id}**: ошибка аудиопотока (${brief(e?.message || e)}).`,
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
    if (!next) return;
    const id = next.id || getCachedId(next.title);
    if (!id) return;
    s.prefetchTimer = setTimeout(() => {
      s.prefetchTimer = null;
      if (!s.connection || !s.current || s.queue[0] !== next) return;
      ensureTrackWithReason({ id, title: next.title }).catch(() => {});
    }, 2000);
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
        .map((t, i) => `\`${i + 1}.\` ${t.title || t.id}`)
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
