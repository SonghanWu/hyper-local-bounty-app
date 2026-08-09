"""
Deep-health watchdog for the PinGig API.

Why this exists
---------------
DB_PASSWORD comes from the RDS-managed secret, which rotates every 7 days. ECS
injects secrets as environment variables at container start, so a long-running
task keeps the password it read on boot and can no longer authenticate after a
rotation. Every database-backed endpoint then returns 500 while /health -- which
touches nothing -- stays green, so the ALB health check and the ECS service
status stay green too. Production was broken this way for roughly two weeks in
2026 before anyone noticed.

The original plan was an EventBridge rule on the Secrets Manager
`RotationSucceeded` event. That event is delivered via CloudTrail, and this
account has no trail configured, so the rule would never fire. Polling the deep
health endpoint is not only trail-independent, it also covers every other way
the database or Redis can become unreachable -- not just rotation.

What it does
------------
Every run:
  1. GET {API_URL}/health/deep
  2. Publish a PinGig/Health -> DeepHealthy metric (1 healthy, 0 not) that a
     CloudWatch alarm watches.
  3. If -- and only if -- the endpoint explicitly reports a dependency failure
     (HTTP 503 with a `checks` object), force a new ECS deployment so the new
     task reads the current secret value.

Step 3 is deliberately narrow. A timeout, a 404 or an ALB 502 all mean
"something is wrong, but not necessarily something a redeploy fixes", so those
raise the alarm without touching the service. Redeploying on every unknown
failure risks a restart loop that turns a blip into an outage.
"""

import json
import os
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

import boto3

API_URL = os.environ.get("API_URL", "https://api.pin-gig.com")
CLUSTER = os.environ.get("ECS_CLUSTER", "pingig-cluster")
SERVICE = os.environ.get("ECS_SERVICE", "pingig-service")
METRIC_NAMESPACE = os.environ.get("METRIC_NAMESPACE", "PinGig/Health")
REQUEST_TIMEOUT_SECONDS = int(os.environ.get("REQUEST_TIMEOUT_SECONDS", "10"))

# Do not force another deployment if one started within this window. A rolling
# deploy plus container start takes a couple of minutes; without this guard a
# still-unhealthy service would be redeployed on every single run.
REDEPLOY_COOLDOWN_MINUTES = int(os.environ.get("REDEPLOY_COOLDOWN_MINUTES", "15"))

ecs = boto3.client("ecs")
cloudwatch = boto3.client("cloudwatch")


def probe():
    """Return (healthy, actionable, detail) for the deep health endpoint."""
    url = f"{API_URL}/health/deep"
    try:
        with urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            body = json.loads(response.read().decode("utf-8"))
            return True, False, {"status": response.status, "body": body}
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = {"raw": raw[:500]}

        # 503 with a checks object is the endpoint telling us, in its own words,
        # which dependency is down. That is the only case a redeploy addresses.
        actionable = error.code == 503 and isinstance(body.get("checks"), dict)
        return False, actionable, {"status": error.code, "body": body}
    except Exception as error:  # timeout, DNS, connection reset, bad JSON
        return False, False, {"status": None, "error": repr(error)}


def deployment_in_progress_or_recent():
    """True if a deploy is running or finished inside the cooldown window."""
    described = ecs.describe_services(cluster=CLUSTER, services=[SERVICE])
    services = described.get("services", [])
    if not services:
        # Cannot see the service; do not act blindly.
        return True

    cutoff = datetime.now(timezone.utc) - timedelta(minutes=REDEPLOY_COOLDOWN_MINUTES)
    for deployment in services[0].get("deployments", []):
        if deployment.get("rolloutState") == "IN_PROGRESS":
            return True
        created_at = deployment.get("createdAt")
        if created_at and created_at > cutoff:
            return True
    return False


def put_metric(healthy, redeployed):
    cloudwatch.put_metric_data(
        Namespace=METRIC_NAMESPACE,
        MetricData=[
            {
                "MetricName": "DeepHealthy",
                "Dimensions": [{"Name": "Service", "Value": SERVICE}],
                "Value": 1 if healthy else 0,
                "Unit": "None",
            },
            {
                "MetricName": "AutoRedeploys",
                "Dimensions": [{"Name": "Service", "Value": SERVICE}],
                "Value": 1 if redeployed else 0,
                "Unit": "Count",
            },
        ],
    )


def lambda_handler(event, context):
    healthy, actionable, detail = probe()
    redeployed = False
    reason = None

    if healthy:
        reason = "healthy"
    elif not actionable:
        reason = "unhealthy but not actionable; alarming without redeploying"
    elif deployment_in_progress_or_recent():
        reason = "unhealthy but a deployment is in progress or recent; waiting"
    else:
        ecs.update_service(
            cluster=CLUSTER, service=SERVICE, forceNewDeployment=True
        )
        redeployed = True
        reason = "unhealthy dependency reported; forced a new deployment"

    put_metric(healthy, redeployed)

    result = {
        "healthy": healthy,
        "actionable": actionable,
        "redeployed": redeployed,
        "reason": reason,
        "probe": detail,
    }
    print(json.dumps(result, default=str))
    return result
