#!/bin/bash
# 스토리브릿지를 AWS에 올린다: S3 + CloudFront(페이지) · Lambda Function URL(분석 서버)
#
# 처음 한 번:
#   aws ssm put-parameter --region ap-northeast-2 --name /story-bridge/openai-key --type SecureString --value 'sk-...'
#   DEMO_CODE='정한코드' aws/deploy.sh
# 그다음부터:
#   aws/deploy.sh            (입장 코드는 지난 값 유지. 바꾸려면 DEMO_CODE를 다시 준다)
set -euo pipefail

REGION="${AWS_REGION:-ap-northeast-2}"
STACK="${STACK:-story-bridge}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
out() { aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }

PARAMS=()
[ -n "${DEMO_CODE+x}" ] && PARAMS+=("DemoCode=$DEMO_CODE")
[ -n "${LLM_MODEL:-}" ] && PARAMS+=("LlmModel=$LLM_MODEL")
[ -n "${STT_MODEL:-}" ] && PARAMS+=("SttModel=$STT_MODEL")

echo "1/4 스택 만들기·고치기 ($STACK, $REGION) — 처음에는 CloudFront 때문에 5~10분 걸려요"
aws cloudformation deploy --region "$REGION" --stack-name "$STACK" \
  --template-file "$ROOT/aws/template.yaml" --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset \
  ${PARAMS[@]+--parameter-overrides "${PARAMS[@]}"}

echo "2/4 분석 서버 코드 올리기"
(cd "$ROOT/aws/lambda" && zip -q -j "$TMP/fn.zip" index.mjs)
FN="$(out FunctionName)"
aws lambda wait function-updated --region "$REGION" --function-name "$FN"
aws lambda update-function-code --region "$REGION" --function-name "$FN" --zip-file "fileb://$TMP/fn.zip" --query LastModified --output text
aws lambda wait function-updated --region "$REGION" --function-name "$FN"

echo "3/4 페이지 올리기"
API="$(out ApiBase)"; BUCKET="$(out BucketName)"
printf '{"api":"%s"}\n' "${API%/}" > "$TMP/config.json"
aws s3 cp --region "$REGION" "$ROOT/index.html" "s3://$BUCKET/index.html" --content-type "text/html; charset=utf-8" --cache-control "no-cache"
aws s3 cp --region "$REGION" "$TMP/config.json" "s3://$BUCKET/config.json" --content-type "application/json" --cache-control "no-cache"

[ -d "$ROOT/demo-audio" ] && aws s3 sync --region "$REGION" "$ROOT/demo-audio" "s3://$BUCKET/demo-audio" --content-type "audio/mpeg" --cache-control "public, max-age=86400" --only-show-errors
[ -d "$ROOT/i18n" ] && aws s3 sync --region "$REGION" "$ROOT/i18n" "s3://$BUCKET/i18n" --content-type "application/json; charset=utf-8" --cache-control "no-cache" --only-show-errors

echo "4/4 캐시 비우기"
aws cloudfront create-invalidation --distribution-id "$(out DistributionId)" --paths '/*' --query Invalidation.Status --output text

echo
echo "페이지:      $(out SiteUrl)"
echo "분석 서버:   ${API%/}/api/health"
curl -s -m 20 "${API%/}/api/health" || true
echo
