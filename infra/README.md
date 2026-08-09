# Infrastructure

Resources here are created directly with the AWS CLI rather than through a provisioning tool. This
file is the record of what exists and how to change it.

## Deep-health watchdog

Guards against the failure mode described in TODO.md §0.1: the RDS-managed secret rotates every
7 days, ECS only injects secrets at container start, and a task that keeps a stale password returns
500 from every database-backed endpoint while `/health` — and therefore the ALB health check —
stays green. Production was broken that way for roughly two weeks before anyone noticed.

| Resource | Name |
|---|---|
| Lambda | `pingig-health-watchdog` (python3.12, source in `lambda/health-watchdog/handler.py`) |
| IAM role | `pingig-health-watchdog-role` (inline `pingig-health-watchdog` + `AWSLambdaBasicExecutionRole`) |
| Schedule | EventBridge rule `pingig-health-watchdog-schedule`, `rate(5 minutes)` |
| Metrics | `PinGig/Health` → `DeepHealthy` (1/0), `AutoRedeploys` (count), dimension `Service=pingig-service` |
| Alarm | `pingig-api-deep-health` — 3 consecutive 5-minute periods of `DeepHealthy < 1`, missing data treated as breaching |
| Notifications | SNS topic `pingig-alerts` → email `team@pin-gig.com` |

Each run probes `GET https://api.pin-gig.com/health/deep`, publishes the metric, and — only when the
endpoint explicitly answers 503 with a `checks` object naming a failed dependency — forces a new ECS
deployment so the replacement task reads the current secret. Timeouts, 404s and ALB 502s raise the
alarm but do **not** trigger a redeploy, because redeploying on every unknown failure risks turning
a blip into a restart loop. A 15-minute cooldown prevents repeat deployments while one is rolling.

### Why not an EventBridge rule on the rotation event

That was the original plan. Secrets Manager `RotationSucceeded` reaches EventBridge via CloudTrail,
and this account has no trail configured, so the rule would never have fired. Polling the deep
health endpoint needs no trail and covers every way the database or Redis can become unreachable,
not just rotation. The trade-off is latency: up to 5 minutes to notice, plus deployment time,
instead of reacting the moment the secret rotates.

If instant reaction is wanted later, create a CloudTrail trail and add a rule matching source
`aws.secretsmanager`, event name `RotationSucceeded`, filtered to the RDS cluster secret ARN,
targeting the same Lambda.

### Updating the Lambda

```bash
cd infra/lambda/health-watchdog
zip -q /tmp/watchdog.zip handler.py
aws lambda update-function-code \
  --function-name pingig-health-watchdog \
  --zip-file fileb:///tmp/watchdog.zip
```

### Checking on it

```bash
# Latest decisions (the handler prints one JSON line per run)
aws logs tail /aws/lambda/pingig-health-watchdog --since 30m

# Current alarm state
aws cloudwatch describe-alarms --alarm-names pingig-api-deep-health \
  --query 'MetricAlarms[].StateValue' --output text

# Run it on demand
aws lambda invoke --function-name pingig-health-watchdog /tmp/out.json && cat /tmp/out.json
```

The email subscription on `pingig-alerts` must be confirmed from the inbox before any alarm mail is
delivered. Until then the alarm still changes state, it just notifies nobody.
