import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BUNDLED_DIR = path.resolve(process.env.YTDLP_DIR || 'bin');
const releaseUrl = (asset) => `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;

// Сначала лёгкий zipapp (3 МБ, нужен python3), если python нет, то самодостаточная сборка.
function releaseAssets() {
  if (process.platform === 'win32') return ['yt-dlp.exe'];
  if (process.platform === 'darwin') return ['yt-dlp_macos'];
  return ['yt-dlp', process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux'];
}

const binaryName = () => (process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

const COOKIES_FILE = path.resolve(process.env.YTDLP_COOKIES_FILE || 'data/cookies.txt');

// Панели хостинга не дают заливать файлы, поэтому куки можно передать строкой:
// YTDLP_COOKIES_B64 (base64 от cookies.txt) или YTDLP_COOKIES_TEXT (как есть, \n = перевод строки).
function prepareCookies() {
  const b64 = process.env.YTDLP_COOKIES_B64;
  const text = process.env.YTDLP_COOKIES_TEXT;
  if (!b64 && !text) return null;
  try {
    const raw = b64
      ? Buffer.from(String(b64).trim(), 'base64').toString('utf8')
      : String(text).replace(/\\n/g, '\n');
    if (!raw.trim()) return null;
    fs.mkdirSync(path.dirname(COOKIES_FILE), { recursive: true });
    const prev = fs.existsSync(COOKIES_FILE) ? fs.readFileSync(COOKIES_FILE, 'utf8') : null;
    if (prev !== raw) fs.writeFileSync(COOKIES_FILE, raw, 'utf8');
    process.env.YTDLP_COOKIES = COOKIES_FILE;
    if (!globalThis.__cookiesLogged) {
      globalThis.__cookiesLogged = true;
      console.log(`[ytdlp] куки из окружения разложены в ${COOKIES_FILE}`);
    }
    return COOKIES_FILE;
  } catch (e) {
    console.error('[ytdlp] не смог разобрать куки из окружения:', e?.message || e);
    return null;
  }
}

prepareCookies();

let binaryPromise = null;
let binaryInfo = { path: null, version: null, source: null };

function probeBinary(cmd, args = ['--version']) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(null);
    }, 25000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { out += d; });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      const version = out.trim().split(/\r?\n/)[0] || null;
      finish(code === 0 && version ? version : null);
    });
  });
}

async function downloadBinary(dest, url, minBytes = 1_000_000) {
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
  } catch {}
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < minBytes) throw new Error(`подозрительно маленький файл (${buf.length} байт)`);
  fs.writeFileSync(dest, buf);
  if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
  return dest;
}

// Ищем yt-dlp: env -> bin/ -> PATH -> скачивание бинарника в bin/.
// Кэшируем результат, чтобы не проверять на каждый трек.
export function resolveYtDlp(force = false) {
  if (binaryPromise && !force) return binaryPromise;
  binaryPromise = (async () => {
    const attempts = [];

    const fromEnv = process.env.YTDLP_PATH;
    if (fromEnv) {
      if (fs.existsSync(fromEnv)) {
        const version = await probeBinary(fromEnv);
        if (version) {
          binaryInfo = { path: fromEnv, version, source: 'YTDLP_PATH' };
          return binaryInfo;
        }
        attempts.push(`${fromEnv} не запускается`);
      } else {
        attempts.push(`YTDLP_PATH=${fromEnv} не существует`);
      }
    }

    const local = path.join(BUNDLED_DIR, binaryName());
    if (fs.existsSync(local)) {
      const version = await probeBinary(local);
      if (version) {
        binaryInfo = { path: local, version, source: 'bin/' };
        return binaryInfo;
      }
      attempts.push(`${local} не запускается`);
    }

    const fromPath = await probeBinary(binaryName());
    if (fromPath) {
      binaryInfo = { path: binaryName(), version: fromPath, source: 'PATH' };
      return binaryInfo;
    }
    attempts.push('в PATH нет yt-dlp');

    if (process.env.YTDLP_DOWNLOAD !== '0') {
      for (const asset of releaseAssets()) {
        try {
          console.log(`[ytdlp] скачиваю ${asset} в ${local}...`);
          await downloadBinary(local, releaseUrl(asset));
          const version = await probeBinary(local);
          if (version) {
            binaryInfo = { path: local, version, source: `скачан ${asset}` };
            console.log(`[ytdlp] скачал ${version} в ${local}`);
            return binaryInfo;
          }
          attempts.push(`${asset} не запускается`);
        } catch (e) {
          attempts.push(`${asset}: скачать не вышло: ${e?.message || e}`);
        }
        try { fs.unlinkSync(local); } catch {}
      }
    }

    console.error(`[ytdlp] yt-dlp не найден: ${attempts.join('; ')}`);
    console.error('[ytdlp] поставь yt-dlp на хост (pip install -U yt-dlp или в /usr/local/bin) либо задай YTDLP_PATH');
    binaryInfo = { path: null, version: null, source: null };
    return binaryInfo;
  })();

  return binaryPromise;
}

export async function ytDlpInfo() {
  return resolveYtDlp();
}

export function ytDlpQuickInfo() {
  if (binaryInfo.path) return binaryInfo;
  const fromEnv = process.env.YTDLP_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) {
    return { path: fromEnv, version: 'lazy', source: 'YTDLP_PATH' };
  }
  const local = path.join(BUNDLED_DIR, binaryName());
  if (fs.existsSync(local)) {
    return { path: local, version: 'lazy', source: 'bin/' };
  }
  return { path: null, version: null, source: null };
}

const qjsName = () => (process.platform === 'win32' ? 'qjs.exe' : 'qjs');

function qjsReleaseAsset() {
  if (process.platform === 'linux') {
    if (process.arch === 'x64') return 'qjs-linux-x86_64';
    if (process.arch === 'arm64') return 'qjs-linux-aarch64';
  }
  if (process.platform === 'win32' && process.arch === 'x64') return 'qjs-windows-x86_64.exe';
  return null;
}

async function probeQjs(cmd) {
  return (await probeBinary(cmd, ['--version'])) || (await probeBinary(cmd, ['-e', 'print("ok")']));
}

let jsRuntimePromise = null;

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

// На контейнере >= 400 МБ используем Node.js (V8 с JIT): он решает n-challenge за 2-4с,
// тогда как QuickJS без JIT на 35% CPU молотит player.js >45с и умирает по таймауту.
// QuickJS оставляем только для совсем тесных контейнеров (< 400 МБ), где V8 ловит OOM.
export function resolveJsRuntime(force = false) {
  if (jsRuntimePromise && !force) return jsRuntimePromise;
  jsRuntimePromise = (async () => {
    const manual = process.env.YTDLP_JS_RUNTIMES;
    if (manual) {
      return manual === 'none'
        ? { arg: null, label: 'выключен (YTDLP_JS_RUNTIMES=none)' }
        : { arg: manual, label: `${manual} (YTDLP_JS_RUNTIMES)` };
    }

    const limitMb = memLimitMb();
    if (limitMb >= 400) {
      return { arg: `node:${process.execPath}`, label: `node (${process.execPath}, RAM ${limitMb} МБ)` };
    }

    const local = path.join(BUNDLED_DIR, qjsName());
    if (fs.existsSync(local) && (await probeQjs(local))) {
      return { arg: `quickjs:${local}`, label: `quickjs (bin/: ${local})` };
    }

    if (await probeQjs(qjsName())) {
      return { arg: 'quickjs', label: 'quickjs (PATH)' };
    }

    const asset = qjsReleaseAsset();
    if (process.env.YTDLP_DOWNLOAD !== '0' && asset) {
      const url = `https://github.com/quickjs-ng/quickjs/releases/latest/download/${asset}`;
      try {
        console.log(`[ytdlp] скачиваю ${asset} в ${local}...`);
        await downloadBinary(local, url, 200_000);
        const ver = await probeQjs(local);
        if (ver) {
          console.log(`[ytdlp] скачал QuickJS (${ver}) в ${local}`);
          return { arg: `quickjs:${local}`, label: `quickjs (скачан: ${local})` };
        }
      } catch (e) {
        console.warn(`[ytdlp] не смог скачать QuickJS (${e?.message || e}), откатываюсь на node`);
      }
      try { fs.unlinkSync(local); } catch {}
    }

    return { arg: `node:${process.execPath}`, label: `node (${process.execPath})` };
  })();
  return jsRuntimePromise;
}

export async function jsRuntimeInfo() {
  return resolveJsRuntime();
}
export const CACHE_DIR = path.resolve(process.env.CACHE_DIR || 'data/cache');
// Диск на хостинге маленький: держим кэш в пределах CACHE_MAX_MB, длинные миксы не качаем.
const CACHE_MAX_MB = Number(process.env.CACHE_MAX_MB || 200);
const MAX_FILE_MB = Number(process.env.YTDLP_MAX_FILE_MB || 40);

const UA = '--user-agent';
// 'default' = не навязывать player_client, пусть yt-dlp выбирает сам (android_vr без PO-токена режет форматы).
const CLIENTS = (process.env.YTDLP_CLIENTS || 'default')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const SEARCH_TIMEOUT_MS = Number(process.env.YTDLP_SEARCH_TIMEOUT_MS || 18000);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.YTDLP_DOWNLOAD_TIMEOUT_MS || 45000);
const CLIENT_COOLDOWN_MS = Number(process.env.YTDLP_CLIENT_COOLDOWN_MS || 120000);

// Запасной источник: если YouTube не отдал аудио, ищем тот же запрос в SoundCloud.
// YTDLP_SOUNDCLOUD=0 выключает. Длинные миксы (> SC_MAX_DURATION_S) отсекаем.
const SOUNDCLOUD_FALLBACK = process.env.YTDLP_SOUNDCLOUD !== '0';
const SC_MAX_DURATION_S = Number(process.env.YTDLP_SC_MAX_DURATION_S || 900);
const SC_MISS_TTL_MS = Number(process.env.YTDLP_SC_MISS_TTL_MS || 600000);
const scMisses = new Map(); // название -> когда искали и не нашли

const inFlight = new Map();
const clientCooldownUntil = new Map();
let lastSearchError = null;
// После первой «проверки на бота» все запросы идут с cookies. YTDLP_ALWAYS_COOKIES=1 включает сразу.
let preferCookies = process.env.YTDLP_ALWAYS_COOKIES === '1';
// SoundCloud с IP дата-центра часто отдаёт 403: не дёргаем его на каждом треке.
let scBlockedUntil = 0;
// Быстрый прямой поиск и стрим через YouTube InnerTube (без запуска Python yt-dlp и без полного скачивания).
// Выключается при заданном YTDLP_PROXY (fetch идёт мимо прокси) или YTDLP_STREAM=0.
const DIRECT_ENABLED = process.env.YTDLP_STREAM !== '0' && !process.env.YTDLP_PROXY;
const HTTP_PROXY_URL = /^https?:\/\//i.test(String(process.env.YTDLP_PROXY || '').trim())
  ? String(process.env.YTDLP_PROXY).trim()
  : '';
// Стрим по URL из yt-dlp работает и с HTTP-прокси (ffmpeg умеет -http_proxy).
const YTDLP_STREAM_ENABLED = process.env.YTDLP_STREAM !== '0' && (!process.env.YTDLP_PROXY || Boolean(HTTP_PROXY_URL));
const VR_UA =
  'com.google.android.apps.youtube.vr.oculus/1.71.26 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
let directFailStreak = 0;
let directCooldownUntil = 0;
let ytdlpStreamFailStreak = 0;
let ytdlpStreamCooldownUntil = 0;

export function isDirectStreamActive() {
  return DIRECT_ENABLED && Date.now() >= directCooldownUntil;
}

export function isYtDlpStreamActive() {
  return YTDLP_STREAM_ENABLED && Date.now() >= ytdlpStreamCooldownUntil;
}

function noteDirectResult(ok) {
  if (ok) {
    directFailStreak = 0;
    return;
  }
  directFailStreak += 1;
  if (directFailStreak >= 3) {
    directCooldownUntil = Date.now() + 10 * 60_000;
    directFailStreak = 0;
    console.warn('[stream] InnerTube 3 раза подряд не отдал поток, пауза 10 мин (работает yt-dlp)');
  }
}

async function probeStreamUrl(url, userAgent, referer = '') {
  const headers = { Range: 'bytes=0-1' };
  if (userAgent) headers['User-Agent'] = userAgent;
  if (referer) headers.Referer = referer;
  const probe = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(4000),
  });
  try { await probe.body?.cancel(); } catch {}
  return probe.status;
}

function extractVideoRenderers(node, out, seen, limit) {
  if (!node || typeof node !== 'object' || out.length >= limit) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (out.length >= limit) break;
      extractVideoRenderers(item, out, seen, limit);
    }
    return;
  }
  const vr = node.videoRenderer;
  if (vr && typeof vr.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(vr.videoId) && !seen.has(vr.videoId)) {
    const title =
      vr.title?.runs?.map((r) => r.text).join('') ||
      vr.title?.simpleText ||
      '';
    if (title) {
      seen.add(vr.videoId);
      out.push({ id: vr.videoId, title: title.trim() });
      if (out.length >= limit) return;
    }
  }
  for (const val of Object.values(node)) {
    if (out.length >= limit) break;
    if (val && typeof val === 'object') extractVideoRenderers(val, out, seen, limit);
  }
}

async function innertubeSearch(query, limit = 3) {
  if (!DIRECT_ENABLED) return [];
  const t0 = Date.now();
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20260401.01.00',
            hl: 'ru',
            gl: 'RU',
          },
        },
        query,
        params: 'EgIQAQ==',
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const items = [];
    extractVideoRenderers(data, items, new Set(), limit);
    if (items.length) {
      const ms = Date.now() - t0;
      console.log(`[search "${query}"] ok via innertube (${ms}мс)`);
    }
    return items;
  } catch {
    return [];
  }
}

function pickBestAudioFormat(streamingData) {
  const formats = [
    ...(streamingData?.adaptiveFormats || []),
    ...(streamingData?.formats || []),
  ].filter((f) => f && typeof f.url === 'string' && typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/'));
  if (!formats.length) return null;

  const score = (f) => {
    const isWebm = f.mimeType.includes('webm');
    const isOpus = f.mimeType.includes('opus');
    const codecScore = isWebm && isOpus ? 2000 : isWebm ? 1000 : 0;
    const br = Number(f.bitrate || 0);
    // Предпочитаем ~128-160 kbps opus: отличное качество и быстрая буферизация.
    const brScore = br > 0 && br <= 192_000 ? br / 1000 : br > 192_000 ? 180 - br / 10000 : 0;
    return codecScore + brScore;
  };
  formats.sort((a, b) => score(b) - score(a));
  return formats[0];
}

export async function resolveDirectStream(track) {
  const id = track?.id;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;

  // Если уже есть локальный кэш, играем мгновенно с диска.
  const cached = findCached(id);
  if (cached && fs.existsSync(cached) && fs.statSync(cached).size > 0) {
    touch(cached);
    let title = track.title || '';
    if (!title) {
      try {
        title = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, `${id}.json`), 'utf8')).title || '';
      } catch {}
    }
    return { source: cached, title };
  }

  if (!isDirectStreamActive()) return null;

  const t0 = Date.now();
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': VR_UA,
        'X-YouTube-Client-Name': '28',
        'X-YouTube-Client-Version': '1.71.26',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'ANDROID_VR',
            clientVersion: '1.71.26',
            deviceMake: 'Oculus',
            deviceModel: 'Quest 3',
            androidSdkVersion: 32,
            osName: 'Android',
            osVersion: '12L',
            hl: 'en',
            gl: 'US',
          },
        },
        videoId: id,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      noteDirectResult(false);
      return null;
    }
    const data = await res.json();
    const status = data?.playabilityStatus?.status;
    const reason = data?.playabilityStatus?.reason || '';
    if (status !== 'OK' || data?.videoDetails?.isLiveContent) {
      if (status === 'ERROR' && isVideoUnavailable(reason)) {
        console.log(`[stream ${id}] android_vr: недоступно (${reason})`);
        return { source: null, fatalReason: 'видео недоступно или удалено' };
      }
      noteDirectResult(false);
      console.log(`[stream ${id}] android_vr: ${status || 'no-status'}${reason ? ` (${reason})` : ''}, перехожу на yt-dlp`);
      return null;
    }
    const best = pickBestAudioFormat(data?.streamingData);
    if (!best?.url) {
      noteDirectResult(false);
      console.log(`[stream ${id}] android_vr: нет прямого audio URL, перехожу на yt-dlp`);
      return null;
    }

    // Быстрая проверка, что CDN реально отдает байты (а не 403).
    const code = await probeStreamUrl(best.url, VR_UA);
    if (code !== 200 && code !== 206) {
      noteDirectResult(false);
      console.log(`[stream ${id}] android_vr CDN HTTP ${code}, перехожу на yt-dlp`);
      return null;
    }

    noteDirectResult(true);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    const title = track.title || data?.videoDetails?.title || '';
    const opusWebm = best.mimeType.includes('webm') && best.mimeType.includes('opus');
    console.log(`[stream ${id}] ok via android_vr (${elapsed}с${opusWebm ? ', opus-copy' : ''})`);
    return {
      source: { url: best.url, userAgent: VR_UA, opusWebm },
      title,
      fast: true,
    };
  } catch (e) {
    noteDirectResult(false);
    console.log(`[stream ${id}] android_vr ошибка (${e?.message || e}), перехожу на yt-dlp`);
    return null;
  }
}

// Получаем прямой аудио-URL через yt-dlp без скачивания всего файла на диск:
// экономит 7-25с ожидания загрузки файла перед стартом ffmpeg.
export async function resolveYtDlpStream(track, { forceCookies = false } = {}) {
  const id = track?.id;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  if (!YTDLP_STREAM_ENABLED || Date.now() < ytdlpStreamCooldownUntil || process.env.YTDLP_HEAVY_FALLBACK === '0') return null;

  const withCookies = forceCookies || useCookies();
  const client = (withCookies ? cookieClients() : candidateClients())[0] || 'default';
  const t0 = Date.now();
  const { code, out, err, timedOut } = await run([
    ...extraArgs({ withCookies }),
    ...clientArgs(client),
    '-f', 'bestaudio[protocol=https][ext=webm][acodec=opus]/bestaudio[protocol=https][ext=webm]/bestaudio[protocol=https]/bestaudio/best',
    '--print', 'URL:%(url)s',
    '--print', 'UA:%(http_headers.User-Agent)s',
    '--print', 'TITLE:%(title)s',
    '--print', 'EXT:%(ext)s',
    '--print', 'ACODEC:%(acodec)s',
    `https://www.youtube.com/watch?v=${id}`,
  ], { timeout: Math.min(DOWNLOAD_TIMEOUT_MS, 25000), needJs: client !== 'android_vr' });

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  if (timedOut || code !== 0) {
    const needsCookies = isBotCheck(err) || isAgeRestricted(err) || /http error 403|403 forbidden/i.test(err);
    if (!withCookies && needsCookies && cookiesAvailable()) {
      if (!preferCookies && !isAgeRestricted(err)) {
        console.log('[ytdlp] YouTube просит вход/403, дальше все запросы идут с cookies');
      }
      if (!isAgeRestricted(err)) preferCookies = true;
      return resolveYtDlpStream(track, { forceCookies: true });
    }
    if (isVideoUnavailable(err)) {
      console.log(`[stream ${id}] yt-dlp -g (${client}): видео недоступно (${elapsed}с)`);
      return { source: null, fatalReason: 'видео недоступно или удалено' };
    }
    if (timedOut) {
      console.log(`[stream ${id}] yt-dlp -g (${client}): таймаут (${elapsed}с), пропускаю скачивание`);
      return { source: null, fatalReason: `таймаут yt-dlp (${elapsed}с)` };
    }
    if ((isBotCheck(err) || isAgeRestricted(err)) && !cookiesAvailable()) {
      const reason = classifyYtDlpError(err, code);
      console.log(`[stream ${id}] yt-dlp -g (${client}): ${reason} (${elapsed}с)`);
      return { source: null, fatalReason: reason };
    }
    console.log(`[stream ${id}] yt-dlp -g (${client}) не вышел (${elapsed}с), пробую скачивание`);
    return null;
  }

  const lines = out.split(/\r?\n/).map((l) => l.trim());
  const url = lines.find((l) => l.startsWith('URL:'))?.slice(4).trim();
  const rawUa = lines.find((l) => l.startsWith('UA:'))?.slice(3).trim();
  const printedTitle = lines.find((l) => l.startsWith('TITLE:'))?.slice(6).trim();
  const ext = lines.find((l) => l.startsWith('EXT:'))?.slice(4).trim().toLowerCase();
  const acodec = lines.find((l) => l.startsWith('ACODEC:'))?.slice(7).trim().toLowerCase();
  const ua = rawUa && rawUa !== 'NA' ? rawUa : WEB_UA;
  const opusWebm = ext === 'webm' && acodec.includes('opus');

  if (!url || !url.startsWith('http')) return null;

  let streamProxy = '';
  try {
    const status = await probeStreamUrl(url, ua);
    if (status !== 200 && status !== 206) {
      if (HTTP_PROXY_URL) {
        streamProxy = HTTP_PROXY_URL;
      } else {
        ytdlpStreamFailStreak += 1;
        if (ytdlpStreamFailStreak >= 3) {
          ytdlpStreamCooldownUntil = Date.now() + 10 * 60_000;
          ytdlpStreamFailStreak = 0;
        }
        console.log(`[stream ${id}] yt-dlp URL CDN HTTP ${status} (${elapsed}с), пробую скачивание`);
        return null;
      }
    }
  } catch (e) {
    if (HTTP_PROXY_URL) {
      streamProxy = HTTP_PROXY_URL;
    } else {
      console.log(`[stream ${id}] yt-dlp URL probe ошибка (${e?.message || e}), пробую скачивание`);
      return null;
    }
  }

  ytdlpStreamFailStreak = 0;
  console.log(`[stream ${id}] ok via yt-dlp (${client}${withCookies ? '+cookies' : ''}, ${elapsed}с${opusWebm ? ', opus-copy' : ''}${streamProxy ? ', proxy' : ''})`);
  return {
    source: { url, userAgent: ua, opusWebm, ...(streamProxy ? { proxy: streamProxy } : {}) },
    title: track.title || (printedTitle && printedTitle !== 'NA' ? printedTitle : ''),
    fast: false,
  };
}
// С cookies tv отвечает «page needs to be reloaded», mweb без PO-токена не отдаёт форматы.
const COOKIE_CLIENTS = (process.env.YTDLP_COOKIE_CLIENTS || 'default,web_safari')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const useCookies = () => preferCookies && cookiesAvailable();

function cookieClients() {
  const active = COOKIE_CLIENTS.filter((c) => !isClientCoolingDown(c));
  return active.length ? active : [COOKIE_CLIENTS[0] || 'default'];
}

// Почему последний поиск вернул пусто: null — реально ничего не нашлось.
export function lastSearchReason() {
  return lastSearchError;
}

const short = (s) => String(s || '').trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 300);

function isAgeRestricted(text) {
  return /sign in to confirm your age|age-restricted|confirm your age/i.test(String(text || ''));
}

function isJscFailure(text) {
  const s = String(text || '');
  return /error running (?:node|deno|quickjs) process|returncode: -9|n challenge solving failed|signature solving failed|\[jsc|heap out of memory/i.test(s);
}

function isBotCheck(text) {
  const s = String(text || '');
  return /sign in to confirm you.?re not a bot/i.test(s) || (/confirm you/i.test(s) && /not a bot/i.test(s)) || /not a bot\b/i.test(s);
}

function isVideoUnavailable(text) {
  return /video unavailable|this video is unavailable|private video|this video is private|removed by the uploader|does not exist|has been removed/i.test(
    String(text || ''),
  );
}

// Короткая понятная причина вместо сырого stderr. Полный текст всегда идёт в console.error.
export function classifyYtDlpError(text, code) {
  const s = String(text || '');
  if (/YTDLP_MISSING/.test(s)) return 'yt-dlp не установлен на хосте';
  if (/returncode: -9|heap out of memory/i.test(s)) return 'не хватает RAM на JS-движок yt-dlp (n-challenge)';
  if (isJscFailure(s)) return 'ошибка JS-решателя yt-dlp (n-challenge, нужно обновить yt-dlp)';
  if (isAgeRestricted(s)) return 'возрастной фильтр YouTube, нужны cookies';
  if (isBotCheck(s)) return 'YouTube просит подтвердить, что не бот: нужны cookies (YTDLP_COOKIES_B64 или YTDLP_COOKIES)';
  if (/http error 429|too many requests/i.test(s)) return 'YouTube временно режет запросы (429)';
  if (/http error 403|403 forbidden/i.test(s)) return 'YouTube отдал 403 (блокировка IP или нужен прокси)';
  if (/unable to resolve host|getaddrinfo|econnrefused|connection refused|errno 111|network is unreachable|tunnel connection failed|unable to connect to proxy|proxy|etimedout|timed out/i.test(s)) {
    return 'нет связи с YouTube (проверь прокси)';
  }
  if (/requested format|which is not available|format is not available/i.test(s)) return 'нужный аудиоформат недоступен';
  if (isVideoUnavailable(s)) {
    return 'видео недоступно или удалено';
  }
  if (/enoent|no such file/i.test(s)) return 'yt-dlp не найден (проверь YTDLP_PATH)';
  if (/unsupported url|is not a valid url/i.test(s)) return 'ссылка не похожа на YouTube';
  if (!s.trim()) return 'yt-dlp завершился без вывода';
  return `ошибка yt-dlp (код ${code})`;
}

function isClientCoolingDown(clientKey) {
  // 'default' не кулдауним: он не привязан к конкретному клиенту YouTube и всегда доступен.
  if (clientKey === 'default') return false;
  const until = clientCooldownUntil.get(clientKey) || 0;
  if (Date.now() < until) return true;
  if (until) clientCooldownUntil.delete(clientKey);
  return false;
}

function markClientCooldown(clientKey, reason) {
  if (!clientKey || clientKey === 'default') return;
  clientCooldownUntil.set(clientKey, Date.now() + CLIENT_COOLDOWN_MS);
  console.warn(`[ytdlp] клиент "${clientKey}" на паузе ${Math.round(CLIENT_COOLDOWN_MS / 1000)}с (${reason})`);
}

function resolveCookiesPath() {
  for (const p of [process.env.YTDLP_COOKIES, COOKIES_FILE, path.resolve('cookies.txt')]) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// Cookies подмешиваем когда YouTube просит вход (возрастной фильтр или проверка на бота).
function cookiesAvailable() {
  return Boolean(resolveCookiesPath() || process.env.YTDLP_BROWSER_COOKIES);
}

export function extraArgs({ withCookies = false, useProxy = true, noPlaylist = true } = {}) {
  const args = [
    '--no-progress',
    ...(noPlaylist ? ['--no-playlist'] : []),
    '--force-ipv4',
    '--retries', '1',
    '--socket-timeout', '10',
  ];
  if (process.env.YTDLP_USER_AGENT) args.push(UA, process.env.YTDLP_USER_AGENT);
  if (useProxy && process.env.YTDLP_PROXY) args.push('--proxy', process.env.YTDLP_PROXY);
  if (withCookies) {
    const cookiesPath = resolveCookiesPath();
    if (cookiesPath) {
      args.push('--cookies', cookiesPath);
    } else if (process.env.YTDLP_BROWSER_COOKIES) {
      args.push('--cookies-from-browser', process.env.YTDLP_BROWSER_COOKIES);
    }
  }
  if (process.env.YTDLP_EXTRA_ARGS) {
    args.push(...process.env.YTDLP_EXTRA_ARGS.split(' ').filter(Boolean));
  }
  return args;
}

// Дочерний node для n-challenge иначе жрёт всю RAM контейнера и ловит SIGKILL (-9).
function childEnv() {
  const defaultHeap = memLimitMb() >= 400 ? '192' : '128';
  const heap = process.env.YTDLP_NODE_MAX_OLD_SPACE_MB || defaultHeap;
  return {
    ...process.env,
    NODE_OPTIONS: `--max-old-space-size=${heap}`,
  };
}

const clientArgs = (client) =>
  client && client !== 'default' ? ['--extractor-args', `youtube:player_client=${client}`] : [];

export async function run(args, { timeout = DOWNLOAD_TIMEOUT_MS, needJs = true } = {}) {
  const bin = await resolveYtDlp();
  if (!bin.path) {
    return { code: -2, out: '', err: 'YTDLP_MISSING: yt-dlp не установлен на хосте', timedOut: false };
  }
  const finalArgs = [...args];
  if (needJs && !finalArgs.includes('--js-runtimes')) {
    const js = await resolveJsRuntime();
    if (js.arg) {
      // Сбрасываем дефолтный deno, чтобы yt-dlp не тратил ~1-1.5с на пробу второго JS-рантайма.
      finalArgs.push('--no-js-runtimes', '--js-runtimes', js.arg);
      const remote = process.env.YTDLP_REMOTE_COMPONENTS || 'ejs:github';
      if (remote !== 'none' && !finalArgs.includes('--remote-components')) {
        finalArgs.push('--remote-components', remote);
      }
    }
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin.path, finalArgs, { windowsHide: true, env: childEnv() });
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
  const list = CLIENTS.length ? CLIENTS : ['default', 'tv', 'mweb'];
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

  const fast = await innertubeSearch(query, limit);
  if (fast.length) return fast;

  const clients = candidateClients();
  let lastReason = 'пустой ответ';

  for (const client of clients) {
    const t0 = Date.now();
    const { code, out, err, timedOut } = await run([
      ...extraArgs({ withCookies: useCookies() }),
      ...clientArgs(client),
      '--flat-playlist',
      '--print', '%(id)s\t%(title)s',
      `ytsearch${limit}:${query}`,
    ], { timeout: SEARCH_TIMEOUT_MS, needJs: false });

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

    if (timedOut) {
      lastReason = `таймаут ${elapsed}с`;
      markClientCooldown(client, lastReason);
      console.error(`[search "${query}" via ${client || 'default'}] ${lastReason}`);
      continue;
    }
    if (code !== 0) {
      lastReason = classifyYtDlpError(err, code);
      console.error(`[search "${query}" via ${client || 'default'}] ${short(err)} (${elapsed}с)`);
      if (/unable to resolve host|proxy|403|429|requested format is not available/i.test(err)) {
        markClientCooldown(client, `ошибка поиска (${code})`);
      }
      if (isBotCheck(err)) {
        markClientCooldown(client, 'проверка на бота при поиске');
        if (cookiesAvailable()) preferCookies = true;
      }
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

  const withCookies = useCookies();
  for (const client of withCookies ? cookieClients() : candidateClients()) {
    const { code, out, err, timedOut } = await run([
      ...extraArgs({ withCookies }),
      ...clientArgs(client),
      '--skip-download',
      '--print', '%(id)s\t%(title)s\t%(duration)s',
      url,
    ], { timeout: SEARCH_TIMEOUT_MS, needJs: false });

    if (timedOut) {
      markClientCooldown(client, 'таймаут trackFromUrl');
      continue;
    }
    if (code !== 0) {
      if (!withCookies && isBotCheck(err) && cookiesAvailable()) {
        preferCookies = true;
        console.log('[ytdlp] YouTube просит вход, дальше все запросы идут с cookies');
        return trackFromUrl(url);
      }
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

// Удаляем самые давно игранные файлы, пока кэш не влезет в targetMb.
export function pruneCache({ keepId = null, targetMb = CACHE_MAX_MB } = {}) {
  if (!(CACHE_MAX_MB > 0) || !fs.existsSync(CACHE_DIR)) return;
  const entries = [];
  let total = 0;
  for (const n of fs.readdirSync(CACHE_DIR)) {
    if (n.endsWith('.json')) continue;
    const full = path.join(CACHE_DIR, n);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    const id = n.split('.')[0];
    if ((n.endsWith('.part') || n.endsWith('.ytdl')) && !inFlight.has(id)) {
      try { fs.unlinkSync(full); } catch {}
      continue;
    }
    total += st.size;
    entries.push({ n, id, size: st.size, t: st.mtimeMs });
  }
  const limit = Math.max(0, targetMb) * 1048576;
  entries.sort((a, b) => a.t - b.t);
  for (const e of entries) {
    if (total <= limit) break;
    if (e.id === keepId || inFlight.has(e.id)) continue;
    try {
      fs.unlinkSync(path.join(CACHE_DIR, e.n));
      try { fs.unlinkSync(path.join(CACHE_DIR, `${e.id}.json`)); } catch {}
      total -= e.size;
      console.log(`[cache] удалил ${e.n} (${(e.size / 1048576).toFixed(1)} МБ), лимит ${CACHE_MAX_MB} МБ`);
    } catch {}
  }
}

function touch(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch {}
}

function cleanupPartFiles(id) {
  if (!fs.existsSync(CACHE_DIR)) return;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    if (f.startsWith(`${id}.`) && (f.endsWith('.part') || f.endsWith('.ytdl'))) {
      try { fs.unlinkSync(path.join(CACHE_DIR, f)); } catch {}
    }
  }
}

// Ищем название в SoundCloud и кладём файл в кэш под YouTube-ID трека.
async function soundcloudFallback(id, title) {
  const key = String(title).trim().toLowerCase();
  const missAt = scMisses.get(key) || 0;
  if (Date.now() < scBlockedUntil) return null;
  if (Date.now() - missAt < SC_MISS_TTL_MS) return null; // недавно уже не нашли

  const t0 = Date.now();
  const { code, out, err, timedOut } = await run([
    ...extraArgs(), // без cookies и без youtube-клиентов
    '-f', 'bestaudio[protocol^=http][protocol!=m3u8_native][protocol!=m3u8]/bestaudio/best',
    '--concurrent-fragments', '4',
    '--match-filter', `duration<=${SC_MAX_DURATION_S}`,
    '--max-downloads', '1',
    '--print', '%(title)s | %(uploader)s',
    '--no-simulate',
    '--max-filesize', `${MAX_FILE_MB}M`,
    '-o', path.join(CACHE_DIR, `${id}.%(ext)s`),
    `scsearch3:${title}`,
  ], { timeout: DOWNLOAD_TIMEOUT_MS, needJs: false });

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  const file = findCached(id);
  // --max-downloads 1 завершается с кодом 101: это успех, смотрим на файл.
  if (file && fs.existsSync(file) && fs.statSync(file).size > 0) {
    cleanupPartFiles(id);
    const found = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '?';
    console.log(`[download ${id}] ok via soundcloud: "${found}" (${elapsed}с)`);
    return file;
  }

  cleanupPartFiles(id);
  scMisses.set(key, Date.now());
  if (/403|forbidden/i.test(err)) {
    scBlockedUntil = Date.now() + 30 * 60_000;
    console.warn('[ytdlp] SoundCloud отдаёт 403 с этого IP, выключаю его на 30 минут');
  }
  console.error(
    `[download ${id} via soundcloud] ничего не вышло: ${timedOut ? 'таймаут' : short(err) || 'пусто'} || код ${code} (${elapsed}с)`,
  );
  return null;
}

export async function ensureTrackWithReason(track) {
  const id = track?.id;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
    return { file: null, reason: 'некорректный YouTube ID' };
  }

  const cached = findCached(id);
  if (cached && fs.existsSync(cached) && fs.statSync(cached).size > 0) {
    touch(cached);
    let title = track.title || '';
    if (!title) {
      try {
        title = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, `${id}.json`), 'utf8')).title || '';
      } catch {}
    }
    return { file: cached, reason: null, title };
  }

  if (process.env.YTDLP_HEAVY_FALLBACK === '0') {
    return { file: null, reason: 'тяжёлый yt-dlp отключён (YTDLP_HEAVY_FALLBACK=0)' };
  }

  if (inFlight.has(id)) return inFlight.get(id);

  const job = (async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    // Освобождаем место под новый файл заранее, чтобы не упереться в диск.
    pruneCache({ targetMb: CACHE_MAX_MB - MAX_FILE_MB });
    let lastReason = 'не удалось скачать';
    let sawAgeBlock = false;
    let sawBotCheck = false;
    let sawForbidden = false;
    let sawTimeout = false;
    let relaxedFormat = false;

    // Проход 1: без cookies. Проход 2 (только если был возрастной фильтр): с cookies.
    const passes = [useCookies()];
    const runPass = async (withCookies) => {
      for (const client of withCookies ? cookieClients() : candidateClients()) {
        const t0 = Date.now();
        const dlArgs = [
          ...extraArgs({ withCookies }),
          ...clientArgs(client),
          '-f', relaxedFormat ? 'bestaudio/best' : 'bestaudio[ext=webm]/bestaudio/best',
          '--concurrent-fragments', '4',
          '--max-filesize', `${MAX_FILE_MB}M`,
          '-o', path.join(CACHE_DIR, '%(id)s.%(ext)s'),
        ];
        if (!track.title) dlArgs.push('--print', 'TITLE:%(title)s', '--no-simulate');
        dlArgs.push(`https://www.youtube.com/watch?v=${id}`);
        const { code, out, err, timedOut } = await run(dlArgs, {
          timeout: DOWNLOAD_TIMEOUT_MS,
          needJs: client !== 'android_vr',
        });

        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        const file = findCached(id);
        const tag = `${client || 'default'}${withCookies ? '+cookies' : ''}`;

        if (code === 0 && file && fs.existsSync(file) && fs.statSync(file).size > 0) {
          cleanupPartFiles(id);
          if (!track.title) {
            const printed = out
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l.startsWith('TITLE:'))
              ?.slice(6)
              .trim();
            if (printed) track.title = printed;
          }
          console.log(`[download ${id}] ok via ${tag} (${elapsed}с)`);
          pruneCache({ keepId: id });
          if (track.title) {
            try {
              fs.writeFileSync(
                path.join(CACHE_DIR, `${id}.json`),
                JSON.stringify({ id, title: track.title }),
                'utf8',
              );
            } catch {}
          }
          return { file, reason: null, title: track.title || '' };
        }

        cleanupPartFiles(id);
        if (/larger than max-filesize/i.test(`${out}\n${err}`)) {
          lastReason = `трек больше ${MAX_FILE_MB} МБ (длинный микс?)`;
          console.error(`[download ${id}] ${lastReason}`);
          return 'too-big';
        }
        if (timedOut) {
          sawTimeout = true;
          lastReason = `таймаут скачивания (${elapsed}с)`;
          markClientCooldown(client, lastReason);
        } else {
          lastReason = classifyYtDlpError(err, code);
          if (isAgeRestricted(err)) sawAgeBlock = true;
          if (isBotCheck(err)) sawBotCheck = true;
          if (/http error 403|403 forbidden/i.test(err)) sawForbidden = true;
          if (/requested format|which is not available|format is not available/i.test(err)) {
            relaxedFormat = true;
          }
        }

        console.error(`[download ${id} via ${tag}] ${short(err) || 'без вывода'} || код ${code} (${elapsed}с)`);
        if (isVideoUnavailable(err)) return 'unavailable';
        // Возрастной фильтр, проверка на бота и 403 без cookies: остальных без cookies не гоняем.
        if (!withCookies && (sawAgeBlock || sawBotCheck || sawForbidden)) break;
      }
      return null;
    };

    for (const withCookies of passes) {
      const ok = await runPass(withCookies);
      if (ok === 'too-big' || ok === 'unavailable') return { file: null, reason: lastReason };
      if (ok) return ok;
    }
    if ((sawAgeBlock || sawBotCheck || sawForbidden) && cookiesAvailable() && !passes.includes(true)) {
      if (sawBotCheck || sawForbidden) {
        // IP хостинга помечен: дальше сразу с cookies, чтобы не терять секунды на каждом треке.
        if (!preferCookies) console.log('[ytdlp] YouTube просит вход/403, дальше все запросы идут с cookies');
        preferCookies = true;
      }
      const trigger = sawBotCheck ? 'проверка на бота' : sawForbidden ? 'HTTP 403' : 'возрастной фильтр';
      console.log(`[download ${id}] ${trigger}, повторяю с cookies`);
      sawAgeBlock = false;
      sawBotCheck = false;
      sawForbidden = false;
      sawTimeout = false;
      const ok = await runPass(true);
      if (ok === 'too-big' || ok === 'unavailable') return { file: null, reason: lastReason };
      if (ok) return ok;
    } else if ((sawAgeBlock || sawBotCheck) && !cookiesAvailable()) {
      console.error(`[download ${id}] YouTube просит cookies, а они не заданы (YTDLP_COOKIES_B64 / YTDLP_COOKIES)`);
    }

    if (SOUNDCLOUD_FALLBACK && track.title) {
      pruneCache({ targetMb: CACHE_MAX_MB - MAX_FILE_MB });
      console.log(`[download ${id}] YouTube не отдал аудио, пробую SoundCloud`);
      const scFile = await soundcloudFallback(id, track.title);
      if (scFile) {
        pruneCache({ keepId: id });
        try {
          fs.writeFileSync(
            path.join(CACHE_DIR, `${id}.json`),
            JSON.stringify({ id, title: track.title, source: 'soundcloud' }),
            'utf8',
          );
        } catch {}
        return { file: scFile, reason: null };
      }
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

export function externalCacheId(url) {
  return `ext_${crypto.createHash('sha1').update(String(url || '')).digest('hex').slice(0, 12)}`;
}

// Стрим внешнего URL (SoundCloud, Bandcamp, Twitch, VK и др.) через yt-dlp без скачивания.
export async function resolveExternalStream(url, { title = '' } = {}) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const cacheId = externalCacheId(url);
  const cached = findCached(cacheId);
  if (cached && fs.existsSync(cached) && fs.statSync(cached).size > 0) {
    touch(cached);
    let savedTitle = title;
    if (!savedTitle) {
      try {
        savedTitle = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, `${cacheId}.json`), 'utf8')).title || '';
      } catch {}
    }
    return { source: cached, title: savedTitle, isLive: false };
  }

  const runAttempt = (useProxy) =>
    run([
      ...extraArgs({ withCookies: false, useProxy }),
      '-f', 'bestaudio[ext=webm][acodec=opus]/bestaudio/best',
      '--print', 'URL:%(url)s',
      '--print', 'UA:%(http_headers.User-Agent)s',
      '--print', 'REF:%(http_headers.Referer)s',
      '--print', 'TITLE:%(title)s',
      '--print', 'EXT:%(ext)s',
      '--print', 'ACODEC:%(acodec)s',
      '--print', 'PROTO:%(protocol)s',
      '--print', 'LIVE:%(is_live)s',
      '--',
      url,
    ], { timeout: Math.min(DOWNLOAD_TIMEOUT_MS, 25000), needJs: false });

  const t0 = Date.now();
  let res = await runAttempt(true);
  if ((res.timedOut || res.code !== 0) && process.env.YTDLP_PROXY) {
    const direct = await runAttempt(false);
    if (!direct.timedOut && direct.code === 0) res = direct;
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  if (res.timedOut || res.code !== 0) {
    console.log(`[ext-stream] yt-dlp не отдал поток (${elapsed}с): ${short(res.err) || 'код ' + res.code}`);
    return null;
  }

  const lines = res.out.split(/\r?\n/).map((l) => l.trim());
  const pick = (prefix) => {
    const v = lines.find((l) => l.startsWith(prefix))?.slice(prefix.length).trim() || '';
    return v && v !== 'NA' && v !== 'None' ? v : '';
  };

  const streamUrl = pick('URL:');
  if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) return null;

  const ua = pick('UA:') || WEB_UA;
  const referer = pick('REF:');
  const printedTitle = pick('TITLE:');
  const ext = pick('EXT:').toLowerCase();
  const acodec = pick('ACODEC:').toLowerCase();
  const proto = pick('PROTO:').toLowerCase();
  const isLive = pick('LIVE:').toLowerCase() === 'true';
  const isHls = isLive || proto.includes('m3u8') || ext === 'm3u8' || /\.m3u8(?:$|\?)/i.test(streamUrl);
  const opusWebm = !isHls && ext === 'webm' && acodec.includes('opus');

  if (!isHls) {
    try {
      const status = await probeStreamUrl(streamUrl, ua, referer);
      if (status !== 200 && status !== 206) {
        console.log(`[ext-stream] CDN HTTP ${status} (${elapsed}с), пробую скачать`);
        return null;
      }
    } catch (e) {
      console.log(`[ext-stream] probe ошибка (${e?.message || e}), пробую скачать`);
      return null;
    }
  }

  console.log(`[ext-stream] ok (${elapsed}с${isLive ? ', live' : opusWebm ? ', opus-copy' : ''})`);
  return {
    source: { url: streamUrl, userAgent: ua, referer, opusWebm },
    title: title || printedTitle,
    isLive,
  };
}

// Запасное скачивание внешнего URL (SoundCloud, Bandcamp, VK и др.) в кэш под хэш-ID.
export async function downloadExternalTrack(url, { title = '' } = {}) {
  if (!url || !/^https?:\/\//i.test(url)) {
    return { file: null, title, reason: 'некорректная ссылка' };
  }
  const cacheId = externalCacheId(url);
  const cached = findCached(cacheId);
  if (cached && fs.existsSync(cached) && fs.statSync(cached).size > 0) {
    touch(cached);
    let savedTitle = title;
    if (!savedTitle) {
      try {
        savedTitle = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, `${cacheId}.json`), 'utf8')).title || '';
      } catch {}
    }
    return { file: cached, title: savedTitle, reason: null };
  }

  if (inFlight.has(cacheId)) return inFlight.get(cacheId);

  const job = (async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    pruneCache({ targetMb: CACHE_MAX_MB - MAX_FILE_MB });

    const runAttempt = (useProxy) => {
      const dlArgs = [
        ...extraArgs({ withCookies: false, useProxy }),
        '-f', 'bestaudio[ext=webm]/bestaudio/best',
        '--concurrent-fragments', '4',
        '--max-filesize', `${MAX_FILE_MB}M`,
        '-o', path.join(CACHE_DIR, `${cacheId}.%(ext)s`),
      ];
      if (!title) dlArgs.push('--print', 'TITLE:%(title)s', '--no-simulate');
      dlArgs.push('--', url);
      return run(dlArgs, { timeout: DOWNLOAD_TIMEOUT_MS, needJs: false });
    };

    const t0 = Date.now();
    let res = await runAttempt(true);
    let file = findCached(cacheId);
    if ((res.code !== 0 || !file) && process.env.YTDLP_PROXY) {
      cleanupPartFiles(cacheId);
      const direct = await runAttempt(false);
      const directFile = findCached(cacheId);
      if (direct.code === 0 && directFile) {
        res = direct;
        file = directFile;
      }
    }

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    if (res.code === 0 && file && fs.existsSync(file) && fs.statSync(file).size > 0) {
      cleanupPartFiles(cacheId);
      let finalTitle = title;
      if (!finalTitle) {
        const printed = res.out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.startsWith('TITLE:'))
          ?.slice(6)
          .trim();
        if (printed && printed !== 'NA') finalTitle = printed;
      }
      console.log(`[ext-download ${cacheId}] ok (${elapsed}с)`);
      pruneCache({ keepId: cacheId });
      if (finalTitle) {
        try {
          fs.writeFileSync(
            path.join(CACHE_DIR, `${cacheId}.json`),
            JSON.stringify({ id: cacheId, title: finalTitle, url }),
            'utf8',
          );
        } catch {}
      }
      return { file, title: finalTitle, reason: null };
    }

    cleanupPartFiles(cacheId);
    if (/larger than max-filesize/i.test(`${res.out}\n${res.err}`)) {
      return { file: null, title, reason: `трек больше ${MAX_FILE_MB} МБ` };
    }
    const reason = res.timedOut ? `таймаут скачивания (${elapsed}с)` : classifyYtDlpError(res.err, res.code);
    console.error(`[ext-download ${cacheId}] ${short(res.err) || 'без вывода'} || код ${res.code} (${elapsed}с)`);
    return { file: null, title, reason };
  })().finally(() => inFlight.delete(cacheId));

  inFlight.set(cacheId, job);
  return job;
}

// Фоновый прогрев yt-dlp + кэша YouTube player.js / EJS сразу после старта бота.
// Не скачивает аудио, не блокирует команды и убирает 10-14с холодного старта на первом треке.
let warmedUp = false;
export async function warmupYtDlp(sampleId = '') {
  if (warmedUp || process.env.YTDLP_WARMUP === '0' || inFlight.size > 0) return false;
  warmedUp = true;
  const id = /^[A-Za-z0-9_-]{11}$/.test(String(sampleId || '')) ? sampleId : 'dQw4w9WgXcQ';
  const t0 = Date.now();
  const runWarm = (withCookies) =>
    run([
      ...extraArgs({ withCookies }),
      '-f', 'bestaudio/best',
      '--simulate',
      `https://www.youtube.com/watch?v=${id}`,
    ], { timeout: 25000, needJs: true });

  let res = await runWarm(useCookies());
  if (
    res.code !== 0 &&
    !useCookies() &&
    cookiesAvailable() &&
    (isBotCheck(res.err) || /http error 403|403 forbidden/i.test(res.err))
  ) {
    preferCookies = true;
    res = await runWarm(true);
  }
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  if (res.code === 0) {
    console.log(`[warmup] yt-dlp и JS-решатель прогреты (${sec}с${preferCookies ? ', cookies вкл' : ''})`);
    return true;
  }
  console.log(`[warmup] прогрев завершился с кодом ${res.code} (${sec}с)`);
  return false;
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
