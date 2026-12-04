// Собирает плейлист из истории канала через REST, без запуска гейтвея бота.
// Запуск: node scripts/collect.mjs
import fs from 'node:fs';
import path from 'node:path';
import { scanChannel, savePlaylists, loadPlaylists } from '../src/history.js';

const env = Object.fromEntries(
  fs.readFileSync(path.resolve('.env'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
    }),
);

const TOKEN = env.DISCORD_TOKEN;
const CHANNEL = env.MUSIC_CHANNEL_ID;
const ALIAS = env.PLAYLIST_ALIAS || 'вайперы';
const SIZE = Number(env.PLAYLIST_SIZE || 25);
const LIMIT = Number(env.HISTORY_LIMIT || 1000);
if (!TOKEN || !CHANNEL) throw new Error('нет DISCORD_TOKEN или MUSIC_CHANNEL_ID в .env');

async function api(p) {
  const res = await fetch(`https://discord.com/api/v10${p}`, {
    headers: { Authorization: `Bot ${TOKEN}`, 'User-Agent': 'DiscordBot (https://hermes.local, 1.0)' },
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

// Поддельный канал: scanChannel зовёт messages.fetch({limit, before}) — отдаём REST-страницы.
const channel = {
  isTextBased: () => true,
  name: 'music',
  messages: {
    fetch: async ({ limit = 100, before } = {}) => {
      const page = await api(`/channels/${CHANNEL}/messages?limit=${Math.min(100, limit)}${before ? `&before=${before}` : ''}`);
      return { size: page.length, values: () => page.values(), last: () => page[page.length - 1] };
    },
  },
};

const found = await scanChannel(channel, { limit: LIMIT });
const top = found.slice(0, SIZE);
if (!top.length) {
  console.log('ничего не нашлось');
  process.exit(1);
}
const all = loadPlaylists();
all[ALIAS] = top;
savePlaylists(all);

console.log(`плейлист «${ALIAS}»: ${top.length} из ${found.length} уникальных`);
for (const [i, t] of top.entries()) {
  console.log(` ${String(i + 1).padStart(2)}. ${t.count}x  ${t.title || t.id}`);
}
