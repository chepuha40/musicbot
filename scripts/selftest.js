// Самопроверка без токена: yt-dlp, ffmpeg, скачивание, кэш, голосовые модули.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import 'dotenv/config';
import ffmpegPath from 'ffmpeg-static';
import { ensureTrack, searchTrack, trackFromUrl, CACHE_DIR } from '../src/ytdlp.js';

const ok = (m) => console.log('OK   ' + m);
const bad = (m) => { console.log('FAIL ' + m); process.exitCode = 1; };

console.log('ffmpeg:', ffmpegPath, fs.existsSync(ffmpegPath) ? '(есть)' : '(НЕТ)');
if (!fs.existsSync(ffmpegPath)) bad('ffmpeg-static не скачан: node node_modules/ffmpeg-static/install.js');

try {
  await import('@discordjs/voice');
  await import('@noble/ciphers/chacha');
  await import('opusscript');
  const { default: OpusScript } = await import('opusscript');
  new OpusScript(48000, 2);
  ok('голосовые модули грузятся, opus-энкодер создаётся');
} catch (e) {
  bad('голосовые модули: ' + e.message);
}

const q = process.argv[2] || 'ytsearch1:Miyagi Captain';
const track = await searchTrack(q.replace(/^ytsearch\d+:/, ''));
if (!track) {
  bad('поиск через yt-dlp не дал результата (YouTube режет? попробуй YTDLP_PROXY)');
} else {
  ok(`поиск: ${track.id} — ${track.title}`);
  const file = await ensureTrack(track);
  if (!file) {
    bad('скачивание не удалось');
  } else {
    const mb = (fs.statSync(file).size / 1048576).toFixed(1);
    ok(`скачано: ${file} (${mb} MB)`);
    try {
      const out = execFileSync(ffmpegPath, ['-hide_banner', '-i', file, '-f', 'null', '-'], {
        encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 60000,
      });
      ok('ffmpeg декодирует файл');
    } catch (e) {
      const txt = String(e.stderr || e.message);
      if (/Output file is empty|At least one output file/i.test(txt)) ok('ffmpeg декодирует файл');
      else bad('ffmpeg не смог прочитать файл: ' + txt.split('\n').slice(-2).join(' '));
    }
  }
}

console.log('кэш:', CACHE_DIR, fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR).length + ' файлов' : 'пусто');
