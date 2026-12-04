import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
export const CACHE_DIR = path.resolve(process.env.CACHE_DIR || 'data/cache');

const UA = '--user-agent';
const CLIENTS = (process.env.YTDLP_CLIENTS || 'tv_embedded,android_vr,web_safari')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const SEARCH_TIMEOUT_MS = Number(process.env.YTDLP_SEARCH_TIMEOUT_MS || 18000);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.YTDLP_DOWNLOAD_TIMEOUT_MS || 45000);
const CLIENT_COOLDOWN_MS = Number(process.env.YTDLP_CLIENT_COOLDOWN_MS || 120000);

const inFlight = new Map();
const clientCooldownUntil = new Map();
let lastSearchError = null;

// Почему последний поиск вернул пусто: null — реально ничего не нашлось.
export function lastSearchReason() {
  return lastSearchError;
}

const short = (s) => String(s || '').trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 300);

function isAgeRestricted(text) {
  return /sign in to confirm your age|age-restricted|confirm your age/i.test(String(text || ''));
}

function isBotCheck(text) {
  const s = String(text || '');
  return /sign in to confirm you.?re not a bot/i.test(s) || (/confirm you/i.test(s) && /not a bot/i.test(s)) || /not a bot\b/i.test(s);
}

// Короткая понятная причина вместо сырого stderr. Полный текст всегда идёт в console.error.
export function classifyYtDlpError(text, code) {
  const s = String(text || '');
  if (isAgeRestricted(s)) return 'возрастной фильтр YouTube, нужны cookies';
  if (isBotCheck(s)) return "YouTube просит подтвердить, что не бот: нужны cookies (YTDLP_COOKIES)";
  if (/http error 429|too many requests/i.test(s)) return 'YouTube временно режет запросы (429)';
  if (/http error 403|403 forbidden/i.test(s)) return 'YouTube отдал 403 (блокировка IP или нужен прокси)';
  if (/unable to resolve host|getaddrinfo|econnrefused|connection refused|errno 111|network is unreachable|tunnel connection failed|unable to connect to proxy|proxy|etimedout|timed out/i.test(s)) {
    return 'нет связи с YouTube (проверь прокси)';
  }
  if (/requested format|which is not available|format is not available/i.test(s)) return 'нужный аудиоформат недоступен';
  if (/video unavailable|this video is unavailable|private video|removed by the uploader|does not exist/i.test(s)) {
    return 'видео недоступно или удалено';
  }
  if (/enoent|no such file/i.test(s)) return 'yt-dlp не найден (проверь YTDLP_PATH)';
  if (/unsupported url|is not a valid url/i.test(s)) return 'ссылка не похожа на YouTube';
  if (!s.trim()) return 'yt-dlp завершился без вывода';
  return `ошибка yt-dlp (код ${code})`;
}

function isClientCoolingDown(clientKey) {
  const until = clientCooldownUntil.get(clientKey) || 0;
  if (Date.now() < until) return true;
  if (until) clientCooldownUntil.delete(clientKey);
  return false;
}

function markClientCooldown(clientKey, reason) {
  if (!clientKey) return;
  clientCooldownUntil.set(clientKey, Date.now() + CLIENT_COOLDOWN_MS);
  console.warn(`[ytdlp] клиент "${clientKey}" на паузе ${Math.round(CLIENT_COOLDOWN_MS / 1000)}с (${reason})`);
}

function extraArgs() {
  const args = [
    '--no-warnings',
    '--no-progress',
    '--no-playlist',
    '--retries', '1',
    '--socket-timeout', '10',
  ];
  if (process.env.YTDLP_USER_AGENT) args.push(UA, process.env.YTDLP_USER_AGENT);
  if (process.env.YTDLP_PROXY) args.push('--proxy', process.env.YTDLP_PROXY);
  if (process.env.YTDLP_COOKIES && fs.existsSync(process.env.YTDLP_COOKIES)) {
    args.push('--cookies', process.env.YTDLP_COOKIES);
  } else if (process.env.YTDLP_BROWSER_COOKIES) {
    args.push('--cookies-from-browser', process.env.YTDLP_BROWSER_COOKIES);
  }
  if (process.env.YTDLP_EXTRA_ARGS) {
    args.push(...process.env.YTDLP_EXTRA_ARGS.split(' ').filter(Boolean));
  }
  return args;
}

const clientArgs = (client) => (client ? ['--extractor-args', `youtube:player_client=${client}`] : []);

export function run(args, { timeout = DOWNLOAD_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(YTDLP, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, out: '', err: String(e), timedOut: false });
      return;
    }

    let out = '';
    let err = '';
    let timedOut = false;
    let settled = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      err += `\n[timeout:${timeout}ms]`;
      try { child.kill('SIGKILL'); } catch {}
      setTimeout(() => finish(child.exitCode ?? -1), 250).unref?.();
    }, timeout);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      if (out.length > 16000) out = out.slice(-16000);
    });
    child.stderr.on('data', (d) => {
      err += d;
      if (err.length > 8000) err = err.slice(-8000);
    });
    child.on('error', (e) => {
      err += `\n${String(e)}`;
      finish(-1);
    });
    child.on('close', (code) => {
      finish(code ?? -1);
    });
  });
}

export function videoId(url) {
  const m = String(url || '').match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/,
  );
  return m ? m[1] : null;
}

function candidateClients() {
  const list = CLIENTS.length ? CLIENTS : ['tv_embedded', 'android_vr', 'web_safari'];
  const active = list.filter((c) => !isClientCoolingDown(c));
  return active.length ? active : [list[0]];
}

export async function searchCandidates(query, { limit = 3 } = {}) {
  lastSearchError = null;
  const direct = videoId(query);
  if (direct) {
    const t = await trackFromUrl(`https://www.youtube.com/watch?v=${direct}`);
    return [t || { id: direct, title: query }];
  }

  const clients = candidateClients();
  let lastReason = 'пустой ответ';

  for (const client of clients) {
    const t0 = Date.now();
    const { code, out, err, timedOut } = await run([
      ...extraArgs(),
      ...clientArgs(client),
      '--flat-playlist',
      '--print', '%(id)s\t%(title)s',
      `ytsearch${limit}:${query}`,
    ], { timeout: SEARCH_TIMEOUT_MS });

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

    if (timedOut) {
      lastReason = `таймаут ${elapsed}с`;
      markClientCooldown(client, lastReason);
      console.error(`[search "${query}" via ${client}] ${lastReason}`);
      continue;
    }
    if (code !== 0) {
      lastReason = classifyYtDlpError(err, code);
      console.error(`[search "${query}" via ${client}] ${short(err)} (${elapsed}с)`);
      if (/unable to resolve host|proxy|403|429|requested format is not available/i.test(err)) {
        markClientCooldown(client, `ошибка поиска (${code})`);
      }
      if (isBotCheck(err)) markClientCooldown(client, 'проверка на бота при поиске');
      continue;
    }

    const items = [];
    const seen = new Set();
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.includes('\t')) continue;
      const idx = line.indexOf('\t');
      const id = line.slice(0, idx).trim();
      const title = line.slice(idx + 1).trim();
      if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      items.push({ id, title });
    }
    if (items.length) return items;
    lastReason = 'нет валидных ID в выдаче';
  }

  console.error(`[search "${query}"] не нашёл (${lastReason})`);
  lastSearchError = lastReason;
  return [];
}

export async function searchTrack(query) {
  const { track } = await searchTrackDetailed(query);
  return track;
}

export async function searchTrackDetailed(query) {
  const list = await searchCandidates(query, { limit: 1 });
  if (list[0]) return { track: list[0], reason: null };
  return { track: null, reason: lastSearchError };
}

export async function trackFromUrl(url) {
  const id = videoId(url);
  if (!id) return null;

  for (const client of candidateClients()) {
    const { code, out, err, timedOut } = await run([
      ...extraArgs(),
      ...clientArgs(client),
      '--skip-download',
      '--print', '%(id)s\t%(title)s\t%(duration)s',
      url,
    ], { timeout: SEARCH_TIMEOUT_MS });

    if (timedOut) {
      markClientCooldown(client, 'таймаут trackFromUrl');
      continue;
    }
    if (code !== 0) {
      if (isAgeRestricted(err)) {
        console.warn(`[meta ${id} via ${client}] возрастное ограничение`);
      }
      continue;
    }

    const line = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith(id));
    if (!line) continue;
    const [, title, dur] = line.split('\t');
    return { id, title: title || '', duration: Number(dur) || 0 };
  }
  return { id, title: '' };
}

function findCached(id) {
  if (!fs.existsSync(CACHE_DIR)) return null;
  const f = fs.readdirSync(CACHE_DIR).find(
    (n) => n.startsWith(`${id}.`) && !n.endsWith('.part') && !n.endsWith('.json') && !n.endsWith('.ytdl'),
  );
  return f ? path.join(CACHE_DIR, f) : null;
}

function cleanupPartFiles(id) {
  if (!fs.existsSync(CACHE_DIR)) return;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    if (f.startsWith(`${id}.`) && (f.endsWith('.part') || f.endsWith('.ytdl'))) {
      try { fs.unlinkSync(path.join(CACHE_DIR, f)); } catch {}
    }
  }
}

export async function ensureTrackWithReason(track) {
  const id = track?.id;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
    return { file: null, reason: 'некорректный YouTube ID' };
  }

  const cached = findCached(id);
  if (cached && fs.existsSync(cached) && fs.statSync(cached).size > 0) {
    return { file: cached, reason: null };
  }

  if (inFlight.has(id)) return inFlight.get(id);

  const job = (async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    let lastReason = 'не удалось скачать';
    let sawAgeBlock = false;
    let sawBotCheck = false;
    let sawTimeout = false;

    for (const client of candidateClients()) {
      const t0 = Date.now();
      const { code, err, timedOut } = await run([
        ...extraArgs(),
        ...clientArgs(client),
        '-f', 'bestaudio[ext=webm]/bestaudio/best',
        '-o', path.join(CACHE_DIR, '%(id)s.%(ext)s'),
        `https://www.youtube.com/watch?v=${id}`,
      ], { timeout: DOWNLOAD_TIMEOUT_MS });

      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      const file = findCached(id);

      if (code === 0 && file && fs.existsSync(file) && fs.statSync(file).size > 0) {
        cleanupPartFiles(id);
        if (track.title) {
          try {
            fs.writeFileSync(
              path.join(CACHE_DIR, `${id}.json`),
              JSON.stringify({ id, title: track.title }),
              'utf8',
            );
          } catch {}
        }
        return { file, reason: null };
      }

      cleanupPartFiles(id);
      if (timedOut) {
        sawTimeout = true;
        lastReason = `таймаут скачивания (${elapsed}с)`;
        markClientCooldown(client, lastReason);
      } else {
        lastReason = classifyYtDlpError(err, code);
        if (isAgeRestricted(err)) sawAgeBlock = true;
        if (isBotCheck(err)) sawBotCheck = true;
      }

      console.error(`[download ${id} via ${client}] ${short(err) || 'без вывода'} || код ${code} (${elapsed}с)`);
    }

    const summary = sawBotCheck
      ? 'YouTube требует cookies (проверка на бота)'
      : sawAgeBlock
        ? 'возрастной фильтр YouTube, нужны cookies'
        : sawTimeout
          ? 'таймаут yt-dlp'
          : lastReason;

    console.error(`[download ${id}] провал после всех клиентов: ${summary}`);
    return { file: null, reason: summary };
  })().finally(() => inFlight.delete(id));

  inFlight.set(id, job);
  return job;
}

export async function ensureTrack(track) {
  const res = await ensureTrackWithReason(track);
  return res.file;
}

export function cacheStats() {
  if (!fs.existsSync(CACHE_DIR)) return { files: 0, mb: 0 };
  const files = fs.readdirSync(CACHE_DIR).filter(
    (n) => !n.endsWith('.json') && !n.endsWith('.part') && !n.endsWith('.ytdl'),
  );
  let bytes = 0;
  for (const f of files) {
    try { bytes += fs.statSync(path.join(CACHE_DIR, f)).size; } catch {}
  }
  return { files: files.length, mb: Math.round(bytes / 1048576) };
}
