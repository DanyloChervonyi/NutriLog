import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import dotenv from 'dotenv';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const apiDirectory = resolve(scriptDirectory, '..');
const workspaceDirectory = resolve(apiDirectory, '..', '..');
const dumpDirectory = resolve(workspaceDirectory, '.cache', 'open-food-facts');
const dumpPath = resolve(dumpDirectory, 'openfoodfacts-products.jsonl.gz');
const partialDumpPath = dumpPath + '.part';
const chunkDirectory = dumpPath + '.chunks';
const assemblyPath = dumpPath + '.assembling';
const dumpUrl = 'https://static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz';
const downloadConcurrency = 8;
const chunkSize = 512_000_000;
const batchSize = 1_000;
const updateInterval = 100_000;
const limitArg = process.argv.find((argument) => argument.startsWith('--limit='));
const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : Number.POSITIVE_INFINITY;

dotenv.config({ path: resolve(workspaceDirectory, '.env') });

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be configured in the project .env');
if (!(limit > 0)) throw new Error('--limit must be a positive integer');

await downloadDump();
await importDump();

async function downloadDump() {
  if (existsSync(dumpPath)) {
    console.log(`Using existing dump: ${dumpPath}`);
    return;
  }

  mkdirSync(dumpDirectory, { recursive: true });
  const offset = existsSync(partialDumpPath) ? statSync(partialDumpPath).size : 0;
  console.log(offset > 0
    ? `Resuming dump download at ${(offset / 1_000_000_000).toFixed(2)} GB...`
    : 'Downloading the Open Food Facts JSONL dump...');

  const head = await fetch(dumpUrl, {
    method: 'HEAD',
    headers: { 'User-Agent': 'NutriLog/0.1.0', 'Accept-Encoding': 'identity' },
    redirect: 'follow',
  });
  const totalBytes = Number(head.headers.get('content-length'));
  if (!head.ok || !Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    throw new Error(`Could not determine dump size: HTTP ${head.status}`);
  }

  const disk = await statfs(dumpDirectory);
  const availableBytes = disk.bavail * disk.bsize;
  const rangeFiles = [];
  for (let start = offset; start < totalBytes; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, totalBytes - 1);
    rangeFiles.push({ start, end, path: resolve(chunkDirectory, `bytes-${start}-${end}.part`) });
  }
  const remainingBytes = totalBytes - offset + totalBytes;
  if (remainingBytes > availableBytes) {
    throw new Error(`Not enough free disk space for download and assembly: need ${(remainingBytes / 1_000_000_000).toFixed(1)} GB, have ${(availableBytes / 1_000_000_000).toFixed(1)} GB.`);
  }

  mkdirSync(chunkDirectory, { recursive: true });
  let nextRangeIndex = 0;
  let bytesDownloaded = rangeFiles.reduce((sum, range) => sum + (existsSync(range.path) ? statSync(range.path).size : 0), 0);
  let nextProgressAt = (Math.floor(bytesDownloaded / 1_000_000_000) + 1) * 1_000_000_000;
  const downloadRange = async ({ start, end, path }) => {
    const chunkLength = end - start + 1;
    for (let attempt = 1; attempt <= 30; attempt += 1) {
      let existingLength = existsSync(path) ? statSync(path).size : 0;
      if (existingLength === chunkLength) return;
      if (existingLength > chunkLength) {
        await unlink(path);
        existingLength = 0;
      }

      const rangeStart = start + existingLength;
      const headers = new Headers({
        'User-Agent': 'NutriLog/0.1.0',
        'Accept-Encoding': 'identity',
        Range: `bytes=${rangeStart}-${end}`,
      });

      try {
        const response = await fetch(head.url || dumpUrl, {
          headers,
          redirect: 'follow',
          signal: AbortSignal.timeout(600_000),
        });
        const contentRangeMatch = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        if (response.status !== 206 || !response.body || !contentRangeMatch
          || Number(contentRangeMatch[1]) !== rangeStart || Number(contentRangeMatch[2]) !== end
          || Number(contentRangeMatch[3]) !== totalBytes) {
          await response.body?.cancel();
          throw new Error(`Invalid range response for bytes ${rangeStart}-${end}: HTTP ${response.status}`);
        }

        const progress = new Transform({
          transform(chunk, _encoding, callback) {
            bytesDownloaded += chunk.length;
            if (bytesDownloaded >= nextProgressAt) {
              console.log(`Downloaded ${((offset + bytesDownloaded) / 1_000_000_000).toFixed(1)} GB / ${(totalBytes / 1_000_000_000).toFixed(1)} GB`);
              nextProgressAt += 1_000_000_000;
            }
            callback(null, chunk);
          },
        });
        const output = createWriteStream(path, { flags: existingLength > 0 ? 'a' : 'w' });
        await pipeline(Readable.fromWeb(response.body), progress, output);
        const finalLength = (await stat(path)).size;
        if (finalLength !== chunkLength) throw new Error(`Chunk ${start}-${end} is incomplete (${finalLength} of ${chunkLength} bytes).`);
        console.log(`Finished download range ${(start / 1_000_000_000).toFixed(2)}-${(end / 1_000_000_000).toFixed(2)} GB.`);
        return;
      } catch (error) {
        if (attempt === 30) throw error;
        const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
        console.warn(`Range ${start}-${end} paused (${error instanceof Error ? error.message : 'network error'}); retrying in ${Math.round(delayMs / 1_000)}s, attempt ${attempt}/10.`);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
      }
    }
  };
  const worker = async () => {
    while (nextRangeIndex < rangeFiles.length) {
      const range = rangeFiles[nextRangeIndex++];
      await downloadRange(range);
    }
  };
  await Promise.all(Array.from({ length: Math.min(downloadConcurrency, rangeFiles.length) }, worker));

  const orderedParts = [partialDumpPath, ...rangeFiles.map((range) => range.path)];
  const assembled = Readable.from((async function* readParts() {
    for (const path of orderedParts) {
      for await (const chunk of createReadStream(path)) yield chunk;
    }
  })());
  await pipeline(assembled, createWriteStream(assemblyPath, { flags: 'w' }));
  const actualBytes = (await stat(assemblyPath)).size;
  if (actualBytes !== totalBytes) throw new Error(`Assembled dump is incomplete (${actualBytes} of ${totalBytes} bytes).`);
  await rename(assemblyPath, dumpPath);
  await unlink(partialDumpPath);
  await rm(chunkDirectory, { recursive: true, force: true });
  console.log(`Downloaded ${(actualBytes / 1_000_000_000).toFixed(2)} GB to ${dumpPath}`);
}

async function importDump() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('SET statement_timeout = 0');

  const gzipStream = createReadStream(dumpPath).pipe(createGunzip());
  const lines = createInterface({ input: gzipStream, crlfDelay: Infinity });
  let batch = new Map();
  let rowsRead = 0;
  let rowsSkipped = 0;
  let rowsImported = 0;

  try {
    for await (const line of lines) {
      rowsRead += 1;
      try {
        const product = JSON.parse(line);
        const food = toFood(product);
        if (food) batch.set(food.external_id, food);
        else rowsSkipped += 1;
      } catch {
        rowsSkipped += 1;
      }

      if (batch.size >= batchSize) {
        rowsImported += await upsertBatch(client, [...batch.values()]);
        batch = new Map();
      }

      if (rowsRead % updateInterval === 0) {
        console.log(`Read ${rowsRead.toLocaleString()} rows; imported/updated ${rowsImported.toLocaleString()}, skipped ${rowsSkipped.toLocaleString()}.`);
      }
      if (rowsImported >= limit) break;
    }

    if (batch.size > 0) rowsImported += await upsertBatch(client, [...batch.values()]);
    console.log(`Import complete: read ${rowsRead.toLocaleString()}, imported/updated ${rowsImported.toLocaleString()}, skipped ${rowsSkipped.toLocaleString()}.`);
  } finally {
    lines.close();
    gzipStream.destroy();
    await client.end();
  }
}

function toFood(product) {
  if (product?.product_type && product.product_type !== 'food') return null;

  const externalId = firstText(product.code, product._id);
  const name = firstText(product.product_name, product.product_name_ru, product.product_name_uk, product.product_name_en);
  const imageUrl = getImageUrl(product);
  const nutrients = product.nutriments && typeof product.nutriments === 'object' ? product.nutriments : {};
  const caloriesKcal = numberValue(nutrients['energy-kcal_100g']);
  const caloriesKj = numberValue(nutrients.energy_100g);
  const calories = caloriesKcal ?? (caloriesKj === null ? null : caloriesKj / 4.184);
  const protein = numberValue(nutrients.proteins_100g);
  const fat = numberValue(nutrients.fat_100g);
  const carbs = numberValue(nutrients.carbohydrates_100g);

  if (!externalId || externalId.length > 64 || !name || !imageUrl || calories === null || calories > 1_000
    || protein === null || protein > 100 || fat === null || fat > 100 || carbs === null || carbs > 100) return null;

  const brand = firstText(product.brands)?.split(',')[0]?.trim().slice(0, 120) || null;
  const category = firstText(product.categories)?.split(',')[0]?.trim().slice(0, 80) || null;
  const sourceUrl = `https://world.openfoodfacts.org/product/${encodeURIComponent(externalId)}`;

  return {
    external_id: externalId,
    name: name.slice(0, 200),
    brand,
    category,
    image_url: imageUrl,
    source_url: sourceUrl,
    calories: roundTo(calories, 2),
    protein: roundTo(protein, 2),
    fat: roundTo(fat, 2),
    carbs: roundTo(carbs, 2),
    fiber: numberValue(nutrients.fiber_100g),
    sugar: numberValue(nutrients.sugars_100g),
  };
}

function getImageUrl(product) {
  const candidates = [
    product.image_front_small_url,
    product.image_small_url,
    product.image_front_url,
    product.image_url,
    product.selected_images?.front?.small,
    product.selected_images?.front?.display,
  ];
  for (const candidate of candidates) {
    const values = typeof candidate === 'string' ? [candidate] : candidate && typeof candidate === 'object' ? Object.values(candidate) : [];
    for (const value of values) {
      if (typeof value !== 'string') continue;
      try {
        const url = new URL(value.startsWith('//') ? `https:${value}` : value);
        if (url.protocol === 'https:' && url.hostname === 'images.openfoodfacts.org') return url.href.slice(0, 500);
      } catch {
        continue;
      }
    }
  }

  const images = product.images && typeof product.images === 'object' ? product.images : {};
  const code = firstText(product.code, product._id);
  if (!code || !/^\d+$/.test(code)) return null;
  const normalizedCode = code.padStart(13, '0');
  const productPath = `${normalizedCode.slice(0, 3)}/${normalizedCode.slice(3, 6)}/${normalizedCode.slice(6, 9)}/${normalizedCode.slice(9)}`;
  const language = firstText(product.lang);
  const imageKeys = Object.keys(images).filter((key) => /^front(?:_[a-z]{2})?$/.test(key));
  imageKeys.sort((left, right) => {
    const rank = (key) => key === `front_${language}` ? 0 : key === 'front_en' ? 1 : key === 'front' ? 2 : 3;
    return rank(left) - rank(right);
  });

  for (const key of imageKeys) {
    const image = images[key];
    const revision = typeof image?.rev === 'number' ? String(image.rev) : firstText(image?.rev);
    if (!revision) continue;
    const sizes = image?.sizes && typeof image.sizes === 'object' ? image.sizes : {};
    const size = ['200', '100', '400', 'full'].find((candidate) => candidate in sizes);
    if (!size) continue;
    return `https://images.openfoodfacts.org/images/products/${productPath}/${key}.${revision}.${size}.jpg`;
  }
  return null;
}

function firstText(...values) {
  return values.find((value) => typeof value === 'string' && value.trim().length > 0)?.trim() ?? null;
}

function numberValue(value) {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function upsertBatch(client, foods) {
  const result = await client.query(
    `WITH batch AS (
       SELECT DISTINCT ON (external_id) *
       FROM jsonb_to_recordset($1::jsonb) AS food(
         external_id text, name text, brand text, category text, image_url text, source_url text,
         calories numeric, protein numeric, fat numeric, carbs numeric, fiber numeric, sugar numeric
       )
       ORDER BY external_id
     )
     INSERT INTO foods (
       id, name, brand, category, external_id, image_url, source_url,
       calories, protein, fat, carbs, fiber, sugar, is_verified, created_at, updated_at
     )
     SELECT
       gen_random_uuid(), LEFT(name, 200), LEFT(brand, 120), LEFT(category, 80), external_id,
       LEFT(image_url, 500), LEFT(source_url, 500), calories, protein, fat, carbs, fiber, sugar,
       false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
     FROM batch
     ON CONFLICT (external_id) DO UPDATE SET
       name = EXCLUDED.name,
       brand = EXCLUDED.brand,
       category = EXCLUDED.category,
       image_url = EXCLUDED.image_url,
       source_url = EXCLUDED.source_url,
       calories = EXCLUDED.calories,
       protein = EXCLUDED.protein,
       fat = EXCLUDED.fat,
       carbs = EXCLUDED.carbs,
       fiber = EXCLUDED.fiber,
       sugar = EXCLUDED.sugar,
       updated_at = CURRENT_TIMESTAMP`,
    [JSON.stringify(foods)],
  );
  return result.rowCount ?? 0;
}
