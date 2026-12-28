# Running Twring on your own server

The operator guide is published at https://twring.com/self-hosting/guide/. Its source of truth is
`apps/site/self-hosting/guide/index.html`; edit it there and deploy the site
(`scripts/deploy-site.sh`).

Update notice: once a day a self-hosted server asks twring.com whether a newer version is out, and
tells its admins in the app and in `twring status`. It never updates by itself. The request
says it comes from a Twring server and shows its IP address; it carries no version or id. To switch it off, set `TWRING_UPDATE_CHECK=off` in
`/opt/twring/twring.env` and run `twring start` (the server restarts for a moment).

Related:

- The public page: https://twring.com/self-hosting/ (`apps/site/self-hosting/index.html`).
- The installer and the `twring` command: `deploy/selfhost/install.sh`, `deploy/selfhost/twring`.
- Decisions: ADR-034 in `docs/DECISIONS.md`; security notes: section 24 of
  `docs/SECURITY_AND_PRIVACY.md`.
