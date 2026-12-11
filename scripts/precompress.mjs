// Writes .br and .gz siblings for text assets in dist/client/assets so the server can send
// pre-compressed bytes (http-app.ts) without compressing on every request.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const dir = process.argv[2] ?? 'dist/client/assets';
const COMPRESSIBLE = /\.(js|css|svg|json|html|txt)$/;
const MIN_BYTES = 1024;

let saved = 0;
for (const name of readdirSync(dir)) {
  if (!COMPRESSIBLE.test(name)) continue;
  const file = join(dir, name);
  const raw = readFileSync(file);
  if (statSync(file).size < MIN_BYTES) continue;
  const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  const gz = gzipSync(raw, { level: 9 });
  writeFileSync(`${file}.br`, br);
  writeFileSync(`${file}.gz`, gz);
  saved += raw.length - br.length;
}
console.log(`precompress: ${(saved / 1024).toFixed(1)} KB saved with brotli in ${dir}`);
