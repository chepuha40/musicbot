import { extraArgs, run, videoId } from './ytdlp.js';

const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const MAX_PLAYLIST_ITEMS = Math.max(1, Number(process.env.MAX_URL_PLAYLIST_ITEMS || 50));

const DIRECT_AUDIO_EXT_RE = /\.(?:mp3|ogg|opus|m4a|flac|wav|aac|webm|weba|m3u8)(?:$|[?#])/i;

const SOURCE_LABELS = {
  youtube: 'YouTube',
  spotify: 'Spotify',
  yandex: 'Яндекс Музыка',
  apple: 'Apple Music',
  soundcloud: 'SoundCloud',
  bandcamp: 'Bandcamp',
  twitch: 'Twitch',
  vk: 'VK',
  tiktok: 'TikTok',
  direct: 'Прямая ссылка',
  external: 'Ссылка',
};

export function sourceLabel(source) {
  return SOURCE_LABELS[source] || (source ? String(source) : '');
}

// Вытаскивает URL, если пользователь передал ссылку (включая Discord-обёртку <https://...>).
export function extractHttpUrl(input) {
  const s = String(input || '').trim().replace(/^<(.+)>$/, '$1').trim();
  if (!/^https?:\/\/\S+$/i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .trim();
}

function hostnameOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function detectSourceByHost(host, extractorKey = '') {
  const h = String(host || '').toLowerCase();
  const ex = String(extractorKey || '').toLowerCase();
  if (h.includes('youtube.com') || h === 'youtu.be' || ex.includes('youtube')) return 'youtube';
  if (h.includes('spotify.com') || h === 'spotify.link' || h === 'spoti.fi') return 'spotify';
  if (h.includes('music.yandex.')) return 'yandex';
  if (h.includes('music.apple.com')) return 'apple';
  if (h.includes('soundcloud.com') || ex.includes('soundcloud')) return 'soundcloud';
  if (h.includes('bandcamp.com') || ex.includes('bandcamp')) return 'bandcamp';
  if (h.includes('twitch.tv') || ex.includes('twitch')) return 'twitch';
  if (h === 'vk.com' || h.endsWith('.vk.com') || h === 'vkvideo.ru' || ex.startsWith('vk')) return 'vk';
  if (h.includes('tiktok.com') || ex.includes('tiktok')) return 'tiktok';
  return 'external';
}

function isYouTubeHost(host) {
  return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
}

function isSpotifyHost(host) {
  return host === 'open.spotify.com' || host === 'play.spotify.com' || host === 'spotify.link' || host === 'spoti.fi';
}

function isYandexMusicHost(host) {
  return /^music\.yandex\.[a-z.]+$/i.test(host);
}

function isAppleMusicHost(host) {
  return host === 'music.apple.com';
}

function buildArtistTitle(artists, title) {
  const cleanTitle = String(title || '').trim();
  const artistStr = Array.isArray(artists)
    ? artists.map((a) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(', ')
    : String(artists || '').trim();
  if (artistStr && cleanTitle) return `${artistStr} - ${cleanTitle}`;
  return cleanTitle || artistStr;
}

async function fetchText(url, { headers = {}, timeoutMs = 8000 } = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'User-Agent': WEB_UA,
      'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, url: res.url, text };
}

async function fetchJson(url, { headers = {}, timeoutMs = 8000 } = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'User-Agent': WEB_UA,
      Accept: 'application/json',
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

function parseOgMeta(html) {
  const get = (prop) => {
    const m =
      html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i')) ||
      html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
    return m ? decodeHtmlEntities(m[1]) : '';
  };
  const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return {
    title: get('og:title') || (titleTag ? decodeHtmlEntities(titleTag[1]) : ''),
    description: get('og:description') || get('description'),
    image: get('og:image'),
  };
}

// ---- YouTube (видео и плейлисты) ----

export function isSingleYouTubeLink(rawUrl) {
  const url = extractHttpUrl(rawUrl);
  if (!url) return false;
  const u = new URL(url);
  if (!isYouTubeHost(u.hostname.toLowerCase().replace(/^www\./, ''))) return false;
  const vid = videoId(url);
  if (!vid) return false;
  const list = u.searchParams.get('list') || '';
  if (u.pathname === '/playlist') return false;
  // Авто-миксы RD/WL/LL считаем одиночным видео, а реальные плейлисты PL/OLAK разворачиваем.
  if (list && /^(?:PL|OLAK|UU)/i.test(list)) return false;
  return true;
}

async function resolveYouTubePlaylist(rawUrl, limit) {
  const u = new URL(rawUrl);
  const startId = videoId(rawUrl);
  const listId = u.searchParams.get('list');
  const targetUrl = listId ? `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}` : rawUrl;

  const runPl = (withCookies) =>
    run([
      ...extraArgs({ withCookies, noPlaylist: false }),
      '--yes-playlist',
      '--flat-playlist',
      '--playlist-end', String(limit),
      '--print', '%(id)s\t%(title)s',
      '--',
      targetUrl,
    ], { timeout: 20000, needJs: false });

  let { code, out, err, timedOut } = await runPl(false);
  if ((timedOut || code !== 0) && /sign in|not a bot|cookies/i.test(String(err || ''))) {
    const retry = await runPl(true);
    if (!retry.timedOut && retry.code === 0) {
      ({ code, out, err, timedOut } = retry);
    }
  }

  if (timedOut || code !== 0) {
    if (startId) {
      return { tracks: [{ id: startId, title: '', source: 'youtube' }], source: 'youtube' };
    }
    return {
      tracks: [],
      source: 'youtube',
      error: timedOut ? 'таймаут чтения плейлиста YouTube' : 'не удалось прочитать плейлист YouTube',
    };
  }

  const tracks = [];
  const seen = new Set();
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.includes('\t')) continue;
    const idx = trimmed.indexOf('\t');
    const id = trimmed.slice(0, idx).trim();
    const title = trimmed.slice(idx + 1).trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
    if (/^\[(deleted|private) video\]$/i.test(title)) continue;
    seen.add(id);
    tracks.push({ id, title: title === 'NA' ? '' : title, source: 'youtube' });
  }

  if (startId && tracks.length) {
    const idx = tracks.findIndex((t) => t.id === startId);
    if (idx > 0) {
      const [picked] = tracks.splice(idx, 1);
      tracks.unshift(picked);
    }
  }

  if (!tracks.length && startId) {
    return { tracks: [{ id: startId, title: '', source: 'youtube' }], source: 'youtube' };
  }
  if (!tracks.length) {
    console.error('[sources] YouTube playlist empty:', err.slice(-200));
    return { tracks: [], source: 'youtube', error: 'плейлист YouTube пустой или приватный' };
  }

  return {
    tracks,
    source: 'youtube',
    label: `YouTube · плейлист (${tracks.length})`,
  };
}

// ---- Spotify (трек, альбом, плейлист через embed __NEXT_DATA__) ----

async function resolveSpotify(rawUrl, limit) {
  let finalUrl = rawUrl;
  const host = hostnameOf(rawUrl);
  if (host === 'spotify.link' || host === 'spoti.fi') {
    try {
      const r = await fetch(rawUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': WEB_UA },
        signal: AbortSignal.timeout(7000),
      });
      try { await r.body?.cancel(); } catch {}
      if (r.url) finalUrl = r.url;
    } catch {
      return { tracks: [], source: 'spotify', error: 'не удалось раскрыть короткую ссылку Spotify' };
    }
  }

  const m = finalUrl.match(/spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/([A-Za-z0-9]+)/i);
  if (!m) {
    return { tracks: [], source: 'spotify', error: 'поддерживаются ссылки Spotify на трек, альбом или плейлист' };
  }
  const [, typeRaw, id] = m;
  const type = typeRaw.toLowerCase();
  const canonical = `https://open.spotify.com/${type}/${id}`;

  try {
    const { ok, text } = await fetchText(`https://open.spotify.com/embed/${type}/${id}`);
    if (ok) {
      const match = text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (match) {
        const data = JSON.parse(match[1]);
        const entity = data?.props?.pageProps?.state?.data?.entity;
        const cover =
          entity?.visualIdentity?.image?.[0]?.url ||
          entity?.coverArt?.sources?.[0]?.url ||
          '';

        if (type === 'track' && entity?.name) {
          const title = buildArtistTitle(entity.artists, entity.name);
          return {
            tracks: [{ id: '', title, source: 'spotify', pageUrl: canonical, thumbnail: cover }],
            source: 'spotify',
            label: 'Spotify',
          };
        }

        if ((type === 'album' || type === 'playlist') && Array.isArray(entity?.trackList) && entity.trackList.length) {
          const tracks = entity.trackList
            .slice(0, limit)
            .map((item) => {
              const title = buildArtistTitle(item.subtitle, item.title);
              return title ? { id: '', title, source: 'spotify', pageUrl: canonical, thumbnail: cover } : null;
            })
            .filter(Boolean);

          if (tracks.length) {
            const kind = type === 'album' ? 'альбом' : 'плейлист';
            return {
              tracks,
              source: 'spotify',
              label: entity.name ? `Spotify · ${kind} «${entity.name}»` : `Spotify · ${kind}`,
            };
          }
        }
      }
    }
  } catch (e) {
    console.warn('[sources] spotify embed error:', e?.message || e);
  }

  // Запасной путь через oEmbed (для одиночных треков).
  if (type === 'track') {
    try {
      const { ok, data } = await fetchJson(`https://open.spotify.com/oembed?url=${encodeURIComponent(canonical)}`);
      if (ok && data?.title) {
        return {
          tracks: [{
            id: '',
            title: String(data.title).trim(),
            source: 'spotify',
            pageUrl: canonical,
            thumbnail: data.thumbnail_url || '',
          }],
          source: 'spotify',
          label: 'Spotify',
        };
      }
    } catch {}
  }

  return { tracks: [], source: 'spotify', error: 'не удалось прочитать треки из ссылки Spotify' };
}

// ---- Яндекс Музыка (трек, альбом, плейлист через api.music.yandex.net + OG fallback) ----

function ymCoverUrl(coverUri) {
  if (!coverUri) return '';
  return `https://${String(coverUri).replace(/%%/g, '400x400')}`;
}

async function resolveYandexMusic(rawUrl, limit) {
  const u = new URL(rawUrl);
  const p = u.pathname;
  const apiHeaders = { 'User-Agent': 'Yandex-Music-API', Accept: 'application/json' };

  const trackMatch = p.match(/\/track\/(\d+)/);
  if (trackMatch) {
    const trackId = trackMatch[1];
    try {
      const { ok, data } = await fetchJson(`https://api.music.yandex.net/tracks/${trackId}`, { headers: apiHeaders });
      const t = data?.result?.[0];
      if (ok && t?.title) {
        const title = buildArtistTitle(t.artists, t.title);
        return {
          tracks: [{
            id: '',
            title,
            source: 'yandex',
            pageUrl: rawUrl,
            thumbnail: ymCoverUrl(t.coverUri || t.ogImage),
          }],
          source: 'yandex',
          label: 'Яндекс Музыка',
        };
      }
    } catch {}
  }

  const albumMatch = !trackMatch && p.match(/\/album\/(\d+)/);
  if (albumMatch) {
    const albumId = albumMatch[1];
    try {
      const { ok, data } = await fetchJson(`https://api.music.yandex.net/albums/${albumId}/with-tracks`, {
        headers: apiHeaders,
      });
      const album = data?.result;
      const rawTracks = Array.isArray(album?.volumes) ? album.volumes.flat() : [];
      if (ok && rawTracks.length) {
        const cover = ymCoverUrl(album.coverUri || album.ogImage);
        const tracks = rawTracks
          .slice(0, limit)
          .map((t) => {
            const title = buildArtistTitle(t.artists || album.artists, t.title);
            return title ? { id: '', title, source: 'yandex', pageUrl: rawUrl, thumbnail: ymCoverUrl(t.coverUri) || cover } : null;
          })
          .filter(Boolean);
        if (tracks.length) {
          return {
            tracks,
            source: 'yandex',
            label: album.title ? `Яндекс Музыка · альбом «${album.title}»` : 'Яндекс Музыка · альбом',
          };
        }
      }
    } catch {}
  }

  const userPlMatch = p.match(/\/users\/([^/]+)\/playlists\/(\d+)/);
  const uuidPlMatch = !userPlMatch && p.match(/\/playlists\/([A-Za-z0-9._-]+)/);
  if (userPlMatch || uuidPlMatch) {
    const endpoint = userPlMatch
      ? `https://api.music.yandex.net/users/${encodeURIComponent(userPlMatch[1])}/playlists/${userPlMatch[2]}`
      : `https://api.music.yandex.net/playlist/${encodeURIComponent(uuidPlMatch[1])}`;
    try {
      const { ok, data } = await fetchJson(endpoint, { headers: apiHeaders });
      const pl = data?.result;
      const items = Array.isArray(pl?.tracks) ? pl.tracks : [];
      if (ok && items.length) {
        const cover = ymCoverUrl(pl.ogImage || pl.cover?.uri);
        const tracks = items
          .slice(0, limit)
          .map((entry) => {
            const t = entry?.track || entry;
            if (!t?.title) return null;
            const title = buildArtistTitle(t.artists, t.title);
            return title ? { id: '', title, source: 'yandex', pageUrl: rawUrl, thumbnail: ymCoverUrl(t.coverUri) || cover } : null;
          })
          .filter(Boolean);
        if (tracks.length) {
          return {
            tracks,
            source: 'yandex',
            label: pl.title ? `Яндекс Музыка · плейлист «${pl.title}»` : 'Яндекс Музыка · плейлист',
          };
        }
      }
    } catch {}
  }

  // Fallback через OpenGraph страницы (вытаскивает одиночный трек).
  try {
    const { ok, text } = await fetchText(rawUrl);
    if (ok) {
      const og = parseOgMeta(text);
      const cleaned = og.title
        .replace(/\s*[—–-]\s*Яндекс\.?\s*Музыка.*$/i, '')
        .replace(/\s*\|\s*Яндекс\.?\s*Музыка.*$/i, '')
        .replace(/\.\s*Слушать онлайн.*$/i, '')
        .trim();
      if (cleaned && !/^Яндекс\s*Музыка$/i.test(cleaned)) {
        return {
          tracks: [{ id: '', title: cleaned, source: 'yandex', pageUrl: rawUrl, thumbnail: og.image }],
          source: 'yandex',
          label: 'Яндекс Музыка',
        };
      }
    }
  } catch {}

  return { tracks: [], source: 'yandex', error: 'не удалось прочитать треки из ссылки Яндекс Музыки (возможно, приватный плейлист)' };
}

// ---- Apple Music (трек / альбом) ----

async function resolveAppleMusic(rawUrl, limit) {
  try {
    const { ok, text } = await fetchText(rawUrl);
    if (!ok) return { tracks: [], source: 'apple', error: 'не удалось открыть ссылку Apple Music' };

    const og = parseOgMeta(text);
    const u = new URL(rawUrl);
    const hasTrackParam = u.searchParams.has('i') || /\/song\//i.test(u.pathname);

    if (!hasTrackParam) {
      // Попробуем вытащить треклист альбома/плейлиста из JSON-LD.
      const ldMatches = [...text.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
      for (const lm of ldMatches) {
        try {
          const obj = JSON.parse(lm[1]);
          const list = obj?.track || obj?.tracks || [];
          const albumArtist = Array.isArray(obj?.byArtist)
            ? obj.byArtist.map((a) => a?.name).filter(Boolean).join(', ')
            : obj?.byArtist?.name || '';
          if (Array.isArray(list) && list.length) {
            const tracks = list
              .slice(0, limit)
              .map((t) => {
                const name = t?.name || '';
                const artist = t?.byArtist?.name || albumArtist;
                const title = buildArtistTitle(artist, name);
                return title ? { id: '', title, source: 'apple', pageUrl: rawUrl, thumbnail: og.image } : null;
              })
              .filter(Boolean);
            if (tracks.length) {
              return {
                tracks,
                source: 'apple',
                label: obj?.name ? `Apple Music · «${obj.name}»` : 'Apple Music',
              };
            }
          }
        } catch {}
      }
    }

    // Одиночный трек из og:title: "Song Name by Artist on Apple Music" или "«Song» — Artist — Apple Music"
    const clean = og.title
      .replace(/\s+on\s+Apple\s+Music$/i, '')
      .replace(/\s*[—–-]\s*Apple\s+Music$/i, '')
      .replace(/\u00a0/g, ' ')
      .trim();
    const byMatch = clean.match(/^(.+?)\s+by\s+(.+)$/i);
    const title = byMatch ? `${byMatch[2].trim()} - ${byMatch[1].trim()}` : clean;
    if (title) {
      return {
        tracks: [{ id: '', title, source: 'apple', pageUrl: rawUrl, thumbnail: og.image }],
        source: 'apple',
        label: 'Apple Music',
      };
    }
  } catch {}

  return { tracks: [], source: 'apple', error: 'не удалось прочитать трек из ссылки Apple Music' };
}

// ---- Прямая ссылка на аудиофайл или интернет-радио ----

async function probeDirectAudio(rawUrl) {
  const u = new URL(rawUrl);
  const pathTitle = (() => {
    try {
      const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      return seg ? seg.replace(/\.[a-z0-9]{2,5}$/i, '') : u.hostname;
    } catch {
      return u.hostname;
    }
  })();

  if (DIRECT_AUDIO_EXT_RE.test(u.pathname)) {
    return {
      tracks: [{ id: '', url: rawUrl, title: pathTitle, source: 'direct', pageUrl: rawUrl, directAudio: true }],
      source: 'direct',
      label: 'Прямая аудиоссылка',
    };
  }

  // Быстрый HEAD, чтобы распознать Icecast/Shoutcast и аудио без расширения в пути.
  try {
    const res = await fetch(rawUrl, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'User-Agent': WEB_UA },
      signal: AbortSignal.timeout(4000),
    });
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && (ct.startsWith('audio/') || ct.includes('mpegurl') || ct === 'application/ogg')) {
      const icyName = res.headers.get('icy-name');
      return {
        tracks: [{
          id: '',
          url: res.url || rawUrl,
          title: (icyName || pathTitle || u.hostname).trim(),
          source: 'direct',
          pageUrl: rawUrl,
          directAudio: true,
        }],
        source: 'direct',
        label: icyName ? `Радио · ${icyName}` : 'Прямой аудиопоток',
      };
    }
  } catch {}

  return null;
}

// ---- Универсальный резолвер через yt-dlp (SoundCloud, Bandcamp, Twitch, VK, TikTok и др.) ----

async function resolveViaYtDlp(rawUrl, limit) {
  const host = hostnameOf(rawUrl);
  const guessedSource = detectSourceByHost(host);

  const attempt = async (useProxy) => {
    const args = extraArgs({ withCookies: false, useProxy, noPlaylist: false });
    args.push(
      '--yes-playlist',
      '--flat-playlist',
      '--playlist-end', String(limit),
      '--print', '%(id)s\t%(title)s\t%(webpage_url)s\t%(url)s\t%(extractor_key)s',
      '--',
      rawUrl,
    );
    return run(args, { timeout: 22000, needJs: false });
  };

  let res = await attempt(true);
  if ((res.timedOut || res.code !== 0) && process.env.YTDLP_PROXY) {
    // Например, VK или локальные сайты могут резать зарубежный прокси — пробуем напрямую.
    const directRes = await attempt(false);
    if (!directRes.timedOut && directRes.code === 0) res = directRes;
  }

  if (res.timedOut || res.code !== 0) {
    const errText = String(res.err || '');
    if (/unsupported url/i.test(errText)) {
      return { tracks: [], source: guessedSource, error: 'этот сайт не поддерживается для воспроизведения' };
    }
    if (/404|not found/i.test(errText)) {
      return { tracks: [], source: guessedSource, error: 'трек или страница не найдены (404)' };
    }
    if (/private|login|sign in|cookies|unauthorized/i.test(errText)) {
      return { tracks: [], source: guessedSource, error: 'трек закрыт или требует авторизацию на этом сервисе' };
    }
    return {
      tracks: [],
      source: guessedSource,
      error: res.timedOut ? 'таймаут загрузки ссылки' : 'не удалось извлечь аудио по этой ссылке',
    };
  }

  const tracks = [];
  const seen = new Set();
  for (const line of res.out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.includes('\t')) continue;
    const parts = trimmed.split('\t');
    const [rawId = '', rawTitle = '', rawWebpage = '', rawItemUrl = '', extractorKey = ''] = parts.map((s) =>
      s === 'NA' ? '' : s.trim(),
    );

    const itemUrl =
      (rawWebpage && /^https?:\/\//i.test(rawWebpage) ? rawWebpage : '') ||
      (rawItemUrl && /^https?:\/\//i.test(rawItemUrl) ? rawItemUrl : '') ||
      rawUrl;

    const src = detectSourceByHost(hostnameOf(itemUrl), extractorKey);
    const ytId = src === 'youtube' ? (videoId(itemUrl) || (/^[A-Za-z0-9_-]{11}$/.test(rawId) ? rawId : '')) : '';
    const dedupKey = ytId || itemUrl;
    if (!dedupKey || seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (ytId) {
      tracks.push({ id: ytId, title: rawTitle, source: 'youtube' });
    } else {
      tracks.push({
        id: '',
        url: itemUrl,
        title: rawTitle || host,
        source: src,
        pageUrl: itemUrl,
      });
    }
  }

  if (!tracks.length) {
    return { tracks: [], source: guessedSource, error: 'по ссылке не нашлось треков' };
  }

  const finalSource = tracks[0].source || guessedSource;
  const name = sourceLabel(finalSource);
  return {
    tracks,
    source: finalSource,
    label: tracks.length > 1 ? `${name} · плейлист (${tracks.length})` : name,
  };
}

// ---- Главная точка входа ----

export async function resolveUrl(rawInput, { limit = MAX_PLAYLIST_ITEMS } = {}) {
  const url = extractHttpUrl(rawInput);
  if (!url) return null;

  const host = hostnameOf(url);

  if (isYouTubeHost(host)) {
    if (isSingleYouTubeLink(url)) {
      const id = videoId(url);
      return { tracks: [{ id, title: '', source: 'youtube' }], source: 'youtube', label: 'YouTube' };
    }
    return resolveYouTubePlaylist(url, limit);
  }

  if (isSpotifyHost(host)) {
    return resolveSpotify(url, limit);
  }

  if (isYandexMusicHost(host)) {
    return resolveYandexMusic(url, limit);
  }

  if (isAppleMusicHost(host)) {
    return resolveAppleMusic(url, limit);
  }

  // Прямой аудиофайл (по расширению проверяем мгновенно, без yt-dlp).
  if (DIRECT_AUDIO_EXT_RE.test(new URL(url).pathname)) {
    return probeDirectAudio(url);
  }

  // Известные yt-dlp площадки отправляем сразу в yt-dlp (не тратим время на HEAD).
  const knownYtDlp = detectSourceByHost(host) !== 'external';
  if (!knownYtDlp) {
    const direct = await probeDirectAudio(url);
    if (direct) return direct;
  }

  return resolveViaYtDlp(url, limit);
}
