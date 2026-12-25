# Google Drive Sync

Extensity-Plus can back up and restore selected extension data to your Google account using the Drive **appDataFolder** scope. This is separate from Chrome `storage.sync` (browser sync).

## Credential model

Google binds a **Chrome Extension** OAuth client to one extension runtime ID. Use separate public client IDs for:

- The unpacked development build's current runtime ID. Unpacked IDs can change with the browser profile or load path. The Dashboard is authoritative; a July 23, 2026 diagnostic showed `cpemjpdfipoemlejopilgllndgfnppjk`, but do not assume it remains stable.
- The live Chrome Web Store item: `gbojjphhdboeaafjdilfibonoflhgcde`.

Do not add a `key` field to `manifest.json`. The source manifest deliberately keeps a placeholder so a checkout never silently favors one runtime ID. Build-time injection writes only the generated `dist/manifest.json`.

Client IDs are public configuration. A browser extension must never receive, store, log, or commit an OAuth `client_secret`. The scripts accept several secret-free JSON layouts for convenience, but JSON layout can prove only syntax—not Google Cloud client type, runtime-ID binding, consent-screen state, or redirect registration. Confirm those properties live in the `gglcloud` project.

## Local unpacked setup

1. Enable the Google Drive API in the `gglcloud` Google Cloud project.
2. Run `npm run build` once and load the generated `dist/` directory unpacked.
3. Open **Dashboard → Sync Status** and record the displayed **Extension ID**.
4. In Google Cloud, create or select one OAuth client with application type **Chrome Extension**, bound only to that exact runtime ID.
5. Copy `config/drive-oauth-client-id.local.example` to the gitignored `config/drive-oauth-client-id.local` and place only that public client ID on its first non-comment line.
6. Run `npm run drive:validate`. This rebuilds `dist/` and strictly validates the packaged Chrome client syntax.
7. Reload `dist/`, click **Test connection**, authorize interactively if prompted, then run create/read/update smoke tests with **Sync now**, **Pull**, and **Push**.

If the unpacked runtime ID changes, create or select the matching ID-bound client, update the local file, and rebuild. A local text file cannot verify Google Cloud registration, so the removed `--validate-ids` flow is not a substitute for this live check.

## Chrome Web Store release setup

The published Store item is live at `gbojjphhdboeaafjdilfibonoflhgcde`. Create a separate **Chrome Extension** OAuth client bound only to that Store ID.

Configure its public client ID as the GitHub `main` environment variable `vars.EXTENSITY_DRIVE_CLIENT_ID`. The release workflow:

1. Fails if that variable is absent.
2. Injects it through `EXTENSITY_DRIVE_CLIENT_ID` while building.
3. Strictly validates `dist/manifest.json`.
4. Refuses to bundle unless the packaged value exactly matches the supplied variable.

The workflow never prints the value. Existing Chrome Web Store upload credentials such as `CWS_CLIENT_SECRET` and `CWS_REFRESH_TOKEN` are separate and remain GitHub Actions secrets.

For a local packaging rehearsal, provide the intended public Store client without committing it:

```sh
EXTENSITY_DRIVE_CLIENT_ID='<store-bound-client-id>' npm run build
EXTENSITY_DRIVE_CLIENT_ID='<store-bound-client-id>' npm run bundle:chrome-store
```

## Optional Brave Web fallback

Chrome-only builds and releases leave `js/drive-oauth-config.js` at its placeholder and do not require a Web client. For a Brave-enabled build:

1. Create a **Web application** OAuth client.
2. Add the exact `chrome.identity.getRedirectURL("drive")` URI shown for each supported runtime.
3. Put its public client ID in gitignored `config/drive-oauth-web-client-id.local`, or set GitHub environment variable `vars.EXTENSITY_DRIVE_WEB_CLIENT_ID` for release builds.
4. Run `npm run drive:validate:web` to require both packaged clients.

Never download or paste the Web application's `client_secret` into this repository. Chrome-only validation uses `npm run drive:validate`; it must pass while the optional Web value remains a placeholder.

When Brave selects the Web fallback, a valid Web client saved in **Dashboard → Sync Status** is sufficient at runtime even if the source manifest still contains the safe Chrome-client placeholder. Chrome continues to require a matching `oauth2.client_id` in its built manifest.

## Validation commands

- `npm run check:manifest` validates the placeholder-safe source tree.
- `npm run drive:validate` builds and requires the Chrome client in `dist/`.
- `npm run drive:validate:web` additionally requires the optional Brave Web client.
- `node scripts/validate-manifest.js --manifest-path <path> --web-config-path <path> --require-drive-client` validates an explicit build tree.
- `EXTENSITY_DRIVE_OAUTH_JSON=/path/to/oauth.json npm run check:manifest` compares a secret-free JSON client ID with the manifest. Any root or nested `client_secret` is rejected.

These are offline checks only. Final acceptance requires both the unpacked installation and the installed Store item to authorize and complete create/read/update operations against Drive.

## Using sync (end users)

Open **Options → Google Drive Sync**:

- **Strategy** — merge compatible changes, use this device (overwrite Drive), or use Drive (overwrite this device). Persistent overwrite strategies never bypass failsafes.
- **Periodic**, **Startup**, and **Changes** independently control automatic triggers. Periodic sync has a 15-minute minimum; change sync is debounced and backed by a 30-second alarm.
- **Protect destructive changes** blocks empty replacements, large deletion percentages, 1,000-item deletions, and anomalous automatic additions or replacements. The threshold is clamped to 1–100%. The percentage rules apply only once at least 5 items in a category would be deleted or replaced, so renaming one of two aliases does not pause sync. History is exempt: it is a rolling log.
- The Google Drive Sync section shows the current extension ID and whether the build is local or store.
- Choose categories: Options, Profiles, Aliases, Groups, URL rules, History. A category unchecked on one device is left as it is in the Drive file, so the devices that still sync it keep it.
- **Sync now** performs a three-way item merge against the last durable baseline. One-sided edits propagate and changes to different items merge automatically. Deletions follow the deletion policy: with **Never delete** (the default) an item you delete stays deleted on this device while Drive and the other devices keep it; with **Delete it everywhere (mirror)** a one-sided deletion propagates to every device.
- URL rule and group order syncs. If only one device reordered, its order wins; if both did, the order already on Drive wins. History merges as a log: records from all devices, in time order, newest 500 kept.
- Options that describe one device are not synced: the active profile, migration markers, and how this browser uses Chrome sync storage (sync mode). Profile appearance settings such as colour sync with Profiles.
- **Push to Drive** / **Pull from Drive** are destructive directions. The extension first produces a short-lived preview bound to the current local payload and Drive file version, then snapshots recovery data before writing.
- **Undo last sync** restores the newest entry in the three-deep local backup ring.

The Dashboard **Import / Export** tab exposes only the core sync actions — **Sync Drive**, **Push to Drive**, and **Pull from Drive**. **Undo last sync** and **Save settings** are available under the Dashboard **Sync Status** tab (Undo last sync is also available on the Options page).

The Dashboard **Sync Status** tab now also includes a Drive sync card with the current extension ID, install type, auth path, last sync timestamp, remote file ID, and a direct `Open Google Drive` action.

## Conflicts and recovery

When the same item changes differently on this device and Drive, synchronization pauses without writing either side. Edit-versus-delete pauses only under the mirror policy; under **Never delete** the edit is kept on Drive and the deleting device stays without the item. **Keep this device** or **Use Drive copy** applies only to this item-level (divergence) conflict case; compatible changes remain merged. **Cancel** always performs no write and immediately clears the pause, regardless of conflict type.

Multiple matching app-data files also pause sync and every candidate is reported; duplicates are never silently deleted. Since the app data folder is hidden from the normal Drive web UI (see below), the conflict panel lists each duplicate file (name, modified time, size) with its own **Delete** button so the extras can be removed without leaving the extension. **Keep this device** and **Use Drive copy** are hidden for this case (only **Cancel** is offered) — delete the extra file(s), then Cancel and retry. Drive `version` is checked immediately before upload, and uploaded content is downloaded and verified before local state or the merge baseline advances. A version race, or a local edit made while the sync is running, is re-read and recomputed up to three times for merge runs. An upload that fails before anything local was written drops the transaction journal, so later edits are never rolled back. A verification or partial-write failure retains it; startup restores the saved local snapshot and leaves a recovery notice before another automatic run, unless a manual sync has completed or found both sides matching in the meantime.

Legacy v1 files remain readable and the first successful write snapshots data before producing v2. If a device that has written v2 later sees a v1 file, synchronization pauses as a schema regression rather than discarding deletion history; as with duplicate files, **Keep this device** / **Use Drive copy** are hidden here — verify the account/file, then Cancel and retry.

If a device's remembered sync file no longer exists but another one does (for example after a duplicate was deleted from the other device), the device merges with the remaining file as if syncing for the first time; it never overwrites it.

If a sync is interrupted after it started writing, the next start of the extension restores this device from the backup taken before that sync and shows a notice saying so. Check your data, click **Cancel**, then sync again.

When a change would delete or replace an unusually large share of a category (the destructive-change failsafe), synchronization also pauses. **Keep this device** / **Use Drive copy** are hidden for this case too, since the pause isn't tied to a specific conflicting item — review the change, adjust "Protect destructive changes" in Settings if it's intentional, then Cancel and retry.

## Storage details

- Remote file: `extensity-plus-sync.json` in the Drive app data folder. This folder is hidden by design in the normal Drive web UI (drive.google.com) for every app that uses it, not just Extensity Plus — there is no browsable page for it, so file management (e.g. removing a duplicate) has to go through the extension's own UI or the Drive API directly.
- Device-local metadata: `driveSyncMeta`, `drivePendingConflict`, `driveSyncBackups`, and `driveSyncTxn` in `chrome.storage.local`.
- Portable settings: strategy, trigger flags, failsafe settings, category selection, interval, and last-sync diagnostics in `chrome.storage.sync`.

## Troubleshooting

| Symptom | Action |
|--------|--------|
| “Drive sync is not configured” in Chrome | Build with a Chrome Extension client ID that matches the current runtime ID. |
| “Drive sync is not configured” in Brave even though the Web client is saved | Reload a build containing the Web-fallback configuration fix, then refresh Sync Status. Brave does not require the source manifest's Chrome-client placeholder to be replaced. |
| “OAuth client rejected / invalid client type” | You likely used Desktop OAuth credentials. Create a **Chrome extension** OAuth client and use its `client_id`. |
| “Custom URI scheme is not supported on Chrome apps” in Brave | Configure the **Web application** OAuth fallback and add the two `chromiumapp.org/drive` redirect URIs. |
| Sign-in loop / 401 | Remove the extension from [Google Account permissions](https://myaccount.google.com/permissions) and sync again. |
| Auto-sync fails with auth-needed status | Click **Sync now** once to complete interactive sign-in; background auto-sync then resumes. |
| Multiple same-name sync files exist | Sync pauses and reports every candidate. Delete the extra file(s) directly from the conflict panel's file list (each has its own Delete button), then click Cancel and Sync again. |
| `preview_stale` | Local data or the Drive version changed after preview. Extensity Plus retries the resolve action once automatically; if it still fails, click the resolve button again. |
| `drive_verification_failed` | The downloaded post-write content did not match. The recovery journal is retained; do not clear it manually. |
| Want one side to win outright | Select an overwrite strategy or use **Push**/**Pull**; backups, preview confirmation, verification, and failsafes still apply. |
| History sync is slow/large | Leave **History** unchecked (default). |

## Security policy

- Do **not** store or commit OAuth `client_secret` values in extension source, docs, or chat logs.
- Drive sync for Chrome uses `oauth2.client_id` + `chrome.identity.getAuthToken`.
- Drive sync for Brave fallback uses a Web application client ID + `chrome.identity.launchWebAuthFlow`.
- The browser extension only needs the Web client ID. Keep the Web client secret out of the repo and do not paste it into `config/drive-oauth-web-client-id.local`.
- Desktop OAuth credentials are for CWS automation flows only (see `docs/release-automation.md`), not extension Drive sync.
- Each Drive request has a 15-second attempt timeout and at most three attempts for network failures, HTTP 429, and supported transient 5xx responses. Initial creation reuses one generated Drive file ID so an ambiguous retry cannot create a second file.
