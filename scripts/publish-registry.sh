#!/usr/bin/env bash
# Publishes server.json to the MCP Registry from a release workflow. The registry checks that the npm version it lists
# exists, and npm can take a few minutes to show a version it has just accepted: 0.4.1 and 0.4.3 both failed here with
# package_version_not_found and passed on a re-run. So this waits until npm shows the version, then publishes, and
# retries only that one error. A version the registry already holds is not a failure.
set -euo pipefail
name=$(node -p 'require("./server.json").packages[0].identifier')
version=$(node -p 'require("./server.json").packages[0].version')
url="https://registry.npmjs.org/$(node -p 'encodeURIComponent(process.argv[1]).replace("%40","@")' "$name")/$version"
for i in $(seq 1 "${NPM_WAIT_TRIES:-40}"); do
  if curl --silent --fail --output /dev/null "$url"; then echo "npm shows $name@$version"; break; fi
  [ "$i" = "${NPM_WAIT_TRIES:-40}" ] && { echo "npm still does not show $name@$version"; exit 1; }
  echo "Waiting for npm to show $name@$version ($i)"; sleep "${NPM_WAIT_SECONDS:-15}"
done
mcp-publisher login github-oidc
for i in $(seq 1 "${PUBLISH_TRIES:-6}"); do
  if out=$(mcp-publisher publish 2>&1); then echo "$out"; exit 0; fi
  echo "$out"
  if echo "$out" | grep -qiE 'already (exists|published)|duplicate'; then echo "This version is already in the registry; nothing to do."; exit 0; fi
  echo "$out" | grep -q 'package_version_not_found' || exit 1
  echo "The registry cannot see the npm version yet; trying again ($i)"; sleep "${PUBLISH_WAIT_SECONDS:-30}"
done
exit 1
