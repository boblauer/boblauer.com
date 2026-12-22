// Turns photos without losing quality. apply-photo-edits.js uses this for the turns marked on
// the photo site. It can also be run on its own with a list of turns:
//
//   node scripts/apply-rotations.js turns.json [--backup local/rotation-backup] [--dry-run]
//
// where turns.json is { "directory": "pictures-source", "rotations": [{ "file", "degrees", "sig" }] }
// and sig is the file's "<size>-<mtimeMs rounded>", so files changed since are skipped.
//
// Each photo is turned the given number of degrees clockwise from how viewers show it now:
//   - JPEG with an EXIF orientation tag: only the tag changes (the pixels are untouched).
//   - JPEG without one: the pixels are turned with jpegtran, which doesn't recompress. If the
//     image's size doesn't allow a perfect turn, up to 15 pixels are trimmed from an edge.
//   - PNG: turned with sharp and saved as PNG, which is lossless.
// The original is copied to the backup folder first (an existing backup is never overwritten,
// so it always holds the first version). Files that changed since the review are skipped.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');

// Defaults are relative to this project (subdomains/photos), wherever you run it from.
const PROJECT = path.resolve(__dirname, '..');

// turn() and backUp() are also used by apply-photo-edits.js.

const signature = (stat) => `${stat.size}-${Math.round(stat.mtimeMs)}`;

// EXIF orientation values for pure rotations, by clockwise degrees.
const ORIENTATION_FOR = { 0: 1, 90: 6, 180: 3, 270: 8 };
const DEGREES_FOR = { 1: 0, 6: 90, 3: 180, 8: 270 };

// Finds the Orientation entry (tag 0x0112) in a JPEG's EXIF IFD0.
function findOrientation(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) return null;
    const marker = buf[p + 1];
    if (marker === 0xff) { p++; continue; } // fill byte
    if (marker === 0xda || marker === 0xd9) return null; // image data starts: no EXIF found
    const length = buf.readUInt16BE(p + 2);
    if (marker === 0xe1 && buf.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
      const tiff = p + 10;
      const little = buf.toString('latin1', tiff, tiff + 2) === 'II';
      const r16 = (o) => (little ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
      const r32 = (o) => (little ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
      const ifd = tiff + r32(tiff + 4);
      if (ifd + 2 > buf.length) return null;
      const count = r16(ifd);
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > buf.length) return null;
        if (r16(entry) === 0x0112 && r16(entry + 2) === 3 && r32(entry + 4) === 1) {
          return {
            value: r16(entry + 8),
            write(v) {
              if (little) buf.writeUInt16LE(v, entry + 8);
              else buf.writeUInt16BE(v, entry + 8);
            },
          };
        }
      }
      return null;
    }
    p += 2 + length;
  }
  return null;
}

function writeAtomically(file, data) {
  const tmp = `${file}.rotating`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

// Copies file into backupDir (under the same name) unless a backup is already there.
function backUp(file, backupDir) {
  const backup = path.join(backupDir, path.basename(file));
  if (!fs.existsSync(backup)) {
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  }
}

async function turn(file, degrees, { dryRun = false } = {}) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') {
    const out = await sharp(file).rotate(degrees).png({ compressionLevel: 9 }).toBuffer();
    if (!dryRun) writeAtomically(file, out);
    return 'turned PNG';
  }

  const buf = fs.readFileSync(file);
  const tag = findOrientation(buf);
  if (tag && tag.value !== 0) {
    const current = DEGREES_FOR[tag.value];
    if (current === undefined) throw new Error(`mirrored EXIF orientation (${tag.value}); fix this one by hand`);
    const next = (current + degrees) % 360;
    tag.write(ORIENTATION_FOR[next]);
    if (!dryRun) writeAtomically(file, buf);
    return `orientation tag ${tag.value} -> ${ORIENTATION_FOR[next]}`;
  }

  // No tag: turn the pixels losslessly.
  const tmp = `${file}.rotating`;
  const run = (extra) =>
    execFileSync('jpegtran', ['-copy', 'all', ...extra, '-rotate', String(degrees), '-outfile', tmp, file], { stdio: 'pipe' });
  let how = 'turned pixels (lossless)';
  try {
    run(['-perfect']);
  } catch {
    run(['-trim']);
    how = 'turned pixels (lossless, edge trimmed to fit)';
  }
  if (dryRun) fs.unlinkSync(tmp);
  else fs.renameSync(tmp, file);
  return how;
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i === -1 ? fallback : args[i + 1];
  };
  const decisionsPath = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--backup');
  if (!decisionsPath) {
    console.error('Usage: node scripts/apply-rotations.js <rotation-decisions.json> [--backup dir] [--dry-run]');
    process.exit(1);
  }
  const backupDir = path.resolve(option('backup', path.join(PROJECT, 'local/rotation-backup')));
  const dryRun = args.includes('--dry-run');

  const decisions = JSON.parse(fs.readFileSync(decisionsPath, 'utf8'));
  const directory = path.resolve(decisions.directory);
  let fixed = 0;
  let skipped = 0;
  for (const { file, degrees, sig } of decisions.rotations) {
    const full = path.join(directory, file);
    if (!path.resolve(full).startsWith(directory + path.sep)) { console.warn(`Skipping path outside the folder: ${file}`); skipped++; continue; }
    if (![90, 180, 270].includes(degrees)) { console.warn(`Skipping ${file}: unexpected turn ${degrees}`); skipped++; continue; }
    if (!fs.existsSync(full)) { console.warn(`Skipping ${file}: not found`); skipped++; continue; }
    if (signature(fs.statSync(full)) !== sig) { console.warn(`Skipping ${file}: changed since the review`); skipped++; continue; }

    try {
      if (!dryRun) backUp(full, backupDir);
      const how = await turn(full, degrees, { dryRun });
      console.log(`${dryRun ? '[dry run] ' : ''}${file}: ${degrees}° clockwise, ${how}`);
      fixed++;
    } catch (err) {
      console.warn(`Could not turn ${file}: ${err.message}`);
      skipped++;
    }
  }
  console.log(`${dryRun ? 'Would turn' : 'Turned'} ${fixed} photos${skipped ? `, skipped ${skipped}` : ''}.` +
    (dryRun ? '' : ` Originals are in ${path.relative(process.cwd(), backupDir)}.`));
}

module.exports = { turn, backUp };

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
