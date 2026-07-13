// каноническое сдерживание путей статических серверов: decode → normalize → realpath →
// проверка принадлежности корню; побеждает и sibling-prefix (/root-secret), и симлинки
import { realpath } from 'node:fs/promises';
import path from 'node:path';

// абсолютный реальный путь внутри root или null (не существует/вышел за корень).
export async function safeResolve(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null; // битые %-последовательности
  }
  if (decoded.includes('\0')) return null;
  const candidate = path.normalize(path.join(root, decoded));
  let realRoot;
  let realCandidate;
  try {
    realRoot = await realpath(root);
  } catch {
    return null;
  }
  try {
    realCandidate = await realpath(candidate);
  } catch {
    return null; // несуществующий файл или повисший симлинк
  }
  const relative = path.relative(realRoot, realCandidate);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return null;
  }
  return realCandidate;
}
