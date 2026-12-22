// Makes a cover thumbnail for each yearbook and writes the list page.
//
//   npm run build -- [--dir yearbooks-source] [--out yearbooks-out]
//
// For each PDF in --dir (named by year, e.g. 1969.pdf) it renders the first page with macOS's
// sips and writes, under --out:
//   thumb/<year>.<hash>.webp      300px tall, for the list page
//   thumb/<year>.<hash>@2x.webp   600px tall, for high-density screens
// <hash> is the start of the PDF's SHA-256, so URLs change only when a yearbook does, and the
// Worker can tell browsers to cache them forever. The PDF itself is uploaded as is, as
// pdf/<year>.<hash>.pdf.
//
// It also writes:
//   public/index.html               the list page, oldest first (deployed with the Worker)
//   <out>/upload-plan.json          every bucket key and the local file it comes from
//   <out>/.cache.json               lets reruns skip yearbooks that haven't changed

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const sharp = require('sharp');

const PROJECT = path.resolve(__dirname, '..');
const THUMB_HEIGHT = 300;
const SETTINGS_VERSION = 1; // bump when the thumbnail settings change, to remake them all

function parseArgs(argv) {
  const args = { dir: path.join(PROJECT, 'yearbooks-source'), out: path.join(PROJECT, 'yearbooks-out') };
  for (let i = 0; i < argv.length; i++) {
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`);
      return v;
    };
    if (argv[i] === '--dir') args.dir = path.resolve(value());
    else if (argv[i] === '--out') args.out = path.resolve(value());
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  return args;
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex').slice(0, 10)))
      .on('error', reject);
  });
}

async function processYearbook(file, title, stat, out) {
  const hash = await sha256(file);
  const base = `thumb/${title}.${hash}`;

  // sips renders a PDF's first page.
  const cover = path.join(out, 'tmp', `${title}.png`);
  fs.mkdirSync(path.dirname(cover), { recursive: true });
  execFileSync('sips', ['-s', 'format', 'png', file, '--out', cover], { stdio: 'pipe' });

  let width = 0;
  for (const [suffix, height] of [['', THUMB_HEIGHT], ['@2x', THUMB_HEIGHT * 2]]) {
    const info = await sharp(cover)
      .flatten({ background: '#ffffff' })
      .resize({ height, withoutEnlargement: false })
      .webp({ quality: 80 })
      .toFile(path.join(out, `${base}${suffix}.webp`));
    if (!suffix) width = info.width;
  }
  fs.unlinkSync(cover);

  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    settings: SETTINGS_VERSION,
    title,
    pdf: `pdf/${title}.${hash}.pdf`,
    thumb: `${base}.webp`,
    thumb2x: `${base}@2x.webp`,
    width,
    height: THUMB_HEIGHT,
  };
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const url = (key) => `/files/${key.split('/').map(encodeURIComponent).join('/')}`;

function formatBytes(n) {
  return n < 1024 ** 3 ? `${Math.round(n / 1024 ** 2)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`;
}

function writePage(entries) {
  const cards = entries
    .map((e) => {
      const t = escapeHtml(e.title);
      return `      <li>
        <a class="book" href="${url(e.pdf)}" title="Open the ${t} yearbook (${formatBytes(e.size)} PDF)">
          <img src="${url(e.thumb)}" srcset="${url(e.thumb)} 1x, ${url(e.thumb2x)} 2x" width="${e.width}" height="${e.height}" alt="${t} yearbook cover" loading="lazy" />
          <span class="year">${t}</span>
        </a>
      </li>`;
    })
    .join('\n');
  const template = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8');
  const html = template
    .replace('{{COUNT}}', `${entries.length} yearbook${entries.length === 1 ? '' : 's'}`)
    .replace('{{CARDS}}', cards);
  fs.writeFileSync(path.join(PROJECT, 'public', 'index.html'), html);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.dir)) throw new Error(`Yearbook folder not found: ${args.dir}`);
  fs.mkdirSync(path.join(args.out, 'thumb'), { recursive: true });

  const cacheFile = path.join(args.out, '.cache.json');
  const cache = readJson(cacheFile, {});

  // Oldest first: titles are years, and sort as numbers when they are.
  const names = fs
    .readdirSync(args.dir)
    .filter((n) => !n.startsWith('.') && path.extname(n).toLowerCase() === '.pdf')
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const entries = [];
  let made = 0;
  for (const name of names) {
    const file = path.join(args.dir, name);
    const stat = fs.statSync(file);
    const title = path.parse(name).name;
    let entry = cache[name];
    const current =
      entry &&
      entry.size === stat.size &&
      entry.mtimeMs === stat.mtimeMs &&
      entry.settings === SETTINGS_VERSION &&
      fs.existsSync(path.join(args.out, entry.thumb)) &&
      fs.existsSync(path.join(args.out, entry.thumb2x));
    if (!current) {
      process.stdout.write(`  ${name}...`);
      entry = await processYearbook(file, title, stat, args.out);
      cache[name] = entry;
      made++;
      process.stdout.write(` ${entry.thumb}\n`);
    }
    entries.push({ ...entry, source: name });
  }

  // Forget yearbooks that are no longer in the folder.
  for (const name of Object.keys(cache)) if (!names.includes(name)) delete cache[name];
  fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));

  const files = entries.flatMap((e) => [
    { key: e.pdf, file: path.join(args.dir, e.source), contentType: 'application/pdf' },
    { key: e.thumb, file: path.join(args.out, e.thumb), contentType: 'image/webp' },
    { key: e.thumb2x, file: path.join(args.out, e.thumb2x), contentType: 'image/webp' },
  ]);
  fs.writeFileSync(
    path.join(args.out, 'upload-plan.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), files }, null, 2),
  );
  writePage(entries);

  console.log(`${names.length} yearbooks in ${args.dir}: ${made} thumbnails made, ${names.length - made} unchanged.`);
  console.log('Wrote public/index.html. Next: npm run upload, then npm run deploy.');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
