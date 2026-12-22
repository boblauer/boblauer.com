// Uploads the yearbooks and their thumbnails to the R2 bucket.
//
//   npm run upload -- [--dry-run] [--prune]
//
// Options:
//   --dry-run   Show what would be uploaded (and deleted with --prune) without changing anything
//   --prune     Also delete pdf/ and thumb/ objects the current build no longer uses, e.g. the old
//               copy of a replaced yearbook. Run it after `npm run deploy`, since until then the
//               live page still links to the old copies.
//
// Credentials come from the environment, or from a .env file in this project:
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and optionally R2_BUCKET
//   (default boblauer-yearbooks). See .env.example.
//
// Every key carries a hash of its yearbook, so a key already in the bucket is up to date:
// only missing keys are uploaded.

const fs = require('fs');
const path = require('path');
const { S3Client, ListObjectsV2Command, PutObjectCommand, DeleteObjectsCommand } = require('@aws-sdk/client-s3');

const PROJECT = path.resolve(__dirname, '..');
const PREFIXES = ['pdf/', 'thumb/'];

function parseArgs(argv) {
  const args = { out: path.join(PROJECT, 'yearbooks-out'), dryRun: false, prune: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--prune') args.prune = true;
    else if (argv[i] === '--out') args.out = path.resolve(argv[++i]);
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  return args;
}

function loadEnv() {
  const envFile = path.join(PROJECT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const missing = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'].filter((k) => !process.env[k]);
  if (missing.length) {
    throw new Error(`Missing ${missing.join(', ')}. Set them in the environment or in ${envFile} (see .env.example).`);
  }
  return {
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucket: process.env.R2_BUCKET || 'boblauer-yearbooks',
  };
}

async function listKeys(client, bucket, prefix) {
  const keys = [];
  let token;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    for (const obj of page.Contents ?? []) keys.push(obj.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

function formatBytes(n) {
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const planFile = path.join(args.out, 'upload-plan.json');
  if (!fs.existsSync(planFile)) throw new Error(`No ${planFile}. Run npm run build first.`);
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));

  const env = loadEnv();
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.accessKeyId, secretAccessKey: env.secretAccessKey },
  });

  console.log(`Listing bucket ${env.bucket}...`);
  const existing = new Set();
  for (const prefix of PREFIXES) for (const key of await listKeys(client, env.bucket, prefix)) existing.add(key);

  const wanted = new Set(plan.files.map((f) => f.key));
  const toUpload = plan.files.filter((f) => !existing.has(f.key));
  const toDelete = args.prune ? [...existing].filter((k) => !wanted.has(k)) : [];
  for (const f of toUpload) if (!fs.existsSync(f.file)) throw new Error(`Missing local file for ${f.key}: ${f.file}`);
  const totalBytes = toUpload.reduce((sum, f) => sum + fs.statSync(f.file).size, 0);

  console.log(
    `${wanted.size} objects wanted, ${existing.size} in the bucket: ${toUpload.length} to upload (${formatBytes(totalBytes)})` +
      (args.prune ? `, ${toDelete.length} to delete` : ''),
  );
  if (args.dryRun) {
    for (const f of toUpload) console.log(`  + ${f.key}`);
    for (const k of toDelete) console.log(`  - ${k}`);
    console.log('Dry run: nothing changed.');
    return;
  }

  // Biggest first, a few at a time: the PDFs are most of the bytes.
  toUpload.sort((a, b) => fs.statSync(b.file).size - fs.statSync(a.file).size);
  const failures = [];
  let sent = 0;
  let next = 0;
  const started = Date.now();
  const worker = async () => {
    while (next < toUpload.length) {
      const f = toUpload[next++];
      try {
        const body = await fs.promises.readFile(f.file);
        await client.send(new PutObjectCommand({ Bucket: env.bucket, Key: f.key, Body: body, ContentType: f.contentType }));
        sent += body.length;
        const rate = sent / ((Date.now() - started) / 1000);
        console.log(`  ${f.key}  (${formatBytes(sent)} of ${formatBytes(totalBytes)}, ${formatBytes(rate)}/s)`);
      } catch (err) {
        failures.push({ key: f.key, error: err.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, toUpload.length) }, worker));

  if (failures.length) {
    console.log(`${failures.length} uploads failed${args.prune ? ', so nothing was deleted' : ''}. Run again to retry:`);
    for (const f of failures) console.log(`  ${f.key}: ${f.error}`);
    process.exit(1);
  }

  for (let i = 0; i < toDelete.length; i += 1000) {
    const batch = toDelete.slice(i, i + 1000);
    await client.send(new DeleteObjectsCommand({ Bucket: env.bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }));
  }
  if (toDelete.length) console.log(`Deleted ${toDelete.length} objects the build no longer uses.`);
  console.log('Done.');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
