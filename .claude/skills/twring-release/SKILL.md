---
name: twring-release
description: Steps and traps for shipping any Twring piece. Use when deploying the gateway, publishing the connector bundle, making Android or iOS app builds (TestFlight, Wave 1), releasing the self-host image or the Hermes plugin, cutting GitHub releases, answering whether a change has reached users, or before reloading Caddy or restarting a server.
---

# Releasing Twring

A change is done only when users can get it. Staging comes before production, and production steps need the owner's OK.

| What changed | Release step |
| --- | --- |
| Gateway | Deploy to the server. |
| Connector | `pnpm --filter @twring/connector bundle`, publish the bundle to `/downloads` on the server, then run the site deploy script with `DEPLOY_SITE_CONNECTOR` so the self-host versions file records the bundle's digest. Commit that file. |
| App | New Android and iOS builds. Android goes to Google Play (closed or internal testing first, then production), which is where the join page sends Android users since 2027-01-01. An install from twring.com is signed with another key, so it cannot update to the Google Play version: the person deletes it first. |
| Plugins and integrations (Hermes) | They ship separately from the app. When a shared behaviour changes, check them too, and bump their version only if their own code changed. |

Find scripts and files by what they contain, not by a remembered path:

- the site deploy script: `git grep -l DEPLOY_SITE_CONNECTOR -- scripts`
- the self-host versions file: `git grep -l '"connect": "sha256:' -- '*.json'` (the JSON file the site serves; a TypeScript copy of the same pattern is not the one to commit)
- the Hermes plugin's release workflow: `git ls-files .github/workflows | grep -i hermes`

The site deploy also publishes the self-host kit from the working tree, and `twring update` takes Caddy, LiveKit and the `twring` command from it (ADR-078). Deploy the site only from a branch that has the newest `deploy/selfhost`, and try one real `twring update` on a Linux machine with Docker before a kit with a changed one goes out.

## GitHub releases

Every new version gets a GitHub release.

- **Self-host image:** `selfhost-vX.Y.Z` at the commit it was built from, marked Latest, once its digest is live in the versions file.
- **Hermes plugin:** `hermes-vX.Y.Z` (not Latest), plus a pull request on NousResearch/hermes-agent from the `saasagelabs/hermes-agent` fork that updates `plugin-catalog/twring.yaml`, pinned at a main commit. `hermes plugins install twring` installs only what that catalog lists.

## iOS

- **Runners:** both iOS workflows run on GitHub's `xcode-27` machine with Xcode 27.1 (iOS 27 SDK, which Apple requires for uploads from April 2027). A job "not acquired by Runner" is cancelled after about 15 minutes: re-run it. There is no Intel option any more. To go back, set `macos-15` and Xcode 26.3 in the two workflow files (ADR-070).
- **The first build on the iOS 27 SDK needs the closed-app ring test on a real iPhone** before it reaches anyone (ADR-070).
- **"Defaults.properties couldn't be opened" in the upload step** is Apple's upload service not answering, before anything is sent (28 Dec 2026, Xcode 27.1). The script tries five times. If all fail, start the build again later: the number is still free.
- **An upload reaches no tester by itself.** The `testflight` environment admits `main` only and no longer waits for an approval (owner choice 2026-11-27), so start a production build only with the owner's OK. After Apple processes the build, add it to the external group (Wave 1) and set its notes with the App Store Connect API. Internal groups get every build automatically and refuse a manual add, and the notes field is `whatsNew`.

## Server

- **Reloading Caddy drops every connected computer at once.** It closes all proxied WebSockets. On 2026-11-18 a site change dropped 38 computers, all back within 5 seconds, and the "computers dropping" alert fired. Reload Caddy only at 0 live calls (a reload also cuts a call), and expect that alert.
- **Restarting the gateway (or the server it runs on) also cuts every live call and drops every connected computer.** Check for 0 live calls first. Since 2026-12-06 a gateway restart no longer sends the "computers dropping" alert (drops logged as `shutting_down` do not count), but a Caddy reload still does.
- **`sudo caddy validate` can break the next reload.** Validating as root opens every `output file` log as root and creates any missing one owned by root, and Caddy (running as `caddy`) then refuses the reload with "permission denied". Run `sudo chown -R caddy:caddy /var/log/caddy` after a validate and before `systemctl reload caddy`. On 2026-11-30 this rolled back the first production server switch.
