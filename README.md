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
