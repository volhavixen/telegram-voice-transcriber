# Project map for coding agents

- Production uses the Cloudflare Worker in `cloudflare/` with a Telegram webhook, Workers AI, and a SQLite Durable Object. The previous local polling process is stopped. Do not start polling or replace the production webhook without an explicit cutover plan.
- Cloud runtime: `cloudflare/src/`; deployment tools and checks: `cloudflare/tools/` and `cloudflare/test/`. The retained Python implementation uses `bot.py` and `requirements.txt`; `deploy/` contains the older VPS setup. Architecture: `docs/architecture.md`.
- Read only the files relevant to the requested change. Skip `.venv`, model caches, and Git history unless needed.
- Choose checks for the changed path; documentation-only edits need `git diff --check`. Cloud checks are described in `cloudflare/README.md`; Python checks use `.venv/bin/python -m unittest discover -s tests -q`. GitHub Actions runs tests on push; the legacy VPS deployment additionally requires a manual run with `deploy_legacy_vps` selected and `VPS_DEPLOY_ENABLED=true`. Do not launch it as part of cloud maintenance.
- `.env` and cloud secret files are ignored by Git. Never print or commit their values. Cloud deployment must pass the Free-plan gate; do not enable paid plans or billing changes.
