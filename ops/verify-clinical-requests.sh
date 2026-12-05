#!/usr/bin/env bash
# Verify the Clinical Requests deployment. Run on the Clinic host.
set +e
echo "=== health (localhost) ==="
curl -s --max-time 10 http://127.0.0.1:4310/health
echo
echo "=== POST /api/clinical-requests (unauthenticated, expect 401) ==="
curl -s --max-time 10 -o /dev/null -w 'http_code=%{http_code}\n' -X POST http://127.0.0.1:4310/api/clinical-requests
echo "=== app.js clinical-requests marker (frontend) ==="
curl -s --max-time 10 'http://127.0.0.1:4310/app.js?v=clinical-requests-v01' | grep -c 'Clinical Requests'
echo "=== style.css cr-item-row marker ==="
curl -s --max-time 10 'http://127.0.0.1:4310/style.css?v=clinical-requests-v01' | grep -c 'cr-item-row'
echo "=== sw.js cache version ==="
curl -s --max-time 10 http://127.0.0.1:4310/sw.js | grep -o 'fidean-clinic-shell-v[0-9]*' | head -1
echo "=== index.html panel present ==="
curl -s --max-time 10 'http://127.0.0.1:4310/?verify' | grep -c 'inventory-clinical-requests'
echo "=== DB: clinical_requests count (prod / staging) ==="
sudo -u postgres psql -d clinic -Atc 'SELECT count(*) FROM clinical_requests'
sudo -u postgres psql -d clinic_staging -Atc 'SELECT count(*) FROM clinical_requests'
echo "=== invoices.clinical_request_id exists ==="
sudo -u postgres psql -d clinic -Atc "SELECT count(*) FROM information_schema.columns WHERE table_name='invoices' AND column_name='clinical_request_id'"
echo "=== DONE ==="