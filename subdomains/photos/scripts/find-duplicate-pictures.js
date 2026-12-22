// Finds duplicate and near-duplicate pictures and writes a JSON report.
//
//   npm run find-duplicates -- [options]
//
// Options:
//   --dir <path>         Folder to scan, recursively (default: pictures-source)
//   --out <path>         Report file (default: local/pictures-duplicates.json)
//   --threshold <n>      Max perceptual-hash distance, 0-64, to call two pictures
//                        near-duplicates (default: 10). Lower is stricter.
//   --cache <path>       Hash cache, so reruns skip unchanged files
//                        (default: local/picture-hash-cache.json)
//   --concurrency <n>    Images decoded at once (default: number of CPUs)
//
// How it works:
//   - Exact duplicates: files with the same SHA-256 of their bytes.
//   - Near-duplicates: each image is EXIF-rotated, shrunk to 32x32 grayscale and
//     given a 64-bit perceptual hash (pHash, from a DCT) and a difference hash
//     (dHash). Two images match when their pHash Hamming distance is within
//     --threshold. This catches resized, recompressed, re-exported and slightly
//     edited copies, plus burst shots that are nearly identical.
//   - Matches are grouped transitively, and each group suggests a file to keep
//     (most pixels, then largest file).
//
// Requires: npm install --save-dev sharp

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Defaults are relative to this project (subdomains/photos), wherever you run it from.
const PROJECT = path.resolve(__dirname, '..');

let sharp;
function loadSharp() {
  try {
    sharp = require('sharp');
  } catch {
    console.error('This script needs sharp. Install it with: npm install --save-dev sharp');
    process.exit(1);
  }
}

const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.tif', '.tiff', '.avif', '.heic', '.heif',
]);
const CACHE_VERSION = 1;

function parseArgs(argv) {
  const options = {
    dir: path.join(PROJECT, 'pictures-source'),
    out: path.join(PROJECT, 'local/pictures-duplicates.json'),
    threshold: 10,
    cache: path.join(PROJECT, 'local/picture-hash-cache.json'),
    concurrency: os.cpus().length,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in options)) {
      console.error(`Unknown option: ${argv[i]}`);
      process.exit(1);
    }
    const value = argv[++i];
    options[key] = typeof options[key] === 'number' ? Number(value) : value;
  }
  if (!(options.threshold >= 0 && options.threshold <= 64)) {
    console.error('--threshold must be between 0 and 64');
    process.exit(1);
  }
  return options;
}

function listImages(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listImages(full));
    else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

// ---- Hashing ---------------------------------------------------------------

const DCT_SIZE = 32;
const HASH_SIZE = 8;

// Precomputed DCT-II cosine table: COS[u][x] = cos((2x+1) u pi / 2N)
const COS = Array.from({ length: HASH_SIZE }, (_, u) =>
  Float64Array.from({ length: DCT_SIZE }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_SIZE))),
);

// 64 booleans -> 16 hex chars
function bitsToHex(bits) {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    hex += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
  }
  return hex;
}

// pHash: 2-D DCT of a 32x32 grayscale image, keep the top-left 8x8 low
// frequencies, set each bit by whether it is above the median (DC term excluded
// from the median so overall brightness doesn't skew it).
function perceptualHash(pixels) {
  const coeffs = new Float64Array(HASH_SIZE * HASH_SIZE);
  // Rows first: rowDct[y][u]
  const rowDct = new Float64Array(DCT_SIZE * HASH_SIZE);
  for (let y = 0; y < DCT_SIZE; y++) {
    for (let u = 0; u < HASH_SIZE; u++) {
      let sum = 0;
      for (let x = 0; x < DCT_SIZE; x++) sum += pixels[y * DCT_SIZE + x] * COS[u][x];
      rowDct[y * HASH_SIZE + u] = sum;
    }
  }
  for (let v = 0; v < HASH_SIZE; v++) {
    for (let u = 0; u < HASH_SIZE; u++) {
      let sum = 0;
      for (let y = 0; y < DCT_SIZE; y++) sum += rowDct[y * HASH_SIZE + u] * COS[v][y];
      coeffs[v * HASH_SIZE + u] = sum;
    }
  }
  const sorted = Array.from(coeffs.subarray(1)).sort((a, b) => a - b);
  const median = (sorted[31] + sorted[32]) / 2;
  return bitsToHex(Array.from(coeffs, (c) => (c > median ? 1 : 0)));
}

// dHash: on a 9x8 image, is each pixel brighter than its right neighbour?
function differenceHash(pixels) {
  const bits = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits.push(pixels[y * 9 + x] > pixels[y * 9 + x + 1] ? 1 : 0);
  }
  return bitsToHex(bits);
}

async function hashImage(file) {
  const buffer = await fs.promises.readFile(file);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  // .rotate() with no args applies EXIF orientation, so a rotated copy still matches.
  const base = sharp(buffer, { failOn: 'none' }).rotate();
  const meta = await base.metadata();
  // EXIF orientations 5-8 are 90-degree rotations, which swap width and height.
  const swap = (meta.orientation || 1) >= 5;
  const width = swap ? meta.height : meta.width;
  const height = swap ? meta.width : meta.height;
  const gray = base.clone().greyscale();
  const small = await gray.clone().resize(DCT_SIZE, DCT_SIZE, { fit: 'fill' }).raw().toBuffer();
  const tiny = await gray.clone().resize(9, 8, { fit: 'fill' }).raw().toBuffer();

  return {
    sha256,
    width,
    height,
    phash: perceptualHash(small),
    dhash: differenceHash(tiny),
  };
}

// ---- Comparison ------------------------------------------------------------

function popcount32(n) {
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function hexToWords(hex) {
  return [parseInt(hex.slice(0, 8), 16), parseInt(hex.slice(8, 16), 16)];
}

function hamming(a, b) {
  return popcount32(a[0] ^ b[0]) + popcount32(a[1] ^ b[1]);
}

class UnionFind {
  constructor(n) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i) {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]];
      i = this.parent[i];
    }
    return i;
  }
  union(a, b) {
    this.parent[this.find(a)] = this.find(b);
  }
}

// ---- Main ------------------------------------------------------------------

async function runPool(items, concurrency, worker) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) await worker(items[next++]);
    }),
  );
}

function loadCache(cachePath) {
  try {
    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (cache.version === CACHE_VERSION) return cache.entries;
  } catch {}
  return {};
}

async function main() {
  loadSharp();
  const options = parseArgs(process.argv.slice(2));
  const dir = path.resolve(options.dir);
  const files = listImages(dir).sort();
  console.log(`Found ${files.length} images in ${dir}`);

  const cache = loadCache(options.cache);
  const records = [];
  const errors = [];
  let done = 0;

  sharp.concurrency(1); // parallelism comes from the pool below instead
  await runPool(files, options.concurrency, async (file) => {
    const relative = path.relative(dir, file);
    const stat = await fs.promises.stat(file);
    const cached = cache[relative];
    let hashes;
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      hashes = cached;
    } else {
      try {
        hashes = await hashImage(file);
        cache[relative] = { size: stat.size, mtimeMs: stat.mtimeMs, ...hashes };
      } catch (err) {
        errors.push({ file: relative, error: err.message });
      }
    }
    if (hashes) {
      records.push({
        file: relative,
        bytes: stat.size,
        width: hashes.width,
        height: hashes.height,
        sha256: hashes.sha256,
        phash: hashes.phash,
        dhash: hashes.dhash,
      });
    }
    if (++done % 100 === 0 || done === files.length) {
      process.stdout.write(`\rHashed ${done}/${files.length}`);
    }
  });
  process.stdout.write('\n');
  fs.mkdirSync(path.dirname(options.cache), { recursive: true });
  fs.writeFileSync(options.cache, JSON.stringify({ version: CACHE_VERSION, entries: cache }));

  records.sort((a, b) => a.file.localeCompare(b.file));

  // Compare every pair. 64-bit Hamming distance is cheap, so this is fine for
  // tens of thousands of images.
  const phashWords = records.map((r) => hexToWords(r.phash));
  const dhashWords = records.map((r) => hexToWords(r.dhash));
  const uf = new UnionFind(records.length);
  const matches = [];
  for (let i = 0; i < records.length; i++) {
    for (let j = i + 1; j < records.length; j++) {
      const exact = records[i].sha256 === records[j].sha256;
      const phashDistance = hamming(phashWords[i], phashWords[j]);
      if (exact || phashDistance <= options.threshold) {
        uf.union(i, j);
        matches.push({ i, j, exact, phashDistance, dhashDistance: hamming(dhashWords[i], dhashWords[j]) });
      }
    }
  }

  const groupsByRoot = new Map();
  for (const match of matches) {
    const root = uf.find(match.i);
    if (!groupsByRoot.has(root)) groupsByRoot.set(root, { members: new Set(), pairs: [] });
    const group = groupsByRoot.get(root);
    group.members.add(match.i).add(match.j);
    group.pairs.push(match);
  }

  const groups = [...groupsByRoot.values()].map((group) => {
    const members = [...group.members]
      .map((i) => records[i])
      .sort((a, b) => b.width * b.height - a.width * a.height || b.bytes - a.bytes || a.file.localeCompare(b.file));
    const allExact = group.pairs.every((p) => p.exact) && new Set(members.map((m) => m.sha256)).size === 1;
    return {
      type: allExact ? 'exact' : 'near',
      suggestedKeep: members[0].file,
      maxPhashDistance: Math.max(...group.pairs.map((p) => p.phashDistance)),
      files: members.map(({ file, bytes, width, height, sha256 }) => ({ file, bytes, width, height, sha256 })),
      pairs: group.pairs
        .map((p) => ({
          a: records[p.i].file,
          b: records[p.j].file,
          exact: p.exact,
          phashDistance: p.phashDistance,
          dhashDistance: p.dhashDistance,
        }))
        .sort((x, y) => x.phashDistance - y.phashDistance),
    };
  });
  groups.sort((a, b) => (a.type === b.type ? b.files.length - a.files.length : a.type === 'exact' ? -1 : 1));

  const exactGroups = groups.filter((g) => g.type === 'exact');
  const report = {
    generatedAt: new Date().toISOString(),
    directory: dir,
    threshold: options.threshold,
    summary: {
      imagesScanned: records.length,
      unreadable: errors.length,
      groups: groups.length,
      exactGroups: exactGroups.length,
      nearGroups: groups.length - exactGroups.length,
      filesInGroups: groups.reduce((n, g) => n + g.files.length, 0),
      removableIfKeepingOnePerGroup: groups.reduce((n, g) => n + g.files.length - 1, 0),
      bytesReclaimableFromExactDuplicates: exactGroups.reduce(
        (n, g) => n + g.files.slice(1).reduce((m, f) => m + f.bytes, 0),
        0,
      ),
    },
    groups,
    errors,
  };

  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    `${groups.length} groups (${exactGroups.length} exact, ${groups.length - exactGroups.length} near) ` +
      `covering ${report.summary.filesInGroups} files. Report written to ${options.out}`,
  );
  if (errors.length) console.log(`${errors.length} files could not be read; see "errors" in the report.`);
}

module.exports = { perceptualHash, differenceHash, hamming, hexToWords };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
