// Uploads what build-photos.js produced to the R2 bucket.
//
//   npm run upload:photos -- [options]
//
// Options:
//   --out <path>         The build output folder (default: photos-out)
//   --dry-run            Show what would be uploaded (and deleted with --prune) without changing anything
//   --prune              Also delete objects under thumb/, display/ and original/ that the manifest no
//                        longer uses, e.g. old versions of edited photos or removed duplicates.
//                        Refused unless every photo in the folder has been built.
//   --concurrency <n>    Uploads at once (default: 8)
//
// Credentials come from the environment, or from a .env file in this project:
//   R2_ACCOUNT_ID         Cloudflare account ID
//   R2_ACCESS_KEY_ID      from an R2 API token with Object Read & Write on the bucket
//   R2_SECRET_ACCESS_KEY
//   R2_BUCKET             optional, default boblauer-photos
//
// Every key carries a hash of its photo, so a key already in the bucket is already up to date:
// only missing keys are uploaded. photos.json is uploaded last, after the images it points to.

const fs = require('fs');
const path = require('path');
const {
  S3Client,
  ListObjectsV2Command,
  PutObjectCommand,
  DeleteObjectsCommand,
} = require('@aws-sdk/client-s3');

const PREFIXES = ['thumb/', 'display/', 'original/'];

function parseArgs(argv) {
  const projectDir = path.resolve(__dirname, '..');
  const args = { out: path.resolve(projectDir, 'photos-out'), dryRun: false, prune: false, concurrency: 8 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--out') args.out = path.resolve(value());
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--prune') args.prune = true;
    else if (arg === '--concurrency') args.concurrency = Math.max(1, Number.parseInt(value(), 10) || 1);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return args;
}

function loadEnv() {
  const envFile = path.resolve(__dirname, '..', '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const missing = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'].filter((k) => !process.env[k]);
  if (missing.length) {
    throw new Error(`Missing ${missing.join(', ')}. Set them in the environment or in ${envFile} (see .env.example).`);
  }
  return {
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucket: process.env.R2_BUCKET || 'boblauer-photos',
  };
}

async function listKeys(client, bucket, prefix) {
  const keys = new Set();
  let token;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token })
    );
    for (const obj of page.Contents ?? []) keys.add(obj.Key);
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
  if (!fs.existsSync(planFile)) throw new Error(`No ${planFile}. Run npm run build:photos first.`);
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));

  if (args.prune && !plan.complete) {
    throw new Error(
      'Refusing to --prune: the build does not cover every photo yet, so pruning would delete photos ' +
        'that just have not been built. Run build:photos without --only first.'
    );
  }

  const env = loadEnv();
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.accessKeyId, secretAccessKey: env.secretAccessKey },
  });

  console.log(`Listing bucket ${env.bucket}...`);
  const existing = new Set();
  for (const prefix of PREFIXES) {
    for (const key of await listKeys(client, env.bucket, prefix)) existing.add(key);
  }

  const wanted = new Set(plan.files.map((f) => f.key));
  const toUpload = plan.files.filter((f) => !existing.has(f.key));
  const toDelete = args.prune ? [...existing].filter((k) => !wanted.has(k)) : [];

  for (const f of toUpload) {
    if (!fs.existsSync(f.file)) throw new Error(`Missing local file for ${f.key}: ${f.file}`);
  }
  const totalBytes = toUpload.reduce((sum, f) => sum + fs.statSync(f.file).size, 0);

  console.log(
    `${wanted.size} objects wanted, ${existing.size} in the bucket: ` +
      `${toUpload.length} to upload (${formatBytes(totalBytes)})` +
      (args.prune ? `, ${toDelete.length} to delete` : '')
  );

  if (args.dryRun) {
    for (const f of toUpload.slice(0, 20)) console.log(`  + ${f.key}`);
    if (toUpload.length > 20) console.log(`  ... and ${toUpload.length - 20} more`);
    for (const k of toDelete.slice(0, 20)) console.log(`  - ${k}`);
    if (toDelete.length > 20) console.log(`  ... and ${toDelete.length - 20} more`);
    console.log('  + photos.json');
    console.log('Dry run: nothing changed.');
    return;
  }

  const failures = [];
  let done = 0;
  let sentBytes = 0;
  let next = 0;
  const started = Date.now();
  const worker = async () => {
    while (next < toUpload.length) {
      const f = toUpload[next++];
      try {
        const body = await fs.promises.readFile(f.file);
        await client.send(
          new PutObjectCommand({ Bucket: env.bucket, Key: f.key, Body: body, ContentType: f.contentType })
        );
        sentBytes += body.length;
      } catch (err) {
        failures.push({ key: f.key, error: err.message });
      }
      done++;
      if (done % 10 === 0 || done === toUpload.length) {
        const secs = (Date.now() - started) / 1000;
        const rate = sentBytes / secs;
        const left = rate > 0 ? Math.round((totalBytes - sentBytes) / rate) : 0;
        process.stdout.write(
          `\r  ${done}/${toUpload.length}  ${formatBytes(sentBytes)} of ${formatBytes(totalBytes)}  ` +
            `${formatBytes(rate)}/s  ~${left}s left   `
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(args.concurrency, toUpload.length) }, worker));
  if (toUpload.length) process.stdout.write('\n');

  if (failures.length) {
    console.log(`${failures.length} uploads failed, so photos.json was not updated. Run again to retry:`);
    for (const f of failures.slice(0, 20)) console.log(`  ${f.key}: ${f.error}`);
    process.exit(1);
  }

  await client.send(
    new PutObjectCommand({
      Bucket: env.bucket,
      Key: 'photos.json',
      Body: await fs.promises.readFile(plan.manifest),
      ContentType: 'application/json',
    })
  );
  console.log('Uploaded photos.json.');

  for (let i = 0; i < toDelete.length; i += 1000) {
    const batch = toDelete.slice(i, i + 1000);
    await client.send(
      new DeleteObjectsCommand({ Bucket: env.bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } })
    );
  }
  if (toDelete.length) console.log(`Deleted ${toDelete.length} objects the manifest no longer uses.`);

  console.log(plan.complete ? 'Done.' : 'Done (the build does not cover every photo yet).');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
