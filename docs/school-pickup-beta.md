# School pickup milestone

Family beta for build 0.1.0 (8). Use the isolated checks below before activating the hosted worker.

## Family experience

1. A parent connects their own read-only Gmail. The existing Gmail sync checks recent messages. Under Connections, **Check school email** runs a separate bounded search. **Allow automatic school checks** is optional and requires an operational worker. Confirm the time of the last successful school check.
2. The email recipient opens Today, checks the original source, student, date, school-local dismissal and proposed household driver. Missing or ambiguous hints need manual confirmation. A possible shared scheduling overlap appears in the preview. Pepper cannot infer a driver's availability from private commitments.
3. **No change needed** closes this message for the recipient. **Update pickup and ask** commits a single school-day exception and a shared Pepper ride, preserving other dates. The family sees the ride. The message, sender and link remain private. A previously accepted driver must accept the new time again.
4. The assigned adult chooses **I can drive** or **I can’t drive**. Declining leaves coverage open. A household adult may request another driver. The student and adults involved see the current status in Today. An old driver is alerted when replaced. No outside driver, invitation, email or text message is contacted.
5. **Got it** acknowledges that person's update. Adults can expand **Family updates** on a confirmation to see acknowledgements. Driver acceptance, APNs acceptance and reading an alert are separate facts.

## Limits and safety

- A structured school profile, school year and applicable schedule are required. Free-text profile fields alone cannot establish those facts. Unknown days, a school closure, conflicting official exceptions, ambiguous rides and externally linked rides stop the update. A missing ride can be created from the resolved school day. Only shared household commitments that cover pickup time are checked for an adult conflict.
- Text-based English dismissal notices only. One student and date per review. Check attachments, cancellations, multi-date and sibling notices directly with school. Receipt time determines relative dates. Review the date, especially at year boundaries. Up to 50 search results in a seven-day window with one hour of overlap after a completed scan. Truncation or failure leaves the last successful check unchanged. A new message can require a new review.
- No changes to Gmail or Google Calendar. The privacy boundary covers email and alert routing. Approving creates household-visible schedule details. The private cache holds sender, subject, source link, date/time hints and review state until the Gmail connection is removed. Disconnecting removes those private records. Shared rides, reviewed schedules and the audit trail remain.
- In-app updates use authenticated foreground checks, on resume and every 30 seconds while open. Opening a push asks for the latest authorized feed. A push has generic text only. Each alert is queued once per registered device and revision. Transient failures retry on subsequent worker calls, up to five attempts within one day. A retired token is removed on HTTP 410. No delivery or acknowledgement guarantee follows from queueing.
- Use direct contact for a time-sensitive change until the driver explicitly confirms. Never assume coverage from a requested pickup.

## Repeatable isolated verification

Use a clean disposable checkout with Node 24, npm ci, a matching Chrome binary and Docker. Install the test-only Node dependencies in its dedicated parent directory so the web lockfile stays unchanged. Run from the disposable checkout root. The tests leave synthetic rows in this disposable database. The image's local companion storage service is absent, so a minimal storage bucket catalog is provided for migration replay.

```sh
set -eu
npm ci --ignore-scripts --no-audit --no-fund
npm install --prefix .. --ignore-scripts --no-save --no-package-lock postgres@3.4.7 jose@6.1.3 playwright@1.62.1
pickup_db=$(docker run -d --rm -p 127.0.0.1:55683:5432 -e POSTGRES_PASSWORD=school_local_fixture \
  public.ecr.aws/supabase/postgres:17.6.1.167 postgres -c config_file=/etc/postgresql/postgresql.conf)
trap 'docker stop "$pickup_db" >/dev/null' EXIT
until docker exec "$pickup_db" pg_isready -U postgres -d postgres -h 127.0.0.1 >/dev/null; do sleep 1; done
docker exec -i "$pickup_db" psql -Xq -v ON_ERROR_STOP=1 -U supabase_admin -d postgres <<'SQL'
create table if not exists storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
grant all on storage.buckets to postgres;
SQL
cat supabase/tests/local_supabase_platform_prerequisites.sql supabase/migrations/*.sql | docker exec -i "$pickup_db" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d postgres
(echo "set pepper.disposable_rehearsal='school_pickup';"; cat supabase/tests/school_pickup_local_rollback.sql supabase/migrations/20261223222544_school_pickup_changes.sql) | docker exec -i "$pickup_db" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d postgres
PEPPER_PICKUP_BROWSER=1 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test --test-force-exit supabase/tests/school_pickup_local.test.mjs
```

The fixture blocks provider network requests, uses dummy identities and exercises the actual Edge handler functions in Node with a Deno adapter. The browser test mounts the actual pickup component against those handlers. It does not test the hosted shell, real email delivery, an Apple provider response, biometric unlock or an iPhone.

## Beta rollout and rollback

- Confirm the beta revision, profile and schedule prerequisites, active adult and student roles, and recovery from a backup before changing hosted data. Apply only the new pickup migration. Verify private table RLS and denied browser grants. Deploy the matching pepper-integrations, pepper-family-api and pepper-horizon functions with shared modules, then the web bundle. Preserve the current gateway authentication settings.
- Apply the school_pickup_tick migration and deploy pepper-integrations before activating the dedicated schedule in supabase/ops/school_pickup_beta.sql on the beta project only. Keep PEPPER_PICKUP_WORKER_KEY (at least 32 random characters) in server secrets. Never place it in cron or the HTTP queue. The job issues a random 30-second ticket and the function atomically consumes it before checking for work. No account information is returned. Verify the initial health request, then expect no HTTP calls while idle.
- The minute job checks one eligible opted-in connection, with at least five minutes between attempts per account, and drains eligible push retries. Monitor last successful checks, rejected calls and pending deliveries. Pause with `select cron.unschedule('pepper-school-pickup');` before rollback. Neither migration enables scheduling. Keep cron execution disabled when restoring backups.
- Enable Push Notifications for the existing com.dkanneman.pepper App ID, verify the entitlement in the signed provisioning profile and configure PEPPER_APNS_KEY_ID and PEPPER_APNS_KEY only on the server. The sender targets production APNs for TestFlight. The simulator build cannot prove device registration or delivery. Verify the next available Apple build number before signing.
- Canary with one harmless synthetic school email, two adult accounts and the student. Verify original privacy, correct local time, no shared write until review, request on the locked driver phone, tap through unlock, decline/reassignment, confirmation, participant notifications, acknowledgement, refresh and no duplicate or unrelated alert. Check that a newer change invalidates a previous acceptance. Stop for any wrong recipient, wrong date, false coverage or failed delivery.
- For rollback, pause the dedicated worker, roll back web and functions together, and retain all shared changes, alerts and audit history for reconciliation. The local SQL rollback refuses populated history and must never be used for live cleanup.
