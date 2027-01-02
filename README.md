# Clash Player Bot

Discord bot with `/player`, `/rank`, `/attacks`, `/defenses`, `/ranked` and `/help`
for Clash of Clans. It runs in GitHub Actions and stays online: each run lasts
about 5h50m, then starts the next one. A check every 30 minutes starts it again
if it stopped.

## Setup

Add these under **Settings > Secrets and variables > Actions > New repository secret**:

| Secret | Needed | What it is |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | the Discord bot's token |
| `COC_EMAIL` | yes | developer.clashofclans.com login email |
| `COC_PASSWORD` | yes | developer.clashofclans.com password |
| `DISCORD_GUILD_ID` | no | your server's id, so commands show up at once |
| `FIREBASE_DATABASE_URL` | no | clan list in `/help` |

The bot doesn't start until the three required secrets are in. To start it
right away, open **Actions > Player Bot > Run workflow**.

Never put a token, password or URL with write access in the code: this repo
can be public.

## Site Runner

Stays online like the bot. It starts the website admin's jobs as soon as a button is
pressed, copies live clan data to the site every 15 minutes (for the clans in the clan list of
the website's admin; the `SITE_CLAN_TAGS` secret is only a backup), updates the live data of
all clan players every hour and, while the Side War page is on, copies that clan's war
every 5 minutes. The hourly update also saves which members were active that day, for
the Activity tab of Clan Details; days older than 90 are removed. When the game gets a
new achievement, the log names it once per run: `jobs/lib/clanActivity.js` has the list
of those that count as activity, and a name can be added there at any time. For another clan
that is opened in that tab it reads the battle logs of the members (`clan-attacks`); the
answer is deleted as soon as the page has read it.

While a CWL runs it also copies the CWL group of every clan in the clan list every 5
minutes, for the Current CWL page: the 8 clans with their players, and every war with both
lineups (`jobs/cwl-live.js`). A finished war is read once. It writes only below
`admin_data/cwl_live`, never to rosters or CWL settings, and keeps only the newest season.
Another clan is read when it is searched there (`clan-cwl`), and that answer is deleted
again. It needs the
`FIREBASE_SERVICE_ACCOUNT` secret. To start it by hand: **Actions > Site runner > Run
workflow**. While it is offline the buttons use Site Jobs, except `clan-attacks` and `clan-cwl`.

It also sends war reminders to the phones of players who asked for them on the website
(`jobs/reminders.js`, `jobs/lib/push.js`): when battle day begins, and 3 hours before the end to
everybody who still has an attack. It reads the regular wars every 5 minutes for that, only while
somebody wants reminders. They go through Firebase Cloud Messaging with the key in
`FIREBASE_SERVICE_ACCOUNT`, so there is no other secret. Phones that were not used for 90 days are
removed.

## Site Jobs

`.github/workflows/site-jobs.yml` runs the website admin's jobs: `refresh-clans`,
`sync-sheets`, `add-player` and `player-live`. The admin buttons start it, or use
**Actions > Site jobs > Run workflow**. It never runs on a schedule.

| Secret | Needed for | What it is |
| --- | --- | --- |
| `FIREBASE_DATABASE_URL` | all | the website's database |
| `COC_EMAIL`, `COC_PASSWORD` | refresh, add player, player live | same as the bot |
| `GOOGLE_SHEETS_SERVICE_ACCOUNT` | sheets | service account JSON key that can read the sheets |
| `INDEX_SPREADSHEET_ID`, `INDEX_SPREADSHEET_GID` | sheets | the sheet that lists the monthly sheets |
| `FIREBASE_SERVICE_ACCOUNT` | optional | signs in to the database, for when its rules are locked |

Tests: `cd jobs`, `npm ci --ignore-scripts`, `npm test`.
