// npm 12 блокирует install-скрипты зависимостей, поэтому ffmpeg-static
// может остаться без бинарника. Проверяем и докачиваем руками.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const pkgDir = path.join(root, 'node_modules', 'ffmpeg-static');
const exe = path.join(pkgDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

if (fs.existsSync(exe)) {
  console.log('[postinstall] ffmpeg на месте');
  process.exit(0);
}
if (!fs.existsSync(pkgDir)) {
  console.log('[postinstall] ffmpeg-static не установлен, пропускаю');
  process.exit(0);
}
try {
  execFileSync(process.execPath, [path.join(pkgDir, 'install.js')], { cwd: pkgDir, stdio: 'inherit' });
  console.log('[postinstall] ffmpeg скачан');
} catch (e) {
  console.error('[postinstall] не смог скачать ffmpeg:', e?.message || e);
}
