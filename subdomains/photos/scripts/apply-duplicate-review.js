// Moves the pictures marked for removal in the review page out of pictures-source/.
// Nothing is deleted: files go to a trash folder you can check, then delete yourself.
//
//   npm run apply-duplicates -- ~/Downloads/duplicate-decisions.json [--trash pictures-trash] [--dry-run]

const fs = require('fs');
const path = require('path');

// Defaults are relative to this project (subdomains/photos), wherever you run it from.
const PROJECT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const decisionsPath = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--trash');
if (!decisionsPath) {
  console.error('Usage: npm run apply-duplicates -- <duplicate-decisions.json> [--trash dir] [--dry-run]');
  process.exit(1);
}
const dryRun = args.includes('--dry-run');
const trashIndex = args.indexOf('--trash');
const trashDir = path.resolve(trashIndex === -1 ? path.join(PROJECT, 'pictures-trash') : args[trashIndex + 1]);

const decisions = JSON.parse(fs.readFileSync(decisionsPath, 'utf8'));
let moved = 0;
for (const file of decisions.remove) {
  const from = path.join(decisions.directory, file);
  const to = path.join(trashDir, file);
  if (!path.resolve(from).startsWith(path.resolve(decisions.directory) + path.sep)) {
    console.warn(`Skipping path outside the pictures folder: ${file}`);
    continue;
  }
  if (!fs.existsSync(from)) {
    console.warn(`Already gone: ${file}`);
    continue;
  }
  console.log(`${dryRun ? '[dry run] ' : ''}${file} -> ${path.relative(process.cwd(), to)}`);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }
  moved++;
}
console.log(`${dryRun ? 'Would move' : 'Moved'} ${moved} files to ${trashDir}`);
if (decisions.groupsReviewed < decisions.groupsTotal) {
  console.log(`Note: only ${decisions.groupsReviewed} of ${decisions.groupsTotal} groups were reviewed.`);
}
