# Workouts app

- `workouts/` is the app. It goes on your website.
- `strava-relay/worker.js` is a small Cloudflare Worker that holds your Strava secret. It does not go on your website.

Step 1 is all you need. Steps 2 to 4 are optional and add one-tap Strava sync.

## 1. Put the app on your site

1. Copy the `workouts` folder to your site, so it opens at something like `https://patrickbaylis.com/workouts/`. It must be https.
2. Open that address on your phone.
   - iPhone: in Safari, tap Share, then Add to Home Screen.
   - Android: in Chrome, open the menu, then Add to Home screen.
3. Always open it from the home screen icon. On iPhone, the icon and Safari keep separate histories.

Anyone with the address can see the workout plan, but not your history or your Strava details.

## Getting a workout onto Strava

1. Finish and save the workout, then tap Save .fit file. On iPhone, choose Save to Files.
2. Open https://www.strava.com/upload/select in your phone's browser or on a computer, and pick the file. The Strava app itself doesn't take files, so if the link opens the app, paste the address into the browser instead.
3. Give it a title and choose who can see it.

## 2. Optional: create the relay (free Cloudflare account)

1. In the Cloudflare dashboard, create a Worker, replace its code with `worker.js`, and deploy. Note its address, e.g. `https://workouts.yourname.workers.dev`.
2. Create a KV namespace and bind it to the Worker with the variable name `TOKENS`.

## 3. Optional: create the Strava API app

This needs an active Strava subscription (Strava's rule since June 2026).

1. Go to https://www.strava.com/settings/api and create an app.
2. Set Authorization Callback Domain to the relay's host only, e.g. `workouts.yourname.workers.dev`.
3. In the Worker's settings, add these variables:

| Name | Type | Value |
|---|---|---|
| `STRAVA_CLIENT_ID` | Text | from Strava |
| `STRAVA_CLIENT_SECRET` | Secret | from Strava |
| `APP_KEY` | Secret | a long random password you make up |
| `APP_ORIGIN` | Text | your site's origin with no path or trailing slash, e.g. `https://patrickbaylis.com` |

`APP_ORIGIN` must match the address bar exactly, including `www` if your site uses it.

## 4. Optional: connect

In the app, open Settings, then Direct Strava sync. Enter the relay address and the same `APP_KEY`, and tap Connect Strava. Leave the upload permission ticked.

## Adding and changing workouts

Workouts are rows in `workouts/workouts.csv`, one row per exercise. Changes show up the next time you open the app, once GitHub Pages has updated (usually a few minutes). If the app is already open, close it fully and reopen it. Changes to the app's own code take one extra open. If a row has a mistake, the home screen says which one.

| Column | What it does |
|---|---|
| `workout` | Name. Blank continues the workout above. Required once per workout. |
| `group` | Exercises with the same group alternate as a superset. Blank means straight sets. |
| `exercise` | Required. |
| `sets` | Required. |
| `target` | Required. `8 to 10`, `30 sec` or `30 to 40 m`. Avoid `8-10`: Excel and Google Sheets can turn it into a date. |
| `per_side` | `yes` for one-sided exercises. |
| `weight` | Starting weight, blank to fill in later, or `body` for no weight. |
| `weight_label` | What the weight means, e.g. `lb total`. Weights are always pounds. |
| `step` | How much + and - change the weight. Use 10 for two-dumbbell lifts (5 per dumbbell). |
| `cue` | Short form reminder. |
| `rest`, `minutes`, `sessions`, `notes` | For the whole workout, on any of its rows. `rest` is in seconds, `sessions` draws the plates (up to 9), and notes are separated with a vertical bar. |

"Last time" follows the exercise name, so keep names the same between workouts.

`codes.js` matches exercise names to Garmin and Strava codes. An exercise that isn't in it still works, but shows as unknown in the .fit file. Add a row there to fix that.

## Good to know

- History is stored only on your phone. Use Save backup file in Settings now and then.
- Reps go to Strava per side, as logged, so Strava's total volume counts one side only.
- Who can see the activity follows your default in Strava.
- Strava's API address changes from `https://www.strava.com/api/v3` to `https://api-v3.strava.com`. The new one opens January 4, 2027, and the old one is due to stop June 1, 2027. To switch, add a Text variable `STRAVA_API` with the new address. Check Strava's docs for the exact form first.
