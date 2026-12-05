#!/bin/bash
# ============================================================================
# Fidean Clinic SaaS — safe deploy / preflight
#
# Use this INSTEAD of `pm2 restart` whenever you change code.
# It refuses to restart production if the change cannot start.
#
#   bash clinic-saas-deploy.sh            # check + deploy
#   CHECK_ONLY=1 bash clinic-saas-deploy.sh   # check without restarting
#
# Steps:
#   1. Ecosystem config loads AND its entry file actually exists
#      (the exact fault that caused the 2026-09-30 outage)
#   2. esbuild transform check on src/server.ts — catches syntax errors and
#      import/export problems (e.g. duplicate symbol) BEFORE restart
#   3. Record git HEAD for rollback reference
#   4. pm2 restart, then poll /health until it passes (or 40s timeout)
#   5. On failure: print logs + rollback command; do not leave it silently dead
# ============================================================================
set -uo pipefail

APP="fidean-clinic-saas"
APP_DIR="/root/fidean_workspaces/fidean-clinic-saas"
ECOSYSTEM="${DEPLOY_ECOSYSTEM:-$APP_DIR/ecosystem.config.cjs}"
PORT="${DEPLOY_PORT:-4310}"
HEALTH_URL_LOCAL="http://127.0.0.1:${PORT}/health"
HEALTH_URL_EXTERNAL="${DEPLOY_EXTERNAL_URL:-http://169.58.111.70:${PORT}/health}"
HEALTH_URL="$HEALTH_URL_LOCAL"
CHECK_ONLY="${CHECK_ONLY:-0}"

cd "$APP_DIR" || { echo "🔴 Cannot cd to $APP_DIR"; exit 1; }

step() { echo "  [..] $*"; }
ok()   { echo "  [OK] $*"; }
bad()  { echo "  [FAIL] $*"; }

echo "=== Fidean Clinic SaaS — preflight ==="

# ── 1. Ecosystem config → entry file must exist ──────────────────────────────
step "Validating ecosystem config..."
if [ ! -f "$ECOSYSTEM" ]; then
  bad "ecosystem config missing: $ECOSYSTEM"
  exit 1
fi

ENTRY=$(node -e "
const cfg = require('$ECOSYSTEM');
const a = cfg.apps && cfg.apps[0];
if (!a) { console.error('no apps[0]'); process.exit(2); }
const path = require('path');
const script = a.script;
if (!script) { console.error('apps[0].script is empty'); process.exit(3); }
console.log(path.resolve(a.cwd || process.cwd(), script));
" 2>&1) || { bad "ecosystem config did not load: $ENTRY"; exit 1; }

if [ ! -e "$ENTRY" ]; then
  bad "ecosystem points at a file that does NOT exist: $ENTRY"
  echo "         This is the fault class that took production down on 2026-09-30."
  exit 1
fi
ok "entry exists: $ENTRY"

# Also confirm the args target exists when the entry is an interpreter shim
ARGS=$(node -e "
const c=require('$ECOSYSTEM');
const a=(c.apps&&c.apps[0])||{};
const v=a.args;
if (Array.isArray(v)) console.log(v.join(' '));
else if (typeof v === 'string') console.log(v);
")
if [ -n "$ARGS" ]; then
  for a in $ARGS; do
    if [[ "$a" == *.ts || "$a" == *.js ]]; then
      if [ ! -f "$APP_DIR/$a" ]; then
        bad "ecosystem arg target missing: $APP_DIR/$a"
        exit 1
      fi
      ok "arg target exists: $a"
    fi
  done
fi

# ── 2. Syntax / import check (no side effects — does not boot the app) ───────
step "Transform-checking src/server.ts (esbuild)..."
ESB="$APP_DIR/node_modules/.bin/esbuild"
if [ ! -x "$ESB" ]; then
  bad "esbuild not found at $ESB"
  exit 1
fi

if ! "$ESB" src/server.ts --bundle --platform=node --format=esm \
      --outfile=/dev/null --log-level=warning 2>/tmp/esb.err; then
  bad "syntax/import check FAILED — production left untouched"
  echo ""
  sed 's/^/         /' /tmp/esb.err | head -25
  echo ""
  echo "  Fix the error above, then re-run this script."
  exit 1
fi
ok "syntax + imports clean"

# ── 2b. DB migration guard (no restart on code whose migrations are missing) ─
# A deploy of NEW backend code that queries tables created by an un-applied
# migration will boot into a state where every such query 500s (e.g. the
# clinical_requests snapshot failure). Refuse to start the new code until the
# DB is ready for it. CHEAT_SKIP_MIGRATION=1 bypasses (debug only).
step "Checking the database has the latest migration's objects..."
if [ "${CHEAT_SKIP_MIGRATION:-0}" = "1" ]; then
  ok "CHEAT_SKIP_MIGRATION set — skipping DB migration guard (debug only)"
elif command -v psql >/dev/null 2>&1 && command -v sudo >/dev/null 2>&1 && sudo -n -u postgres psql -Atqc "SELECT 1" clinic >/dev/null 2>&1; then
  # Expected objects after 018_clinical_requests.sql. If any is missing the app
  # code (which references them) must NOT restart yet.
  MISSING=$(sudo -u postgres psql -Atqc "
    SELECT 'clinical_requests' FROM pg_tables WHERE schemaname='public' AND tablename='clinical_requests'
    UNION ALL
    SELECT 'clinical_request_items' FROM pg_tables WHERE schemaname='public' AND tablename='clinical_request_items'
    UNION ALL
    SELECT 'invoices.clinical_request_id' FROM information_schema.columns WHERE table_schema='public' AND table_name='invoices' AND column_name='clinical_request_id';
  " clinic 2>/dev/null | wc -l | tr -d ' ')
  if [ "$MISSING" = "3" ]; then
    ok "DB migration objects present (clinical_requests + items + invoices column)"
    # Tables existing is not enough — the app role must be able to READ them.
    # A migration run as postgres leaves tables owned by postgres with no grants
    # for the app role → /snapshot 500s invisibly (the 2026-11-06 stuck-loading).
    step "Verifying the app role (clinic) can read the migrated objects..."
    APP_READ=$(sudo -u postgres psql -Atqc "SET ROLE clinic; SELECT count(*) FROM clinical_requests; SELECT count(*) FROM clinical_request_items;" clinic 2>/dev/null | paste -sd ',' -)
    if [ "$APP_READ" = "0,0" ] || [ "$APP_READ" = "0" ]; then
      ok "app role can read migrated objects (clinic query result: $APP_READ)"
    else
      bad "app role cannot read the migrated tables (result: '$APP_READ')."
      echo "         Fix the grants, e.g.:"
      echo "           sudo -u postgres psql -d clinic -c \"GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO clinic; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO clinic;\""
      exit 1
    fi
  else
    bad "database migration 018 is NOT fully applied (found $MISSING/3 objects)."
    echo "         Deploying new code now would 500 on every /snapshot (the 14:38 outage)."
    echo "         Apply the migration first, e.g.:"
    echo "           sudo -u postgres psql -d clinic -f $APP_DIR/docs/migrations/018_clinical_requests.sql"
    echo "           sudo -u postgres psql -d clinic_staging -f $APP_DIR/docs/migrations/018_clinical_requests.sql"
    exit 1
  fi
else
  bad "cannot run the DB guard (psql/sudo/postgres unavailable) — refusing to auto-restart blindly"
  echo "         Re-run with CHEAT_SKIP_MIGRATION=1 only if you have verified the DB another way."
  exit 1
fi

# ── 3. Record current revision for rollback ─────────────────────────────────
REV=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
DIRTY=$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')
step "Current revision: $REV (uncommitted files: $DIRTY)"

if [ "$CHECK_ONLY" = "1" ]; then
  echo ""
  echo "=== Preflight PASSED (CHECK_ONLY — production not restarted) ==="
  exit 0
fi

# ── 4. Restart + verify ─────────────────────────────────────────────────────
echo ""
step "Restarting $APP (startOrReload — reapplies HOST/PORT from ecosystem config)..."
pm2 startOrReload ecosystem.config.cjs --only "$APP" >/dev/null 2>&1

step "Waiting for /health to pass locally (max 40s)..."
HEALTHY=0
for i in $(seq 1 20); do
  sleep 2
  R=$(curl -s -m 5 "$HEALTH_URL_LOCAL" 2>/dev/null || echo "")
  if echo "$R" | grep -q '"ok":true'; then
    HEALTHY=1
    ok "locally healthy after $((i*2))s: $R"
    break
  fi
done

# Binding assertion: an app bound to 127.0.0.1 answers on localhost but is
# invisible to the internet. That is the exact regression behind the Oct 2026
# outages, so a deploy must never be declared OK in that state.
if [ "$HEALTHY" = "1" ]; then
  step "Asserting port $PORT is bound to 0.0.0.0 (externally reachable)..."
  if ss -tlnp 2>/dev/null | grep -q "0.0.0.0:$PORT"; then
    ok "bound to 0.0.0.0:$PORT"
  else
    HEALTHY=0
    bad "port $PORT is NOT bound to 0.0.0.0 — the app would be unreachable from outside"
  fi
fi

if [ "$HEALTHY" = "1" ]; then
  step "Asserting the public endpoint responds..."
  if curl -s -m 10 "$HEALTH_URL_EXTERNAL" 2>/dev/null | grep -q '"ok":true'; then
    ok "public endpoint OK ($HEALTH_URL_EXTERNAL)"
  else
    HEALTHY=0
    bad "public endpoint did not respond ($HEALTH_URL_EXTERNAL)"
  fi
fi

# ── 5. Outcome ──────────────────────────────────────────────────────────────
if [ "$HEALTHY" = "1" ]; then
  echo ""
  echo "=== ✅ DEPLOY OK — $APP is healthy (rev $REV) ==="
  exit 0
fi

echo ""
bad "app did NOT become healthy within 40s"
echo ""
echo "--- last 20 pm2 logs ---"
pm2 logs "$APP" --lines 20 --nostream 2>&1 | tail -25
echo ""
echo "--- rollback ---"
echo "  cd $APP_DIR && git log --oneline -5"
echo "  git checkout $REV -- . && pm2 startOrReload ecosystem.config.cjs --only $APP"
echo ""
echo "=== 🔴 DEPLOY FAILED — manual attention needed ==="
exit 1
