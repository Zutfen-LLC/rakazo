# Self-hosting the downstream build

Use the existing image Compose stack with `infra/compose/docker-compose.downstream.yml` as the last Compose file. The overlay requires explicit, locally available app and computer image tags, and never pulls replacements for them. Build the app from the reviewed checkout with `infra/compose/Dockerfile` and pass its full commit as `GIT_SHA`. Build the computer from `infra/sandboxes/computer` or load an explicitly approved compatible image. Leave the updater profile off: it follows upstream releases, not this branch.

Use a private environment file outside the checkout, based on `infra/compose/.env.images.example`. Set these additional or overridden values:

```dotenv
RAKAZO_IMAGE=rakazo-downstream/app
RAKAZO_IMAGE_TAG=sha-<reviewed-commit>
RAKAZO_COMPUTER_IMAGE=rakazo-downstream/computer
RAKAZO_COMPUTER_IMAGE_TAG=sha-<reviewed-computer-source>
SANDBOX_MAX_COMPUTERS_PER_USER=0
SANDBOX_MAX_COMPUTERS_PER_SPACE=0
COMPOSE_PROFILES=
```

The count limits are independent; zero means unlimited, and either can be set to a positive cap. The upstream migrator still connects as the migration owner; API and worker share only the selected restricted login. For a genuinely new database, set `POSTGRES_APP_USER=rakazo_runtime` before first initialization. The init script records that login and keeps `rakazo_app` grants-only. For an existing database preserve its current login until the staging cutover procedure verifies the designated login and retirement of legacy logins; changing the variable is not a cutover. Do not re-run the fresh initialization on an existing database. Keep both PostgreSQL passwords, application keys and provider credentials outside the repository. Supply `RAKAZO_DEPLOYED_MIGRATIONS` according to the upstream upgrade procedure; an unpromoted release inventory keeps deferred migrations on hold.

For Strata or another operator-managed OpenAI-compatible model, use the existing `RAKAZO_LOCAL_MODELS` and `RAKAZO_LOCAL_MODELS_URL` settings, with the exact model ID and a URL reachable from both API and worker. Set `RAKAZO_LOCAL_MODELS_API_KEY` only if the endpoint requires it. Model settings are independent of a bot's memory-provider binding.

For Engram, set `SEMANTIC_MEMORY_TRUSTED_ORIGINS` to a comma-separated list of exact HTTPS service origins in the private environment file. An unlisted origin cannot be probed or used. The existing `MCP_ALLOW_PRIVATE_ENDPOINT` operator gate also applies to private service addresses; it is not a substitute for the origin allowlist. Use a distinct least-privilege agent key for each bot.

To set bots up automatically, list both the Engram Portal origin and the Engram service origin in `SEMANTIC_MEMORY_TRUSTED_ORIGINS` for the API and the worker. Each Space then connects with its own token; see [Engram for every bot](memory.md#engram-for-every-bot). Engram must have its agent roster enabled, and bot memory activation must already be complete.

Inspect the resolved Compose stack before starting it. In particular, confirm all app processes use the same reviewed image, the supervisor uses the expected computer image, the updater is absent, and the migration login is separate from the app login. Rendering with `docker compose config` can print credentials; do not publish that output.

A deployment using existing data still requires a separately authorized staging rehearsal with matched recovery assets, the restricted login, retained provider identities and the upstream content-encryption procedure. A successful clean startup is not a substitute for that rehearsal.
