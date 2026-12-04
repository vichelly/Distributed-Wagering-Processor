#!/bin/sh
# Creates the FIFO queues used by the service. Idempotent: create-queue returns
# the existing queue when the attributes match.
set -eu

ENDPOINT="${SQS_ENDPOINT:-http://localhost:4566}"
REGION="${AWS_DEFAULT_REGION:-us-east-1}"
aws_sqs() { aws --endpoint-url "$ENDPOINT" --region "$REGION" sqs "$@"; }

echo "waiting for SQS at $ENDPOINT"
i=0
until aws_sqs list-queues >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then echo "SQS not reachable" >&2; exit 1; fi
  sleep 1
done

aws_sqs create-queue --queue-name wager-transactions-dlq.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=false,MessageRetentionPeriod=1209600 >/dev/null

DLQ_URL=$(aws_sqs get-queue-url --queue-name wager-transactions-dlq.fifo --query QueueUrl --output text)
DLQ_ARN=$(aws_sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)

cat > /tmp/wager-queue-attributes.json <<EOF
{
  "FifoQueue": "true",
  "ContentBasedDeduplication": "false",
  "VisibilityTimeout": "30",
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"$DLQ_ARN\",\"maxReceiveCount\":\"5\"}"
}
EOF
aws_sqs create-queue --queue-name wager-transactions.fifo --attributes file:///tmp/wager-queue-attributes.json >/dev/null

aws_sqs create-queue --queue-name wallet-events.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=false >/dev/null

echo "queues ready:"
aws_sqs list-queues --output text
