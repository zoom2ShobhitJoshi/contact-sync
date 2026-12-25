import fs from 'node:fs';
import path from 'node:path';

/**
 * Writes through a temporary file so a crash never leaves a half-written file.
 * With `backup`, the previous version is kept beside it as `<file>.bak`.
 */
export function writeFileAtomic(
  file: string,
  data: string,
  options: {backup?: boolean} = {},
): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, data, {encoding: 'utf8', mode: 0o600});
  if (options.backup && fs.existsSync(file)) {
    fs.renameSync(file, `${file}.bak`);
  }
  fs.renameSync(temp, file);
}
