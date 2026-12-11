# LLM translator unattended runs

Run commands from the repository root. Copy `.env.example` to `.env` in this
directory and configure the model and endpoint. Host environment variables
override this file. Never commit API keys. The CLI accepts `.mdoc` and `.csv`
inputs; use `npm run translate -- --help` on a Node host for all options.
Keep the source and translation configuration unchanged when resuming progress.
Do not run multiple jobs against the same output files.

The supported settings are `TRANSLATION_MODE`, `TRANSLATION_STRICT_URL`,
`TRANSLATION_STRICT_MODEL`, `TRANSLATION_STRICT_API_KEY`,
`TRANSLATION_GENERAL_URL`, `TRANSLATION_GENERAL_MODEL`,
`TRANSLATION_GENERAL_API_KEY`, and `TRANSLATION_TIMEOUT_MS`.
The Compose service also forwards `TRANSLATION_ENDPOINT`, `TRANSLATION_MODEL`,
`TRANSLATION_API_KEY`, `TRANSLATION_CONCURRENCY`, and `TRANSLATION_RETRIES`
if present, but the current translator does not use these generic settings.

## Native Node/npm

Install the workspace dependencies with `npm ci`, then, for example:

```sh
npm run translate:bg -- -i packages/admin/src/content/en/posts -g "*.mdoc" -l es
npm run translate:status
npm run translate:logs
npm run translate:stop
```

The runner records its PID and appends stdout and stderr to
`.translator/translator.log`. It prevents another native runner from starting
while that PID is alive, but does not coordinate with direct or Docker runs.
Do not invoke start or stop concurrently; wait for start to report its PID
before issuing another runner command.
Check the log for translation errors; an exited process is not necessarily a
successful translation. On POSIX, stopping sends SIGINT to the process group,
waits 15 seconds, then sends SIGTERM if needed. If it still does not exit, the
PID file is retained. On Windows, detached process trees cannot receive a
graceful SIGINT through Node; stop forcibly terminates the tree, so the current
unit may not be saved. If a PID has been reused by another process, inspect the
PID file and process before stopping it.

## Docker Compose

Install Docker and a Compose version supporting optional `env_file` entries.
The translator profile does not run with the default web and admin services.
On Linux, set the host UID and GID when they differ from the default 1000:1000:

```sh
export HOST_UID="$(id -u)" HOST_GID="$(id -g)"
export TRANSLATOR_ARGS='-i packages/admin/src/content/en/posts -g "*.mdoc" -l es'
docker compose --profile translator up -d --build translator
docker compose --profile translator logs -f translator
```

The mounted repository must be writable by that UID and GID, including output
directories. Dependencies remain in anonymous Docker volumes, not on the host.
Use a service endpoint reachable from the container: `localhost` inside a
container is not the host. Configure an accessible host or remote address in
the mode-specific URL in `.env`, or pass `--url`.

For a foreground, one-off job with explicit arguments instead of
`TRANSLATOR_ARGS`:

```sh
docker compose --profile translator run --rm translator -i packages/admin/src/content/en/posts -g "*.mdoc" -l es
```

The `run` arguments replace the configured `TRANSLATOR_ARGS`. For an unattended
job, check its exit status with `docker compose --profile translator ps -a`.
On hosts with npm, the `translate:docker:*` scripts provide equivalent commands
(`npm run translate:docker:stop` stops only the `translator` container without
affecting `web` or `admin`).

## Runner tests

Run `npm run translate:runner:test` to test the native helper with a mock child;
the tests do not contact a translation API.
