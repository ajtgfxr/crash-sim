# Crash Lab — browser-only D1 setup

## Important
This package includes two SQL files for use in the Cloudflare Dashboard. No local CMD/PowerShell/Terminal commands are needed for the database setup.

## Start from zero
1. In Cloudflare Dashboard open Storage & databases → D1 → select the intended `crash-lab-db` database → Console.
2. Open `D1_SETUP_FROM_ZERO.sql` from this folder and run its contents in the D1 Console.
3. This script DROPS the existing Crash Lab tables/triggers before recreating the full schema. Use it only because the database is confirmed to contain no data you need.
4. Confirm the tables and triggers were created.
5. Deploy the Worker using the connected GitHub Workers Builds setup.
6. Register your own normal account through the website.
7. In D1 Console, run the contents of `D1_PROMOTE_REGISTERED_USER_TO_ADMIN.sql` after replacing the placeholder username with your exact username. It changes only `role`; it does not alter your password.
8. Sign out/in again, then open `/admin`.

## Deployment note
The Worker still needs a deployment mechanism. Cloudflare Workers Builds uses the configured Deploy command (typically `npx wrangler deploy`) behind the scenes. You do not need to install Wrangler or run CMD yourself, but the build system invokes it for deployment. Do not remove the Deploy command from Workers Builds.

## Configuration
Before deployment, ensure `wrangler.jsonc` contains the real D1 database ID for the `crash-lab-db` database and that the GitHub-connected project root points to the folder containing `package.json` and `wrangler.jsonc`.
