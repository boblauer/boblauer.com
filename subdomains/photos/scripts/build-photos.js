// Resizes the photo library into web-sized copies and writes the gallery manifest.
//
//   npm run build:photos -- [options]
//
// Options:
//   --dir <path>         Folder of originals (default: pictures-source)
//   --out <path>         Output folder (default: photos-out)
//   --only <prefix>      Only process files whose name starts with this, e.g. 2014 or 2014-06.
//                        Photos processed in earlier runs stay in the manifest.
//   --no-originals       Leave originals out of the manifest and the upload plan.
//   --concurrency <n>    Photos processed at once (default: half the CPUs)
//
// For each photo it writes, under --out:
//   thumb/<id>.<hash>.webp     at most 480px tall (1200px wide for panoramas), for the grid
//   display/<id>.<hash>.webp   at most 2048px on the long side, for the full-screen view
// Both are rotated upright and carry no metadata, so no GPS location or camera details.
// Originals are not copied: the upload script sends them byte for byte from --dir.
//
// <hash> is the start of the original's SHA-256, so a photo's URLs change only when the
// photo does, and the Worker can tell browsers to cache them forever.
//
// It also writes:
//   photos.json        the manifest the gallery loads (uploaded to the bucket)
//   upload-plan.json   every bucket key and the local file it comes from (used by upload-photos.js)
//   .cache.json        lets reruns skip photos that haven't changed
//
// A photo's date comes from its file name (YYYY-MM-DDTHH-MM-SS, optionally prefixed with x
// and suffixed with _n). Files whose name doesn't parse fall back to the file's modified time.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const sharp = require('sharp');

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png']);
const THUMB = { width: 1200, height: 480, quality: 70 };
const DISPLAY = { size: 2048, quality: 80 };
// Bump when the resize settings change, so every photo is regenerated.
const SETTINGS_VERSION = 1;

const CONTENT_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };

function parseArgs(argv) {
  const projectDir = path.resolve(__dirname, '..');
  const args = {
    dir: path.resolve(projectDir, 'pictures-source'),
    out: path.resolve(projectDir, 'photos-out'),
    only: null,
    originals: true,
    concurrency: Math.max(1, Math.floor(os.availableParallelism() / 2)),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--dir') args.dir = path.resolve(value());
    else if (arg === '--out') args.out = path.resolve(value());
    else if (arg === '--only') args.only = value();
    else if (arg === '--no-originals') args.originals = false;
    else if (arg === '--concurrency') args.concurrency = Math.max(1, Number.parseInt(value(), 10) || 1);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return args;
}

function dateFromName(name, stat) {
  const m = /^x?(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(name);
  if (m) return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  return stat.mtime.toISOString().slice(0, 19);
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

async function processPhoto(file, name, stat, out) {
  const id = path.parse(name).name;
  const ext = path.extname(name).toLowerCase();
  const bytes = await fs.promises.readFile(file);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 10);

  const thumbKey = `thumb/${id}.${hash}.webp`;
  const displayKey = `display/${id}.${hash}.webp`;

  // .rotate() with no angle applies the EXIF orientation; output carries no metadata.
  const display = await sharp(bytes, { failOn: 'none' })
    .rotate()
    .resize({ width: DISPLAY.size, height: DISPLAY.size, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: DISPLAY.quality })
    .toBuffer({ resolveWithObject: true });

  // The thumbnail is made from the display copy, which is much faster to decode.
  const thumb = await sharp(display.data)
    .resize({ width: THUMB.width, height: THUMB.height, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: THUMB.quality })
    .toBuffer({ resolveWithObject: true });

  const { dominant } = await sharp(thumb.data).stats();
  const color = `#${[dominant.r, dominant.g, dominant.b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;

  await fs.promises.writeFile(path.join(out, displayKey), display.data);
  await fs.promises.writeFile(path.join(out, thumbKey), thumb.data);

  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    settings: SETTINGS_VERSION,
    source: name,
    id,
    date: dateFromName(name, stat),
    // Dimensions of the upright display copy: the grid only needs the aspect ratio,
    // and the full-screen view shows this exact size.
    w: display.info.width,
    h: display.info.height,
    color,
    thumb: thumbKey,
    display: displayKey,
    original: `original/${id}.${hash}${ext}`,
    originalBytes: stat.size,
    contentType: CONTENT_TYPES[ext],
  };
}

function isCurrent(entry, stat, out) {
  return (
    entry &&
    entry.settings === SETTINGS_VERSION &&
    entry.size === stat.size &&
    entry.mtimeMs === stat.mtimeMs &&
    fs.existsSync(path.join(out, entry.thumb)) &&
    fs.existsSync(path.join(out, entry.display))
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.dir)) throw new Error(`Picture folder not found: ${args.dir}`);

  fs.mkdirSync(path.join(args.out, 'thumb'), { recursive: true });
  fs.mkdirSync(path.join(args.out, 'display'), { recursive: true });

  const cacheFile = path.join(args.out, '.cache.json');
  const cache = loadJson(cacheFile, {});

  const names = fs
    .readdirSync(args.dir)
    .filter((n) => !n.startsWith('.') && IMAGE_EXTENSIONS.has(path.extname(n).toLowerCase()))
    .sort();

  const todo = [];
  let skipped = 0;
  for (const name of names) {
    if (args.only && !name.startsWith(args.only) && !name.replace(/^x/, '').startsWith(args.only)) continue;
    const file = path.join(args.dir, name);
    const stat = fs.statSync(file);
    if (isCurrent(cache[name], stat, args.out)) skipped++;
    else todo.push({ name, file, stat });
  }

  console.log(
    `${names.length} photos in ${args.dir}; ${todo.length} to process, ${skipped} unchanged` +
      (args.only ? ` (only ${args.only}*)` : '')
  );

  const failures = [];
  let done = 0;
  let next = 0;
  const started = Date.now();
  const worker = async () => {
    while (next < todo.length) {
      const { name, file, stat } = todo[next++];
      try {
        cache[name] = await processPhoto(file, name, stat, args.out);
      } catch (err) {
        failures.push({ name, error: err.message });
      }
      done++;
      if (done % 25 === 0 || done === todo.length) {
        const rate = done / ((Date.now() - started) / 1000);
        const left = Math.round((todo.length - done) / rate);
        process.stdout.write(`\r  ${done}/${todo.length}  ${rate.toFixed(1)}/s  ~${left}s left   `);
        writeJson(cacheFile, cache);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(args.concurrency, todo.length) }, worker));
  if (todo.length) process.stdout.write('\n');
  writeJson(cacheFile, cache);

  // The manifest covers every photo still in the folder that has been processed,
  // in this run or an earlier one.
  const present = new Set(names);
  const entries = Object.entries(cache)
    .filter(([name]) => present.has(name))
    .map(([, e]) => e)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  const photos = entries.map((e) => ({
    id: e.id,
    date: e.date,
    w: e.w,
    h: e.h,
    color: e.color,
    thumb: e.thumb,
    display: e.display,
    ...(args.originals ? { original: e.original, originalBytes: e.originalBytes } : {}),
  }));

  const complete = entries.length === names.length;
  writeJson(path.join(args.out, 'photos.json'), {
    generatedAt: new Date().toISOString(),
    count: photos.length,
    photos,
  });

  const files = [];
  for (const e of entries) {
    files.push({ key: e.thumb, file: path.join(args.out, e.thumb), contentType: 'image/webp' });
    files.push({ key: e.display, file: path.join(args.out, e.display), contentType: 'image/webp' });
    if (args.originals) {
      files.push({ key: e.original, file: path.join(args.dir, e.source), contentType: e.contentType });
    }
  }
  writeJson(path.join(args.out, 'upload-plan.json'), {
    generatedAt: new Date().toISOString(),
    // Only a complete plan may be used to delete stale objects from the bucket.
    complete,
    manifest: path.join(args.out, 'photos.json'),
    files,
  });

  console.log(
    `Manifest: ${photos.length} of ${names.length} photos${complete ? '' : ' (not complete yet)'}` +
      `${args.originals ? '' : ', originals left out'}.`
  );
  if (failures.length) {
    console.log(`${failures.length} could not be read:`);
    for (const f of failures) console.log(`  ${f.name}: ${f.error}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
