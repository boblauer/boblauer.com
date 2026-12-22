# yearbook.boblauer.com

A private page listing the yearbooks, oldest first. Each cover opens that year's PDF.

- **Hosting:** a Cloudflare Worker at `yearbook.boblauer.com`, behind Cloudflare Access. `yearbooks.boblauer.com` redirects there.
- **Storage:** a private R2 bucket, `boblauer-yearbooks`, which holds the PDFs and the cover thumbnails.
- **Source of truth:** the PDFs in `yearbooks-source/` on your Mac, named by year (`1969.pdf`). That folder isn't in git.

All commands are run from this folder, `subdomains/yearbooks`.

## The publish routine

After adding, replacing or removing a yearbook:

```sh
npm run build                 # make covers for new or changed PDFs, rewrite public/index.html
npm run upload -- --dry-run   # optional: see what would be uploaded
npm run upload                # upload missing PDFs and covers
npm run deploy                # publish the updated page
npm run upload -- --prune     # optional: delete copies the page no longer links to
```

- **Build:** covers are made from each PDF's first page with macOS's `sips`, so this needs a Mac. Unchanged yearbooks are skipped.
- **Upload before deploy:** the page links to the new files, so they have to be in the bucket first.
- **Prune after deploy:** until the new page is live, the old one still links to the old copies.

## Common tasks

### Add a yearbook

Put the PDF in `yearbooks-source/`, named by year (for example `2003.pdf`), then run [the publish routine](#the-publish-routine).

### Replace a yearbook

Overwrite the PDF in `yearbooks-source/`, keeping the same name, then run [the publish routine](#the-publish-routine) including `--prune`.

The new copy gets a new URL, so browsers don't show the old one, and `--prune` deletes the old copy from the bucket.

### Remove a yearbook

Move the PDF out of `yearbooks-source/`, then run [the publish routine](#the-publish-routine) including `--prune`.

### Change the page's look

| What | Where |
| --- | --- |
| Page HTML | `scripts/page.html` (a template: `public/index.html` is written from it by `npm run build`) |
| Styles | `public/styles.css` |
| Worker: Access check, serving files from R2 | `worker/index.ts` |

Run `npm run build` after changing the template, then `npm run deploy`.

## Run it locally

1. Copy `.dev.vars.example` to `.dev.vars`. It turns off the login check on localhost.
2. Start it with `npm run dev`.

The local Worker uses an empty local bucket, so the covers won't load. To load a file into it:

```sh
npx wrangler r2 object put boblauer-yearbooks/<key> --file <file> --local
```

## Access

Who can view the site is set in the Cloudflare dashboard, under Zero Trust → Access → Applications → the yearbook app → its policy. The app covers both `yearbook.boblauer.com` and `yearbooks.boblauer.com`.

The Worker also checks Access's signed login token on every request. It uses `ACCESS_AUD` in `wrangler.toml`, which must match the Access app's AUD tag. While `ACCESS_AUD` is empty, every request is refused.

## Credentials

`npm run upload` reads R2 credentials from `.env` in this folder. The file is gitignored; see `.env.example` for the variables. The R2 API token needs Object Read & Write on `boblauer-yearbooks`.
