#!/usr/bin/env bash
# Manual deploy (same steps as .github/workflows/deploy.yml) for when GitHub
# Actions is unavailable. Run from AWS CloudShell in us-east-1:
#   curl -fsSL https://raw.githubusercontent.com/SonghanWu/hyper-local-bounty-app/ops/manual-deploy/scripts/manual-deploy.sh | bash -s <git-ref>
set -euo pipefail
REF=${1:-main}
REGION=us-east-1; CLUSTER=pingig-cluster; SERVICE=pingig-service; CONTAINER=pingig-app
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REG=$ACCOUNT.dkr.ecr.$REGION.amazonaws.com; REPO=pingig-app
WORK=$(mktemp -d); cd "$WORK"
git clone -q https://github.com/SonghanWu/hyper-local-bounty-app.git src && cd src && git checkout -q "$REF"
SHA=$(git rev-parse HEAD); echo "Deploying $SHA"
aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $REG >/dev/null
docker build -q -t $REG/$REPO:$SHA ./backend
docker push -q $REG/$REPO:$SHA; docker tag $REG/$REPO:$SHA $REG/$REPO:latest; docker push -q $REG/$REPO:latest
jq --arg img "$REG/$REPO:$SHA" '.containerDefinitions |= map(if .name=="'$CONTAINER'" then .image=$img else . end)' ecs/task-definition.json > td.json
TD=$(aws ecs register-task-definition --cli-input-json file://td.json --query taskDefinition.taskDefinitionArn --output text)
echo "Registered $TD"
NET=$(aws ecs describe-services --cluster $CLUSTER --services $SERVICE --query 'services[0].networkConfiguration' --output json | jq -c '{awsvpcConfiguration: .awsvpcConfiguration}')
OV='{"containerOverrides":[{"name":"'$CONTAINER'","command":["node","node_modules/.bin/typeorm","migration:run","-d","dist/config/typeorm.config.js"]}]}'
for attempt in 1 2; do
  T=$(aws ecs run-task --cluster $CLUSTER --task-definition "$TD" --launch-type FARGATE --network-configuration "$NET" --overrides "$OV" --query 'tasks[0].taskArn' --output text)
  aws ecs wait tasks-stopped --cluster $CLUSTER --tasks "$T"
  EXIT=$(aws ecs describe-tasks --cluster $CLUSTER --tasks "$T" --query 'tasks[0].containers[0].exitCode' --output text)
  echo "migration exit=$EXIT"; [ "$EXIT" = "0" ] && break
  if [ "$EXIT" = "None" ] && [ $attempt = 1 ]; then continue; fi
  echo "MIGRATION FAILED"; exit 1
done
aws ecs update-service --cluster $CLUSTER --service $SERVICE --task-definition "$TD" --force-new-deployment >/dev/null
echo "waiting for service to stabilize..."; aws ecs wait services-stable --cluster $CLUSTER --services $SERVICE
echo "DEPLOY_OK $TD"
