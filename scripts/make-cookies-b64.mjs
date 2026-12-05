// Превращает cookies.txt в base64-строку для переменной YTDLP_COOKIES_B64 на хостинге.
// Использование: node scripts/make-cookies-b64.mjs cookies.txt
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2] || 'cookies.txt';
if (!fs.existsSync(file)) {
  console.error(`Нет файла ${path.resolve(file)}`);
  console.error('Экспортируй куки из браузера расширением "Get cookies.txt LOCALLY" и сохрани как cookies.txt');
  process.exit(1);
}

const raw = fs.readFileSync(file, 'utf8');
if (!raw.includes('youtube.com')) {
  console.error('В файле нет куков youtube.com, похоже не тот экспорт.');
  process.exit(1);
}

const b64 = Buffer.from(raw, 'utf8').toString('base64');
fs.writeFileSync('cookies.txt.b64', b64, 'utf8');
console.log(`Готово: cookies.txt.b64 (${b64.length} символов, куков: ${raw.split('\n').filter((l) => l.trim() && !l.startsWith('#')).length})`);
console.log('Вставь содержимое cookies.txt.b64 в переменную YTDLP_COOKIES_B64 в панели хостинга.');
