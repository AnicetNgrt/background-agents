#!/bin/bash
# Builds the Open-Inspect template box on Ascii Box.
#
# Creates a fresh box, uploads provision-template.sh, runs it detached (the Box
# commands API caps each command at 60s, so provisioning runs under nohup and
# this script polls a status marker), then stops (archives) the box. The
# printed box id is what you set as BOX_TEMPLATE_BOX_ID on the control plane —
# session sandboxes are forked from it in seconds.
#
# Requires: curl, jq, and BOX_API_KEY in the environment.
# Optional: BOX_API_URL (default https://ascii.dev/api/box/v1),
#           OI_REPO_URL / OI_REPO_REF forwarded to the provision script.
set -euo pipefail

BOX_API_URL="${BOX_API_URL:-https://ascii.dev/api/box/v1}"
BOX_API_KEY="${BOX_API_KEY:?BOX_API_KEY is required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROVISION_TIMEOUT_SECONDS="${PROVISION_TIMEOUT_SECONDS:-1800}"

api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -X "$method" "$BOX_API_URL$path" \
    -H "Authorization: Bearer $BOX_API_KEY" \
    -H "Content-Type: application/json")
  [ -n "$body" ] && args+=(-d "$body")
  local response
  response="$(curl "${args[@]}")"
  if [ "$(echo "$response" | jq -r '.ok // true')" = "false" ]; then
    echo "Box API error ($method $path): $(echo "$response" | jq -r '.message // .error.message // "unknown"')" >&2
    return 1
  fi
  echo "$response"
}

echo "==> Creating build box"
BOX_ID="$(api POST /boxes '{"ttlSeconds": 14400, "noEnv": true}' | jq -r '.box.id')"
echo "    box id: $BOX_ID"

cleanup_on_error() {
  echo "!! Build failed — deleting box $BOX_ID" >&2
  api DELETE "/boxes/$BOX_ID" > /dev/null || true
}
trap cleanup_on_error ERR

echo "==> Waiting for box to be ready"
for _ in $(seq 1 100); do
  STATE="$(api GET "/boxes/$BOX_ID" | jq -r '.box.state')"
  case "$STATE" in
    ready|idle|running) break ;;
    error) echo "Box entered error state" >&2; false ;;
    *) sleep 3 ;;
  esac
done
[ "$STATE" = "ready" ] || [ "$STATE" = "idle" ] || [ "$STATE" = "running" ] \
  || { echo "Box not ready (state: $STATE)" >&2; false; }

echo "==> Uploading provision script"
UPLOAD_BODY="$(jq -n --rawfile content "$SCRIPT_DIR/provision-template.sh" \
  '{path: ".openinspect/provision-template.sh", content: $content, encoding: "utf8"}')"
api PUT "/boxes/$BOX_ID/files" "$UPLOAD_BODY" > /dev/null

echo "==> Launching provisioning (detached)"
ENV_PREFIX=""
[ -n "${OI_REPO_URL:-}" ] && ENV_PREFIX+="OI_REPO_URL=$(printf %q "$OI_REPO_URL") "
[ -n "${OI_REPO_REF:-}" ] && ENV_PREFIX+="OI_REPO_REF=$(printf %q "$OI_REPO_REF") "
api POST "/boxes/$BOX_ID/commands" "$(jq -n --arg cmd \
  "nohup env ${ENV_PREFIX}bash .openinspect/provision-template.sh > /dev/null 2>&1 < /dev/null & echo launched" \
  '{command: $cmd, timeoutSeconds: 30}')" > /dev/null

echo "==> Waiting for provisioning to finish (up to ${PROVISION_TIMEOUT_SECONDS}s)"
DEADLINE=$(( $(date +%s) + PROVISION_TIMEOUT_SECONDS ))
while :; do
  STATUS="$(api POST "/boxes/$BOX_ID/commands" \
    '{"command": "cat .openinspect/provision.status 2>/dev/null || echo pending", "timeoutSeconds": 15}' \
    | jq -r '.stdout' | tr -d '[:space:]')"
  case "$STATUS" in
    done) echo "    provisioning done"; break ;;
    failed*)
      echo "Provisioning failed. Last log lines:" >&2
      api POST "/boxes/$BOX_ID/commands" \
        '{"command": "tail -50 .openinspect/provision.log", "timeoutSeconds": 15}' \
        | jq -r '.stdout' >&2
      false ;;
    *)
      [ "$(date +%s)" -lt "$DEADLINE" ] || { echo "Provisioning timed out" >&2; false; }
      sleep 10 ;;
  esac
done

echo "==> Naming and archiving template box"
api PATCH "/boxes/$BOX_ID" '{"name": "open-inspect template", "ttlSeconds": null}' > /dev/null
api POST "/boxes/$BOX_ID/stop" > /dev/null

trap - ERR
echo ""
echo "Template box built. Configure the control plane with:"
echo "  BOX_TEMPLATE_BOX_ID=$BOX_ID"
