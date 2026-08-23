#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/update-vps.sh"

run_case() {
  local name="$1" local_status="$2" public_status="$3" cloudflared_status="$4" expected_status="$5" expected_text="$6"
  local output status
  set +e
  output=$(MOCK_LOCAL_STATUS="$local_status" MOCK_PUBLIC_STATUS="$public_status" MOCK_CLOUDFLARED_STATUS="$cloudflared_status" UPDATE_SCRIPT_PATH="$SCRIPT" bash -c '
    source "$UPDATE_SCRIPT_PATH"
    curl() {
      local url="${@: -1}"
      if [[ "$url" == *"127.0.0.1:3000"* ]]; then printf "%s" "$MOCK_LOCAL_STATUS"; else printf "%s" "$MOCK_PUBLIC_STATUS"; fi
    }
    systemctl() {
      [[ "$*" == *"cloudflared"* ]] || { echo "unexpected systemctl call: $*" >&2; return 99; }
      [[ "$MOCK_CLOUDFLARED_STATUS" == "active" ]]
    }
    do_health_check
  ' 2>&1)
  status=$?
  set -e
  if [[ "$status" != "$expected_status" ]]; then echo "FAIL $name: expected exit $expected_status, got $status"; echo "$output"; exit 1; fi
  if [[ "$output" != *"$expected_text"* ]]; then echo "FAIL $name: missing diagnostic: $expected_text"; echo "$output"; exit 1; fi
  if [[ "$output" == *"caddy"* || "$output" == *":80"* ]]; then echo "FAIL $name: health check must not depend on Caddy or port 80"; echo "$output"; exit 1; fi
  echo "PASS $name"
}

run_case "local Node failure blocks deployment" "000" "200" "active" "1" "本机 Node 应用未响应"
run_case "public Tunnel failure reports Cloudflare diagnostics" "200" "000" "inactive" "1" "请检查 Tunnel 状态或 Cloudflare DNS 代理"
run_case "local and public health pass without Caddy" "200" "200" "active" "0" "本机 Node 应用与公网 HTTPS 均正常"
