# photos.boblauer.com

A private photo gallery of the photos in `pictures-source/`.

- **Hosting:** a Cloudflare Worker at `photos.boblauer.com`, behind Cloudflare Access.
- **Storage:** a private R2 bucket, `boblauer-photos`, which holds the thumbnails, the display copies, the originals and `photos.json`.
- **Source of truth:** `pictures-source/` in this folder, on your Mac. The site is rebuilt from it, so every change starts there.

All commands are run from this folder, `subdomains/photos`.

## Folders

| Folder | What it holds | In git? |
| --- | --- | --- |
| `pictures-source/` | The photo library: every photo on the site | No |
| `pictures-to-organize/` | Photos with wrong timestamps, kept off the site until fixed | No |
| `pictures-trash/` | Photos taken off the site by the scripts, until you delete them | No |
| `local/` | Script output: duplicate reports, the review page, rotation backups, logs | No |
| `photos-out/` | Build output: resized copies, `photos.json`, the upload plan | No |
| `public/`, `worker/`, `scripts/` | The site and its scripts | Yes |

## The publish routine

After **any** change to `pictures-source/`, run this to update the site:

```sh
npm run build:photos                  # resize new or changed photos, write photos.json
npm run upload:photos -- --dry-run    # optional: see what would be uploaded and deleted
npm run upload:photos -- --prune      # upload what's missing, then delete what's no longer used
```

- **Build:** only photos that are new or changed since the last build are processed. Unchanged ones are skipped.
- **Upload:** it's safe to stop and rerun. `photos.json` is uploaded last, so the site never points at a missing image.
- **`--prune`:** removes the bucket copies of photos you've deleted, renamed or edited.
- **No deploy needed:** the page loads `photos.json` fresh each time, so photo changes appear after the upload. `npm run deploy` is only needed when the site's code changes; see [Changing the site itself](#changing-the-site-itself).

## Photo file names

The gallery dates each photo by its file name:

```
YYYY-MM-DDTHH-MM-SS.jpg          2014-06-02T13-22-10.jpg
YYYY-MM-DDTHH-MM-SS_n.jpg        2014-06-02T13-22-10_1.jpg   (another photo taken in the same second)
```

- **Name without a timestamp:** the date falls back to the file's modified time. That's rarely right, so rename it.
- **Unique names:** the name without its extension is the photo's ID on the site. `2014-06-02T13-22-10.jpg` and `2014-06-02T13-22-10.png` can't both exist. Use `_1`, `_2` and so on for photos taken in the same second.
- **Supported formats:** `.jpg`, `.jpeg` and `.png`. Other files in the folder are ignored.

## Editing on the site

Signed in as yourself, you get editing tools on the site. Nobody else sees them.

- **Where:** hover over a photo in the grid, or use the buttons at the top of the full-screen view.
- **What you can do:** turn left, turn right, change the date and time, or mark the photo for deletion.
- **Keyboard shortcuts** in the full-screen view: `R` turns right, `Shift+R` turns left, `T` changes the date and `D` marks for deletion.
- **Where edits are stored:** in your browser only, so they're tied to that browser.
- **Reviewing:** the top bar shows how many edits you have, and **Edited only** filters the timeline to them.

To apply edits:

1. Click **Export edits**. It downloads `photo-edits.json`, then asks whether to clear the edits from the browser. Say yes once the file has downloaded.
2. Apply them to `pictures-source/`:

   ```sh
   npm run apply-edits -- ~/Downloads/photo-edits.json --dry-run
   npm run apply-edits -- ~/Downloads/photo-edits.json
   ```

3. Run [the publish routine](#the-publish-routine).

`apply-edits` handles each kind of edit like this:

- **Delete:** moves the file to `pictures-trash/`.
- **Turn:** rotates the file without losing quality. The original is backed up to `local/rotation-backup/` first.
- **New date:** renames the file to that timestamp. If another photo already has the name, `_1`, `_2` and so on is added.

It skips a photo when:

- the file changed after the site was built (it checks a hash of each file), or
- the file is already gone.

So running the same export twice does no harm. Each run is logged to `local/photo-edits-applied.json`.

## Common tasks

### Add new photos

1. Copy the photos into `pictures-source/`, named `YYYY-MM-DDTHH-MM-SS.jpg` (see [Photo file names](#photo-file-names)).
   - iPhone photos are often HEIC, which the gallery doesn't read. Convert them to JPEG first:
     ```sh
     sips -s format jpeg IMG_1234.HEIC --out 2026-12-25T09-30-00.jpg
     ```
2. Optional: check for duplicates of photos you already have (see [Check for duplicates](#check-for-duplicates)).
3. Run [the publish routine](#the-publish-routine).

A photo that comes out sideways can be turned from the site afterwards.

### Delete a photo

- **From the site:** mark it for deletion with the trash button, then follow [Editing on the site](#editing-on-the-site).
- **By hand:** move the file from `pictures-source/` to `pictures-trash/` rather than deleting it, so you can change your mind. Then run [the publish routine](#the-publish-routine).

To restore a photo, move it back into `pictures-source/` and run the publish routine.

### Rename a photo, or fix its date

- **From the site:** use the calendar button to pick the right date and time, then follow [Editing on the site](#editing-on-the-site). The file is renamed to match.
- **By hand:** rename the file in `pictures-source/` (see [Photo file names](#photo-file-names)), then run [the publish routine](#the-publish-routine).

A renamed photo gets a new ID, so old links to it (`#photo=...`) stop working.

### Fix the photos in `pictures-to-organize/`

These are the `x` photos with wrong timestamps, kept off the site. For each one:

1. Rename it to its correct timestamp, dropping the leading `x`.
2. Move it into `pictures-source/`.

Then run [the publish routine](#the-publish-routine).

### Edit or replace a photo

- **Turning** is easiest from the site (see [Editing on the site](#editing-on-the-site)).
- **Other edits:** edit the file in place in `pictures-source/` with any editor (cropping, colour, a better copy), keeping the same name. Then run [the publish routine](#the-publish-routine).

How the rebuild handles an edited file:

- **Detecting the change:** the build notices the new file size or modified time and makes new copies.
- **Updating the site:** the new copies get new URLs, so browsers don't show the old version.
- **Cleaning up:** `--prune` deletes the old copies from the bucket.

If your editor saves a copy under a new name, delete or move the old file, or both versions will show up.

### Check for duplicates

```sh
npm run find-duplicates                        # writes local/pictures-duplicates.json
npm run resolve-duplicates -- --dry-run        # preview the automatic rules (same-name copies, small x copies, bursts)
npm run resolve-duplicates                     # apply them (files go to pictures-trash/)
npm run review-duplicates                      # build a page to review the rest by eye
open local/duplicate-review/index.html
```

The first `find-duplicates` run hashes every photo, which takes a few minutes. Later runs only hash new or changed photos.

On the review page, click **Export** when you're done, then apply your choices:

```sh
npm run apply-duplicates -- ~/Downloads/duplicate-decisions.json
```

Then run [the publish routine](#the-publish-routine).

### Drop `_n` suffixes that are no longer needed

After deletions, a `2014-06-02T13-22-10_1.jpg` may be the only photo left from that second:

```sh
npm run drop-suffixes -- --dry-run
npm run drop-suffixes
```

Every rename is logged to `local/renames.json`. Then run [the publish routine](#the-publish-routine).

### Empty the trash

Once you're sure you don't want anything in `pictures-trash/`, delete the folder. Delete `local/rotation-backup/` the same way once you're happy with the turned photos. Neither folder is used by the site.

## Changing the site itself

| What | Where |
| --- | --- |
| Gallery page | `public/` (`index.html`, `app.js`, `styles.css`) |
| Editing tools (served only to admins) | `public/admin/` |
| Worker: Access check, admin check, serving images from R2 | `worker/index.ts` |
| Scripts that build, upload and tidy the photos (each has an `npm run` command in `package.json`) | `scripts/` |

To deploy a change:

```sh
npm run typecheck    # after changing the Worker
npm run deploy
```

### Run the site locally

1. Copy `.dev.vars.example` to `.dev.vars`. It turns off the login check on localhost, and `DEV_ADMIN=true` shows the editing tools.
2. Start it:

   ```sh
   npm run dev
   ```

The local Worker uses an empty local bucket, so there are no photos. To try the gallery with real photos, serve `public/` and `photos-out/` with any static server, with `photos-out/` mapped to `/img/`.

## Access and admins

**Who can view the site** is set in the Cloudflare dashboard, under Zero Trust → Access → Applications → the photos app → its policy. Add or remove emails there.

**Who gets the editing tools** is set by the `ADMIN_EMAILS` Worker secret, a comma-separated list. To change it:

```sh
npx wrangler secret put ADMIN_EMAILS
```

The change takes effect straight away, with no deploy.

The Worker checks Access's signed login token on every request, so the photos stay private even if the Access app is misconfigured.

## Credentials

- **Upload credentials:** `upload:photos` reads R2 credentials from `.env` in this folder. It's gitignored; see `.env.example` for the variables.
- **Creating a token:** in the Cloudflare dashboard, go to R2 → Manage API tokens and create one with Object Read & Write on `boblauer-photos`.
