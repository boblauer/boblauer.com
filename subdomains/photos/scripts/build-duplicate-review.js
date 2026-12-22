// Builds a local HTML page for reviewing the groups in local/pictures-duplicates.json.
//
//   npm run review-duplicates -- [--report local/pictures-duplicates.json] [--out local/duplicate-review]
//   open local/duplicate-review/index.html
//
// Each group's pictures are shown side by side. Click a picture to mark it for
// removal, or use the keyboard (shown on the page). Choices are saved in the
// browser as you go. When you're done, "Export" downloads duplicate-decisions.json;
// pass it to scripts/apply-duplicate-review.js to move those files out of pictures-source/.

const fs = require('fs');
const path = require('path');
const os = require('os');
const sharp = require('sharp');

// Defaults are relative to this project (subdomains/photos), wherever you run it from.
const PROJECT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const reportPath = path.resolve(option('report', path.join(PROJECT, 'local/pictures-duplicates.json')));
const outDir = path.resolve(option('out', path.join(PROJECT, 'local/duplicate-review')));
const thumbDir = path.join(outDir, 'thumbs');
const THUMB_SIZE = 480;

async function main() {
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  fs.mkdirSync(thumbDir, { recursive: true });

  const files = [...new Set(report.groups.flatMap((g) => g.files.map((f) => f.file)))];
  let done = 0;
  let next = 0;
  sharp.concurrency(1);
  await Promise.all(
    Array.from({ length: os.cpus().length }, async () => {
      while (next < files.length) {
        const file = files[next++];
        const thumb = path.join(thumbDir, `${file.replace(/[\\/]/g, '__')}.jpg`);
        if (!fs.existsSync(thumb)) {
          await sharp(path.join(report.directory, file), { failOn: 'none' })
            .rotate()
            .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside' })
            .jpeg({ quality: 80 })
            .toFile(thumb);
        }
        if (++done % 50 === 0 || done === files.length) process.stdout.write(`\rThumbnails ${done}/${files.length}`);
      }
    }),
  );
  process.stdout.write('\n');

  // Easiest groups (most similar) first.
  const groups = report.groups
    .map((g) => ({
      // Choices on the page are saved per group under this id, so they survive the report
      // losing groups (e.g. after resolve-suffix-duplicates.js).
      id: g.files.map((f) => f.file).sort().join('\n'),
      // Where the group sat on the page before ids existed, to carry over older choices.
      legacyIndex: g.reviewIndexV1,
      type: g.type,
      maxPhashDistance: g.maxPhashDistance,
      suggestedKeep: g.suggestedKeep,
      files: g.files.map((f) => ({
        file: f.file,
        bytes: f.bytes,
        width: f.width,
        height: f.height,
        thumb: `thumbs/${encodeURIComponent(f.file.replace(/[\\/]/g, '__'))}.jpg`,
        full: path.relative(outDir, path.join(report.directory, f.file)).split(path.sep).map(encodeURIComponent).join('/'),
      })),
    }))
    .sort((a, b) => (a.type === b.type ? a.maxPhashDistance - b.maxPhashDistance : a.type === 'exact' ? -1 : 1));

  // Files already moved to the trash by resolve-duplicates.js.
  const autoRemoved = [...new Set((report.autoResolved ?? []).flatMap((r) => r.remove))];
  const data = { generatedAt: report.generatedAt, directory: report.directory, groups, autoRemoved };
  const html = fs
    .readFileSync(path.join(__dirname, 'duplicate-review.html'), 'utf8')
    .replace('/*__DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
  fs.writeFileSync(path.join(outDir, 'index.html'), html);
  console.log(`Open ${path.relative(process.cwd(), path.join(outDir, 'index.html'))}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
