// Drops the _n suffix from photo names where nothing else has the same timestamp:
// 2014-06-02T13-22-10_1.jpg -> 2014-06-02T13-22-10.jpg. Photos that share their exact second
// with another photo keep their suffix, so every name stays a true timestamp.
//
//   npm run drop-suffixes -- [--dir pictures-source] [--log local/renames.json] [--dry-run]
//
// Every rename is appended to the log file (from -> to), so it can be undone.

const fs = require('fs');
const path = require('path');

// Defaults are relative to this project (subdomains/photos), wherever you run it from.
const PROJECT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const dir = path.resolve(option('dir', path.join(PROJECT, 'pictures-source')));
const logPath = path.resolve(option('log', path.join(PROJECT, 'local/renames.json')));
const dryRun = args.includes('--dry-run');

const NAME = /^(x?\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})(_\d+)?(\.[^.]+)$/;

const files = fs.readdirSync(dir).filter((f) => !f.startsWith('.'));
// Group by timestamp, whatever the extension, so a.jpg and a_1.png count as a clash too.
const byStamp = new Map();
for (const file of files) {
  const m = NAME.exec(file);
  if (!m) continue;
  const key = m[1].toLowerCase();
  if (!byStamp.has(key)) byStamp.set(key, []);
  byStamp.get(key).push({ file, stamp: m[1], suffix: m[2], ext: m[3] });
}

const existing = new Set(files.map((f) => f.toLowerCase()));
const renames = [];
let clashing = 0;
for (const group of byStamp.values()) {
  const suffixed = group.filter((g) => g.suffix);
  if (!suffixed.length) continue;
  if (group.length > 1) {
    clashing += suffixed.length;
    continue;
  }
  const { file, stamp, ext } = group[0];
  const to = stamp + ext;
  if (existing.has(to.toLowerCase())) throw new Error(`${to} already exists`);
  renames.push({ from: file, to });
}

for (const { from, to } of renames) {
  if (dryRun) console.log(`[dry run] ${from} -> ${to}`);
  else fs.renameSync(path.join(dir, from), path.join(dir, to));
}

if (!dryRun && renames.length) {
  const log = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
  log.push({ at: new Date().toISOString(), directory: dir, renames });
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, JSON.stringify(log, null, 2));
}

console.log(
  `${dryRun ? 'Would rename' : 'Renamed'} ${renames.length} photos; ${clashing} keep their suffix because ` +
    `another photo has the same timestamp.` +
    (!dryRun && renames.length ? ` Logged to ${path.relative(process.cwd(), logPath)}.` : '')
);
