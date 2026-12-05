import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = path.resolve('data');
export const PLAYLISTS_FILE = path.join(DATA_DIR, 'playlists.json');

const YT_ID_IN_URL =
  /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;
const TRACK_TITLE = /Track `([^`]{1,200})`/g;

export const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();

export function coreKey(s) {
  return norm(s)
    .replace(/\\\*/g, '*')
    .replace(
      /[\[(](?:[^)\]]*(?:official|music\s*video|video|lyrics?|audio|visualizer|subtitles?|prod\.|feat\.|ft\.|remix|slowed|sped\s*up|hd|hq|4k)[^)\]]*)[\])]/gi,
      ' ',
    )
    .replace(/\b(?:prod\.?|feat\.?|ft\.)\s+[^|–—-]+$/gi, ' ')
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\s*[-–—]+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function trackDedupKey(track) {
  const titleCore = coreKey(track?.title || '');
  if (titleCore) return `core:${titleCore}`;
  if (track?.id) return `id:${track.id}`;
  if (track?.url) return `url:${track.url}`;
  return '';
}

function cleanTitle(raw) {
  return String(raw || '')
    .replace(/\\\*/g, '*')
    .replace(/\s+/g, ' ')
    .replace(/^[\s-|]+|[\s-|]+$/g, '')
    .trim();
}

export function loadPlaylists() {
  try {
    const raw = fs.readFileSync(PLAYLISTS_FILE, 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function savePlaylists(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PLAYLISTS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function extractFromMessage(msg) {
  const items = [];
  const seen = new Set();
  const push = (key, item) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  for (const e of msg.embeds ?? []) {
    const url = e.url || e.video?.url || e.thumbnail?.url || '';
    const m = String(url).match(YT_ID_IN_URL);
    if (m) {
      const title = cleanTitle(e.title || e.author?.name || '');
      const key = title ? `core:${coreKey(title) || norm(title)}` : `id:${m[1]}`;
      push(key, { id: m[1], title });
    }
  }

  const content = String(msg.content || '');
  const m = content.match(YT_ID_IN_URL);
  if (m) {
    push(`id:${m[1]}`, { id: m[1], title: '' });
  }

  for (const raw of content.matchAll(TRACK_TITLE)) {
    const title = cleanTitle(raw[1]);
    if (title) {
      push(`core:${coreKey(title) || norm(title)}`, { id: '', title });
    }
  }
  return items;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function scanChannel(channel, { limit = 1000 } = {}) {
  const counts = new Map();
  let before;
  let scanned = 0;

  while (scanned < limit) {
    const batch = await channel.messages.fetch({
      limit: Math.min(100, limit - scanned),
      cache: false,
      ...(before ? { before } : {}),
    });
    if (!batch.size) break;

    for (const msg of batch.values()) {
      for (const item of extractFromMessage(msg)) {
        const key = item.id
          ? (item.title && coreKey(item.title) ? `core:${coreKey(item.title)}` : `id:${item.id}`)
          : `core:${coreKey(item.title) || norm(item.title)}`;

        const existing = counts.get(key) || { id: item.id, title: item.title, count: 0 };
        existing.count += 1;
        if (!existing.id && item.id) existing.id = item.id;
        if (item.title && (!existing.title || existing.title.length < item.title.length)) {
          existing.title = item.title;
        }
        counts.set(key, existing);
      }
    }

    scanned += batch.size;
    before = batch.last().id;
    if (batch.size < 100 || scanned >= limit) break;
    await sleep(250);
  }

  return [...counts.values()]
    .sort((a, b) => b.count - a.count || String(a.id).localeCompare(String(b.id)))
    .map((t) => ({ id: t.id, title: t.title, count: t.count }));
}

export async function collectPlaylist(guild, channelId, { alias, limit = 1000, size = 25 }) {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    return { error: `канал ${channelId} не найден или не текстовый` };
  }

  const found = await scanChannel(channel, { limit });
  if (!found.length) {
    return { error: 'в истории этого канала не нашлось ни ссылок на YouTube, ни названий треков', scanned: 0 };
  }

  const top = found.slice(0, size);
  const all = loadPlaylists();
  all[alias] = top.map(({ id, title, count }) => ({ id, title, count }));
  savePlaylists(all);
  return { alias, channel: channel.name, scanned: found.length, top };
}
