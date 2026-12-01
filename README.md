# SolarLink 🌌

Cosmic link-in-bio website with Discord and optional Solaris ID sign-in, Node.js, Express and external MySQL.

## Wisp / Pterodactyl deployment

1. Use a **Node.js 20+** server/egg (Node.js 22 LTS recommended) with an allocated HTTP port.
2. Upload repository files or clone the repository into the Wisp server.
3. Import `schema.sql` into an **external MySQL** database (the session table is created automatically).
4. On a fresh deployment, copy `config.example.js` to `config.js` and enter your domain, Discord credentials, MySQL connection, and session secret. On an existing deployment, keep your existing `config.js`. **Never commit real secrets.**
5. In Discord Developer Portal > OAuth2, register exactly `https://YOUR-DOMAIN/auth/discord/callback` as a redirect URI and configure client ID/secret. Only the `identify` scope is needed.
6. Point your domain's HTTPS reverse proxy to the allocated Wisp port. Set `server.baseUrl` to the public HTTPS origin and `discord.redirectUri` to the matching callback in `config.js`. Set `server.trustProxy` to `true` only behind a trusted reverse proxy.
7. Install dependencies with `npm install`. Startup command: **`npm start`** (or main file `server.js` if the egg launches Node directly).
8. Check `/health` and then test Discord login.

Wisp startup templates differ; set `server.port` in `config.js` to the Wisp allocated port, and that outbound connections to Discord and your MySQL host are allowed.

### GitHub auto-updater on Wisp

Use a clean Git clone of `https://github.com/solaristechsvcs/solarlink.git` on `main`, with Node.js 20+, npm, Git and tar available inside the server image. The clone must have outbound access to GitHub and the npm registry. For a private clone, configure a read-only Git credential or SSH deploy key and GitHub host verification before starting Wisp. Use one Wisp process per deployment directory.

1. For an existing server, stop SolarLink and back up MySQL and the real `config.js` to secure storage. The older checkout tracked a placeholder at `config.js`. Bring the updater commit into a clean checkout before restoring the backed-up live file at the new checkout's root. A fresh clone into a separate directory is the safest transition. Verify `git check-ignore config.js` returns `config.js` and leave your existing proxy, port, Discord and MySQL settings in place.
2. For a fresh database, import `schema.sql` once. The updater applies the reviewed appearance, staff, Solaris ID and link-color migrations. The migration account needs schema visibility, `ALTER` on `users` and `profile_links`, `CREATE` for the new tables, `REFERENCES` for the Solaris ID foreign key and `INSERT` on `staff_guard`. The runtime account needs access to the Solaris ID table when that provider is enabled.
3. In Wisp set **Main File** to **`update.js`**. If the egg accepts a full startup command, use **`node update.js`** from the repository root. Keep the supervisor as the foreground process and send it SIGINT or SIGTERM for a normal stop.
4. Start Wisp and look for `[updater] SolarLink ready on port ... (/health OK)`. Verify the public site, Discord sign-in, a saved profile and the staff panel. For an existing database installing staff for the first time, follow the initial administrator procedure below after startup.

The following optional settings belong in the exported object in `config.js`. Restart Wisp to reload them. The default is enabled with 60 seconds between GitHub polls. Setting `enabled: false` turns off polling and retains process supervision.

```js
updater: {
  enabled: true,
  checkInterval: 60
},
```

The updater stages fast-forward commits from GitHub `main` under `.solarlink-updater/`. It installs locked production dependencies with `npm ci --omit=dev --ignore-scripts`, then applies reviewed additive migrations before switching releases. The running application stays up during preparation. The checkout, root `config.js`, and currently installed release dependencies stay in place. Allow disk space for the active, previous and staging releases. Uncommitted edits to tracked files pause updates.

If preparation fails, the current process stays in service. If the new process fails readiness, the supervisor restarts the previous release. A failed commit is retried after a five-minute cooldown. MySQL DDL commits implicitly, so a rollback of application code retains applied schema additions. New or changed migration files require an operator-reviewed upgrade to the supervisor. Review database compatibility and take a backup before updating the supervisor itself.

The foreground supervisor runs from the root checkout. To upgrade the supervisor, stop Wisp cleanly, fast-forward the root checkout and restart Wisp. The saved active release persists across restarts. If an unclean stop leaves `.solarlink-updater/lock/`, verify that the updater and SolarLink process have both stopped before removing that empty lock directory and restarting.

## Routes
- `/auth/discord` — start Discord login
- `/auth/discord/callback` — OAuth2 callback
- `POST /auth/logout` — log out
- `GET /api/me` — authenticated profile
- `PUT /api/me` — save authenticated profile
- `GET /api/profile/:username` — public profile JSON
- `GET /health` — database health check

Profile editing requires a logged-in session. The website's initial client-only preview is being integrated with these endpoints.

## Security
Session data is stored in MySQL. Discord access tokens are used only to fetch identity, not persisted. Cookies are HTTP-only, secure on HTTPS, and SameSite=Lax. Mutating endpoints check Origin. Protect your database credentials and `session.secret` in `config.js`. Do not commit real credentials.

## Staff administration and upgrade of an existing MySQL installation

Back up the database and your deployed `config.js` first. Stop SolarLink in Wisp while applying schema changes. Keep your existing domain, proxy route/IP, allocated port, Discord OAuth settings, session secret and MySQL settings in `config.js`; do not overwrite them with repository placeholders or commit them.

If using the GitHub auto-updater, let it apply migrations 001 and 002 and start the app, then continue at step 4. For a manual deployment, follow all the steps.

1. Deploy the updated files from `main`, preserving the server's `config.js`.
2. For an existing database, run `migration_001_appearance.sql` **only if those four appearance columns have not already been installed**, then run `migration_002_staff.sql` once using your MySQL administration tool. These migrations are not repeatable. For a new database, import `schema.sql`, then migrations 001 and 002 in order. Do not reimport the base schema as a substitute for migrations. All tables must use InnoDB.
3. Install dependencies (`npm install`) and start the app (`npm start`) using the existing Wisp allocation and HTTPS proxy. Check `/health`. A health response checks database connectivity; it does not verify migrations. Check Discord login and profile save as well.
4. Log in once with the Discord account that should be the initial administrator. Obtain its numeric Discord user ID (Discord Developer Mode → Copy User ID); do not use a display name or profile username.
5. In the Wisp console/terminal with the same deployed `config.js`, run `node bootstrap-admin.js YOUR_NUMERIC_DISCORD_ID`. This local database-operator command creates an audit entry and refuses when an active admin already exists. It never restores suspended accounts. It is also the operator recovery command if no active admins remain. No public bootstrap endpoint or automatic first-user promotion exists.
6. Open `/staff` or the **Staff panel** navigation link. Search for users and assign additional admins/staff as needed. No new login is required for role changes. Test the checklist below before reopening service fully.

`GET /api/staff/users?q=...&page=1` lists 50 users per page; `GET /api/staff/audit` returns the most recent 100 actions. `POST /api/staff/users/:id/suspend`, `/restore`, and `/role` require JSON with a nonempty `reason` (max 500 characters), plus `value` for role changes. All staff API paths require a live active staff/admin account. Mutations also require the configured public Origin. Roles are always loaded from MySQL, never accepted from profile updates or cached in session.

Staff can suspend/restore ordinary users; only admins can assign roles or moderate other staff/admins. Nobody may moderate their own account. The last active admin cannot be suspended or demoted. Transactions serialize moderation changes and store the audit row atomically with the change. A failed audit write rolls back the change. Suspensions block authenticated account requests and new OAuth logins, and hide public profiles. Discord identity and profile data remain intact for restoration. Audit records retain numeric actor/target IDs without cascading deletion; the panel is read-only for history. Database operators retain direct database access, so protect those credentials and back up audit history.

Public profiles are available at `/?u=USERNAME`. Active staff and admins both display a **Staff** badge sourced from their current database role. Saved appearance settings and Discord avatar fallback are included. Admins can share a profile URL without exposing private moderation status or audit details.

Validation: run `npm test` and `npm run check`. Before production use, check with separate ordinary/staff/admin accounts: ordinary users cannot open `/staff` or any `/api/staff` path; staff cannot change roles or act on staff; admins cannot act on themselves; suspended sessions immediately lose API access; restore recovers access; cross-origin/missing-Origin mutations are rejected; profile saves cannot change roles; public badges disappear after demotion; audit records show successful changes. Confirm Discord OAuth, profile creation, and image/banner/background/accent settings on your actual HTTPS Wisp deployment. Automated tests use database doubles; they do not replace this MySQL/OAuth smoke test.

To roll back application code, stop the app first and restore the previous release while preserving `config.js`. Older releases do not enforce suspensions; do not run them publicly while relying on moderation. Retain schema additions and audit history, or restore the database backup offline if necessary.

## Shareable profile URLs

After saving a profile, the preview shows its public URL and a **Copy profile link** button. For example, username `xenosphinx` is available at `https://link.solaristechsvcs.com/xenosphinx`. Visitors do not need to log in; the profile displays every saved link in order, appearance settings and any Staff badge. The earlier `/?u=USERNAME` URLs still work. Missing and suspended profiles return 404. Application names `api`, `auth`, `staff`, and `health` are reserved; accounts using those names should choose another username.

This update needs no database migration or config changes. Deploy the updated application files (including `profiles.js`) and restart SolarLink in Wisp. The HTTPS reverse proxy must forward username paths such as `/xenosphinx` to the same Node application as `/`; no extra DNS record is required. Existing saved profiles immediately receive their username URLs.

## Staff profile editing

In the Users tab, select **Edit profile** to change a user's public username, display name, bio, image URLs, accent color or links. Staff can edit ordinary users; admins can also edit other staff/admins. Use your own dashboard for your own profile. A moderation reason is required. Profile editing cannot change Discord identity, role or suspension, and does not restore a suspended account.

Edits and their audit entry are saved in one transaction. Audit history records the actor, target, time, action and reason; it does not store previous profile contents. The editor detects intervening profile changes and asks you to reload instead of overwriting them. Renaming a username changes the public URL; the previous URL is not reserved or redirected.

Deploy `staff.html`, `staff.js`, and the new `staff-profile.js` together and restart SolarLink. No additional database migration is needed beyond the staff migration (002).

## Solaris ID sign-in

1. Back up the SolarLink database and deployed `config.js`. For a manual deployment, apply `migration_003_solaris_id.sql` after migrations 001 and 002, then deploy the code and run `npm ci --omit=dev --ignore-scripts`. If using auto-updates, stop Wisp, fast-forward the root checkout to this release and start Wisp with `update.js` so the new supervisor can stage the release and apply migration 003. Keep Solaris ID disabled in the live config until migration 003 is applied and the Solaris ID release is active.
2. In the Keycloak `solaris-id` realm, configure the confidential `solarlink` client for Standard Flow and S256 PKCE. Allow the exact HTTPS redirect `https://link.solaristechsvcs.com/auth/solaris-id/callback` (use the actual SolarLink origin if different). Keep the default OpenID `profile` and `email` scopes available so the ID token can include the verified-email claim.
3. Copy the `solarisId` section from the repository config template into the existing Wisp config. Set the real client secret only on Wisp. Enable the client in Keycloak, set `solarisId.enabled: true`, and restart SolarLink. Configure and test Keycloak email delivery before opening public registration.
4. Users with existing profiles should sign in with Discord, open **My profile**, then choose **Link Solaris ID** under **Sign-in methods** before their first Solaris ID sign-in. A signed-out Solaris ID user with no link gets a new SolarLink profile. Linking preserves the existing profile and staff role. **Sign out** ends the SolarLink session from either My profile or the staff panel.
5. Test new account sign-in, linking and signing back into an existing profile, Discord sign-in, sign-out, and rejected sign-in for a suspended account before enabling the feature for users. To disable Solaris ID during rollout, set `solarisId.enabled: false` and restart.

## Deploy per-link button colors

For a manual deployment, apply `migration_004_link_colors.sql` after migrations 001–003 and before starting the new application. Existing links retain their default styling until a color is selected. If the app starts against a database without migration 004, profiles and ordinary edits remain available and the owner color picker is disabled. Apply the migration to the database in the deployed config and restart SolarLink to enable it.

For Wisp auto-updates, stop Wisp, fast-forward the root checkout to this release, then start Wisp with `update.js`. The updated supervisor applies migration 004 before switching application releases. Its database account needs `ALTER` on `profile_links`.

## Deploy the VIP role

For manual deployments, apply `migration_005_vip_role.sql` after migration 004 and restart SolarLink. For Wisp auto-updates, stop Wisp, fast-forward the root checkout and restart with `update.js` so the updated supervisor can apply migration 005.

An admin can select **VIP** in the staff panel, enter a moderation reason and select **Assign role**. VIP is a public badge with the same permissions as a regular account. To remove it, assign **user**.
