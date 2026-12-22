// Settles the duplicate groups that need no judgement, moves the unwanted copies to the trash
// folder, and takes them out of the duplicate report, so the review page only shows what is
// left to decide.
//
//   npm run resolve-duplicates -- [--report local/pictures-duplicates.json] [--trash pictures-trash] [--dry-run]
//   npm run review-duplicates
//
// Rules:
//   suffix-copy  Copies saved under one name with a _n suffix (image.jpg, image_1.jpg) that look
//                identical (perceptual-hash distance 0). Keeps the file without the suffix, as
//                long as it has at least as many pixels as each copy.
//   x-copy       Small re-saved copies whose name starts with x, next to the full-size photo.
//                An x file goes when the group has a photo without the x that is 1 MB or more,
//                the two match closely (distance 4 or less), and the x file is under 1 MB and
//                either has fewer pixels or is under half the size. The rest of the group stays
//                for review if more than one photo remains.
//   burst        Shots taken in quick succession: every photo in the group was taken less than
//                3 seconds from every other, going by the timestamp in the file name. Keeps the
//                largest file; if several share the largest size, keeps the earliest of them.
//
// Nothing is deleted: check the trash folder, then delete it yourself. The report keeps its
// generatedAt, and each group remembers its place on the review page before any of this
// (reviewIndexV1), so choices already made on the page carry over.

const fs = require('fs');
const path = require('path');

// Defaults are relative to this project (subdomains/photos), wherever you run it from.
const PROJECT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const reportPath = path.resolve(option('report', path.join(PROJECT, 'local/pictures-duplicates.json')));
const trashDir = path.resolve(option('trash', path.join(PROJECT, 'pictures-trash')));
const dryRun = args.includes('--dry-run');

const MB = 1_000_000;
const NAME = /^(.*?)(_\d+)?(\.[^.]+)$/;
const pixels = (f) => f.width * f.height;
const TIMESTAMP = /^x?(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:_(\d+))?\./;

// Seconds since the epoch from the file name (treated as UTC; only differences matter),
// plus the _n suffix to order files with the same timestamp.
function shotTime(file) {
  const m = TIMESTAMP.exec(path.basename(file));
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  return { seconds: Date.UTC(y, mo - 1, d, h, mi, s) / 1000, suffix: m[7] === undefined ? -1 : Number(m[7]) };
}

// Same order build-duplicate-review.js first showed groups in: exact first, then most similar.
const reviewOrder = (a, b) =>
  a.type === b.type ? a.maxPhashDistance - b.maxPhashDistance : a.type === 'exact' ? -1 : 1;

// Each rule returns the files to remove from a group (possibly none).
const RULES = {
  'suffix-copy'(group) {
    if (group.maxPhashDistance !== 0) return [];
    const parsed = group.files.map((f) => ({ f, m: NAME.exec(path.basename(f.file)) }));
    if (parsed.some(({ m }) => !m)) return [];
    if (new Set(parsed.map(({ m }) => m[1])).size !== 1) return [];
    const base = parsed.filter(({ m }) => m[2] === undefined);
    if (base.length !== 1) return [];
    const keep = base[0].f;
    if (group.files.some((f) => pixels(f) > pixels(keep))) return [];
    return group.files.filter((f) => f !== keep);
  },

  'x-copy'(group) {
    const isX = (f) => path.basename(f.file).startsWith('x');
    const full = group.files.filter((f) => !isX(f) && f.bytes >= MB);
    if (!full.length) return [];
    const distance = (a, b) =>
      group.pairs.find((p) => (p.a === a.file && p.b === b.file) || (p.a === b.file && p.b === a.file))?.phashDistance;
    return group.files.filter(
      (x) =>
        isX(x) &&
        x.bytes < MB &&
        full.some(
          (f) =>
            (distance(x, f) ?? Infinity) <= 4 &&
            pixels(x) <= pixels(f) &&
            (pixels(x) < pixels(f) || x.bytes < f.bytes / 2)
        )
    );
  },

  burst(group) {
    const shots = group.files.map((f) => ({ f, t: shotTime(f.file) }));
    if (shots.some(({ t }) => !t)) return [];
    const seconds = shots.map(({ t }) => t.seconds);
    if (Math.max(...seconds) - Math.min(...seconds) >= 3) return [];
    shots.sort(
      (a, b) =>
        b.f.bytes - a.f.bytes || a.t.seconds - b.t.seconds || a.t.suffix - b.t.suffix || a.f.file.localeCompare(b.f.file)
    );
    return shots.slice(1).map(({ f }) => f);
  },
};

function main() {
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const directory = path.resolve(report.directory);

  // Record each group's review-page position once, before any group is removed.
  if (report.groups.some((g) => g.reviewIndexV1 === undefined)) {
    if (report.groups.some((g) => g.reviewIndexV1 !== undefined)) {
      throw new Error('Report has review positions on only some groups; refusing to guess.');
    }
    [...report.groups].sort(reviewOrder).forEach((g, i) => {
      g.reviewIndexV1 = i;
    });
  }

  const resolved = []; // { rule, keep: [files], remove: [files] }
  const remaining = [];
  const counts = {};
  for (const group of report.groups) {
    let files = group.files;
    for (const [rule, find] of Object.entries(RULES)) {
      if (files.length < 2) break;
      const current = { ...group, files };
      const remove = new Set(find(current).map((f) => f.file));
      if (!remove.size || remove.size === files.length) continue;
      files = files.filter((f) => !remove.has(f.file));
      resolved.push({ rule, keep: files.map((f) => f.file), remove: [...remove] });
      counts[rule] = (counts[rule] ?? 0) + remove.size;
    }
    if (files.length >= 2) {
      const kept = new Set(files.map((f) => f.file));
      remaining.push({
        ...group,
        files,
        pairs: group.pairs.filter((p) => kept.has(p.a) && kept.has(p.b)),
      });
    }
  }

  let moved = 0;
  let missing = 0;
  for (const { keep, remove } of resolved) {
    for (const file of keep) {
      if (!fs.existsSync(path.join(directory, file))) throw new Error(`A file to keep is missing: ${file}`);
    }
    for (const file of remove) {
      const from = path.join(directory, file);
      const to = path.join(trashDir, file);
      if (!path.resolve(from).startsWith(directory + path.sep)) throw new Error(`Path outside the pictures folder: ${file}`);
      if (!fs.existsSync(from)) {
        missing++;
        continue;
      }
      if (fs.existsSync(to)) throw new Error(`Already in the trash, not overwriting: ${to}`);
      if (dryRun) console.log(`[dry run] ${file} -> ${path.relative(process.cwd(), to)}  (keeping ${keep.join(', ')})`);
      else {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
      }
      moved++;
    }
  }

  const removedFiles = resolved.reduce((n, r) => n + r.remove.length, 0);
  const byRule = Object.entries(counts).map(([rule, n]) => `${n} ${rule}`).join(', ') || 'nothing';
  console.log(
    `${dryRun ? 'Would move' : 'Moved'} ${moved} files to ${path.relative(process.cwd(), trashDir) || trashDir} ` +
      `(${byRule})${missing ? `, ${missing} already gone` : ''}. ` +
      `${report.groups.length - remaining.length} groups settled, ${remaining.length} left to review.`
  );
  if (dryRun || !removedFiles) return;

  report.groups = remaining;
  report.autoResolved = [...(report.autoResolved ?? []), ...resolved];
  report.summary = {
    ...report.summary,
    groups: remaining.length,
    exactGroups: remaining.filter((g) => g.type === 'exact').length,
    nearGroups: remaining.filter((g) => g.type !== 'exact').length,
    filesInGroups: remaining.reduce((n, g) => n + g.files.length, 0),
    removableIfKeepingOnePerGroup: remaining.reduce((n, g) => n + g.files.length - 1, 0),
    autoResolvedFiles: (report.summary.autoResolvedFiles ?? 0) + removedFiles,
  };
  const tmp = `${reportPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(report, null, 2));
  fs.renameSync(tmp, reportPath);
  console.log(`Updated ${path.relative(process.cwd(), reportPath)}. Now run: node scripts/build-duplicate-review.js`);
}

main();
