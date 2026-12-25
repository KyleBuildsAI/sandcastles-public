#!/usr/bin/env bash
# SandCastles Pre-Build Verification
# Run this BEFORE starting the build to confirm your environment is ready.
# Every check must pass or the build will fail later in confusing ways.

set -euo pipefail

GREEN='\033[0;32m'
RED='\033[0;31m'
NC='\033[0m'
BOLD='\033[1m'

FAIL=0

pass() { echo -e "  ${GREEN}PASS${NC} $1"; }
fail() { echo -e "  ${RED}FAIL${NC} $1"; ((FAIL++)); }

echo -e "${BOLD}=== SandCastles Pre-Build Check ===${NC}"
echo ""

# Docker
echo -e "${BOLD}Docker:${NC}"
if command -v docker &>/dev/null; then
  pass "docker is installed ($(docker --version | head -1))"
else
  fail "docker is not installed"
fi

if docker info &>/dev/null; then
  pass "docker daemon is running"
else
  fail "docker daemon is not running (try: sudo systemctl start docker)"
fi

if command -v docker compose &>/dev/null || docker compose version &>/dev/null 2>&1; then
  pass "docker compose is available ($(docker compose version --short 2>/dev/null || echo 'version unknown'))"
else
  fail "docker compose is not available"
fi

# Test image pull
echo ""
echo -e "${BOLD}Network / Image Pull:${NC}"
if docker pull alpine:3.20 &>/dev/null; then
  pass "can pull Docker images from Docker Hub"
  docker rmi alpine:3.20 &>/dev/null 2>&1 || true
else
  fail "cannot pull Docker images (check network / DNS / proxy)"
fi

if docker pull ghcr.io/berriai/litellm:v1.82.3-stable.patch.2 &>/dev/null; then
  pass "can pull LiteLLM image from GHCR"
else
  fail "cannot pull LiteLLM image from GHCR (check network access to ghcr.io)"
fi

# Git
echo ""
echo -e "${BOLD}Git:${NC}"
if command -v git &>/dev/null; then
  pass "git is installed ($(git --version))"
else
  fail "git is not installed (apt install git)"
fi

# .env file
echo ""
echo -e "${BOLD}Environment:${NC}"
if [ -f .env ]; then
  pass ".env file exists"
else
  fail ".env file not found (copy .env.example to .env and fill in values)"
fi

if [ -f .env ]; then
  set -a
  source .env
  set +a

  if [ -n "${POSTGRES_PASSWORD:-}" ] && [ "${POSTGRES_PASSWORD}" != "" ]; then
    pass "POSTGRES_PASSWORD is set"
  else
    fail "POSTGRES_PASSWORD is empty in .env"
  fi

  if [ -n "${REDIS_PASSWORD:-}" ] && [ "${REDIS_PASSWORD}" != "" ]; then
    pass "REDIS_PASSWORD is set"
  else
    fail "REDIS_PASSWORD is empty in .env"
  fi

  if [ -n "${LITELLM_MASTER_KEY:-}" ] && [ "${LITELLM_MASTER_KEY}" != "" ]; then
    pass "LITELLM_MASTER_KEY is set"
  else
    fail "LITELLM_MASTER_KEY is empty in .env"
  fi

  if [ -n "${ANTHROPIC_API_KEY:-}" ] && echo "${ANTHROPIC_API_KEY}" | grep -q "^sk-ant-"; then
    pass "ANTHROPIC_API_KEY is set and looks valid (starts with sk-ant-)"
  else
    fail "ANTHROPIC_API_KEY is missing or does not start with sk-ant-"
  fi
fi

# Test Anthropic API connectivity
echo ""
echo -e "${BOLD}Anthropic API:${NC}"
if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  API_TEST=$(curl -sf -o /dev/null -w "%{http_code}" \
    -X POST https://api.anthropic.com/v1/messages \
    -H "x-api-key: ${ANTHROPIC_API_KEY}" \
    -H "anthropic-version: 2023-06-01" \
    -H "content-type: application/json" \
    -d '{"model":"claude-haiku-4-5-20251001","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}' \
    2>/dev/null || echo "000")
  if [ "${API_TEST}" = "200" ]; then
    pass "Anthropic API responds (HTTP 200)"
  elif [ "${API_TEST}" = "401" ]; then
    fail "Anthropic API key is invalid (HTTP 401)"
  elif [ "${API_TEST}" = "000" ]; then
    fail "Cannot reach api.anthropic.com (check network / DNS)"
  else
    fail "Anthropic API returned unexpected HTTP ${API_TEST}"
  fi
else
  fail "Skipping API test (no ANTHROPIC_API_KEY set)"
fi

# Disk space
echo ""
echo -e "${BOLD}Resources:${NC}"
AVAILABLE_GB=$(df -BG . 2>/dev/null | tail -1 | awk '{print $4}' | tr -d 'G')
if [ "${AVAILABLE_GB:-0}" -gt 10 ]; then
  pass "Disk space: ${AVAILABLE_GB}GB available (need 10GB minimum for images + data)"
else
  fail "Disk space: only ${AVAILABLE_GB:-unknown}GB available (need at least 10GB)"
fi

FREE_MEM_MB=$(free -m 2>/dev/null | awk '/Mem:/ {print $7}' || echo "0")
if [ "${FREE_MEM_MB:-0}" -gt 2048 ]; then
  pass "Available memory: ${FREE_MEM_MB}MB (need 2GB minimum for Phase 1 containers)"
else
  fail "Available memory: ${FREE_MEM_MB:-unknown}MB (need at least 2GB free)"
fi

# Results
echo ""
if [ "${FAIL}" -eq 0 ]; then
  echo -e "${GREEN}${BOLD}ALL CHECKS PASSED${NC}"
  echo "Environment is ready. You can start the build."
  exit 0
else
  echo -e "${RED}${BOLD}${FAIL} CHECK(S) FAILED${NC}"
  echo "Fix all failures before starting the build."
  exit 1
fi
