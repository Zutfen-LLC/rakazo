#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

render() {
  env -i PATH="$PATH" HOME="$HOME" \
    POSTGRES_PASSWORD=fixture-owner POSTGRES_APP_PASSWORD=fixture-app \
    SANDBOX_SUPERVISOR_TOKEN=fixture-supervisor SCREEN_PROXY_SECRET=fixture-screens \
    RAKAZO_IMAGE="$1" RAKAZO_IMAGE_TAG=sha-fixture-app \
    RAKAZO_COMPUTER_IMAGE=rakazo-test/computer RAKAZO_COMPUTER_IMAGE_TAG=sha-fixture-computer \
    SANDBOX_MAX_COMPUTERS_PER_USER="$2" SANDBOX_MAX_COMPUTERS_PER_SPACE="$3" \
    RAKAZO_LOCAL_MODELS=fixture-model RAKAZO_LOCAL_MODELS_URL=https://inference.example.invalid/v1 \
    docker compose --env-file /dev/null -f docker-compose.images.yml \
      -f docker-compose.downstream.yml config --format json
}

for limits in '0 0' '5 3'; do
  read -r user_limit space_limit <<< "$limits"
  render rakazo-test/app "$user_limit" "$space_limit" |
    jq -e --arg user "$user_limit" --arg space "$space_limit" '
      .services as $s |
      (all(["api", "web", "worker", "migrate", "supervisor"][];
        $s[.].image == "rakazo-test/app:sha-fixture-app" and $s[.].pull_policy == "never")) and
      $s.computer.image == "rakazo-test/computer:sha-fixture-computer" and
      $s.computer.pull_policy == "never" and
      $s.supervisor.environment.RAKAZO_COMPUTER_IMAGE == $s.computer.image and
      ($s | has("updater") | not) and
      $s.migrate.environment.DATABASE_MIGRATION_URL == "postgres://rakazo:fixture-owner@postgres:5432/rakazo" and
      (all(["api", "worker"][]; $s[.].environment |
        .DATABASE_URL == "postgres://rakazo_app:fixture-app@postgres:5432/rakazo" and
        .SANDBOX_MAX_COMPUTERS_PER_USER == $user and
        .RAKAZO_LOCAL_MODELS == "fixture-model" and
        .RAKAZO_LOCAL_MODELS_URL == "https://inference.example.invalid/v1")) and
      $s.supervisor.environment.SANDBOX_MAX_COMPUTERS_PER_SPACE == $space and
      $s.api.depends_on.migrate.condition == "service_completed_successfully" and
      $s.worker.depends_on.api.condition == "service_healthy"'
done

if refusal=$(render '' 0 0 2>&1); then
  printf 'Missing downstream app image was accepted\n' >&2
  exit 1
fi
[[ "$refusal" == *'Set the downstream app image'* ]]
