// Applies the edits exported from the photo site ("Export edits") to the picture folder.
//
//   npm run apply-edits -- ~/Downloads/photo-edits.json [--dir pictures-source] [--dry-run]
//
// For each photo, in this order:
//   - delete: the file is moved to pictures-trash/ (nothing else is done to it).
//   - rotate: turned clockwise without losing quality, the same way as apply-rotations.js.
//     The original is copied to local/rotation-backup/ first.
//   - date:   renamed to the new timestamp, e.g. 2012-03-04T16-05-00.jpg. If another file
//     already has that name (with any extension), _1, _2, ... is added.
// A photo is skipped if its file has changed since the site was built (the export carries the
// start of each file's SHA-256), or if it's no longer there (already applied, for instance).
// Afterwards, rebuild and upload with --prune.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { turn, backUp } = require('./apply-rotations');

// Defaults are relative to this project (subdomains/photos), wherever you run it from.
const PROJECT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const editsPath = args.find((a, i) => !a.startsWith('--') && !['--dir', '--trash', '--backup'].includes(args[i - 1]));
if (!editsPath) {
  console.error('Usage: npm run apply-edits -- <photo-edits.json> [--dir pictures-source] [--dry-run]');
  process.exit(1);
}
const dir = path.resolve(option('dir', path.join(PROJECT, 'pictures-source')));
const trashDir = path.resolve(option('trash', path.join(PROJECT, 'pictures-trash')));
const backupDir = path.resolve(option('backup', path.join(PROJECT, 'local/rotation-backup')));
const logFile = path.join(PROJECT, 'local/photo-edits-applied.json');
const dryRun = args.includes('--dry-run');

const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);

// Names in use, by stem: the site uses the name without its extension as the photo's id,
// so 2012-03-04T16-05-00.jpg and 2012-03-04T16-05-00.png can't both exist. Case is ignored,
// as the Mac's file system does.
const stemOf = (name) => path.parse(name).name.toLowerCase();
const taken = new Map();
const take = (name) => taken.set(stemOf(name), (taken.get(stemOf(name)) ?? 0) + 1);
const release = (name) => {
  const n = (taken.get(stemOf(name)) ?? 1) - 1;
  if (n > 0) taken.set(stemOf(name), n);
  else taken.delete(stemOf(name));
};

// First free name for the timestamp.
function nameFor(date, ext) {
  const stem = date.replace(/:/g, '-');
  for (let n = 0; ; n++) {
    const name = `${stem}${n ? `_${n}` : ''}${ext}`;
    if (!taken.has(stemOf(name))) return name;
  }
}

function moveToTrash(full, file) {
  fs.mkdirSync(trashDir, { recursive: true });
  let dest = path.join(trashDir, file);
  const { name, ext } = path.parse(file);
  for (let n = 1; fs.existsSync(dest); n++) dest = path.join(trashDir, `${name}.${n}${ext}`);
  fs.renameSync(full, dest);
  return path.relative(process.cwd(), dest);
}

async function main() {
  const data = JSON.parse(fs.readFileSync(editsPath, 'utf8'));
  if (!Array.isArray(data.edits)) throw new Error(`${editsPath} doesn't look like an export from the photo site`);

  for (const name of fs.readdirSync(dir)) if (!name.startsWith('.')) take(name);
  const log = [];
  const counts = { deleted: 0, turned: 0, renamed: 0, skipped: 0 };
  const skip = (file, why) => {
    console.warn(`Skipping ${file}: ${why}`);
    counts.skipped++;
  };
  const say = (msg) => console.log(`${dryRun ? '[dry run] ' : ''}${msg}`);

  for (const e of data.edits) {
    const { file } = e;
    if (typeof file !== 'string' || file !== path.basename(file) || file.startsWith('.')) { skip(String(file), 'not a plain file name'); continue; }
    if (e.rotate !== undefined && ![90, 180, 270].includes(e.rotate)) { skip(file, `unexpected turn ${e.rotate}`); continue; }
    if (e.date !== undefined && !DATE.test(e.date)) { skip(file, `unexpected date ${e.date}`); continue; }

    const full = path.join(dir, file);
    if (!fs.existsSync(full)) { skip(file, 'not found (already applied?)'); continue; }
    if (sha(full) !== e.sha) { skip(file, 'the file changed since the site was built'); continue; }

    try {
      if (e.delete) {
        const dest = dryRun ? path.relative(process.cwd(), path.join(trashDir, file)) : moveToTrash(full, file);
        release(file);
        say(`${file}: moved to ${dest}`);
        log.push({ file, action: 'delete', to: dest });
        counts.deleted++;
        continue;
      }

      if (e.rotate) {
        if (!dryRun) backUp(full, backupDir);
        const how = await turn(full, e.rotate, { dryRun });
        say(`${file}: turned ${e.rotate}° clockwise, ${how}`);
        log.push({ file, action: 'rotate', degrees: e.rotate });
        counts.turned++;
      }

      if (e.date) {
        const ext = path.extname(file);
        release(file); // its own name is free for it to keep
        const name = nameFor(e.date, ext);
        take(name);
        if (name === file) {
          say(`${file}: already named for ${e.date}`);
        } else {
          if (!dryRun) fs.renameSync(full, path.join(dir, name));
          say(`${file}: renamed to ${name}`);
          log.push({ file, action: 'rename', to: name });
          counts.renamed++;
        }
      }
    } catch (err) {
      skip(file, err.message);
    }
  }

  if (!dryRun && log.length) {
    const previous = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
    previous.push({ appliedAt: new Date().toISOString(), from: path.resolve(editsPath), changes: log });
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, `${JSON.stringify(previous, null, 2)}\n`);
  }

  const { deleted, turned, renamed, skipped } = counts;
  console.log(`\n${dryRun ? 'Would delete' : 'Deleted'} ${deleted}, ${dryRun ? 'turn' : 'turned'} ${turned}, ` +
    `${dryRun ? 'rename' : 'renamed'} ${renamed}${skipped ? `, skipped ${skipped}` : ''}.`);
  if (!dryRun && (deleted || turned || renamed)) {
    console.log('Next: npm run build:photos && npm run upload:photos -- --prune');
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
