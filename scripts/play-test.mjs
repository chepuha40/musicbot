// Проверка пути воспроизведения: плейлист → поиск по названию → скачивание → ffmpeg.
import 'dotenv/config';
import fs from 'node:fs';
import { loadPlaylists } from '../src/history.js';
import { ensureTrack, searchTrack, cacheStats } from '../src/ytdlp.js';

const alias = process.env.PLAYLIST_ALIAS || 'вайперы';
const list = (loadPlaylists()[alias] || []).slice(0, 2);
console.log('в плейлисте:', (loadPlaylists()[alias] || []).length);

for (const t of list) {
  const t0 = Date.now();
  const found = t.id ? { id: t.id, title: t.title } : await searchTrack(t.title);
  console.log(`\n${t.title}: найдено=${found?.id || 'НЕТ'} (${((Date.now() - t0) / 1000).toFixed(1)}с)`);
  if (!found?.id) continue;
  const file = await ensureTrack({ ...t, id: found.id });
  console.log(file ? `  скачано: ${file} ${(fs.statSync(file).size / 1048576).toFixed(1)} МБ` : '  СКАЧАТЬ НЕ ВЫШЛО');
}
console.log('\nкэш:', cacheStats());
