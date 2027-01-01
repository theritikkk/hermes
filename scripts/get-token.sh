#!/usr/bin/env bash
# Signs in and prints an ID token, valid for one hour, for the smoke and load tests.
#
#   export AUTH_TOKEN=$(./scripts/get-token.sh)
#
# With the temporary password from the invitation mail, it asks for a new password
# first, as the web page does.
set -euo pipefail

AWS_REGION="${AWS_REGION:-ap-south-1}"
INFRA_DIR="$(cd "$(dirname "$0")/.." && pwd)/infra/environments/dev"
CLIENT_ID="${COGNITO_CLIENT_ID:-$(cd "$INFRA_DIR" && terraform output -raw cognito_client_id)}"
COGNITO_URL="${COGNITO_URL:-https://cognito-idp.${AWS_REGION}.amazonaws.com/}"

# Reads the request from stdin, so a password never shows up in the list of processes.
cognito() {
  curl -sS "$COGNITO_URL" \
    -H "Content-Type: application/x-amz-json-1.1" \
    -H "X-Amz-Target: AWSCognitoIdentityProviderService.$1" \
    --data-binary @-
}

read -rp "Email: " EMAIL
read -rsp "Password: " PASSWORD
echo >&2

ANSWER=$(jq -n --arg id "$CLIENT_ID" --arg email "$EMAIL" --rawfile password <(printf %s "$PASSWORD") \
  '{AuthFlow: "USER_PASSWORD_AUTH", ClientId: $id, AuthParameters: {USERNAME: $email, PASSWORD: $password}}' |
  cognito InitiateAuth)

if [ "$(jq -r '.ChallengeName // empty' <<<"$ANSWER")" = NEW_PASSWORD_REQUIRED ]; then
  echo "This is a temporary password. Choose a new one: at least 12 characters, with" >&2
  echo "upper case, lower case, a number and a symbol." >&2
  read -rsp "New password: " PASSWORD
  echo >&2
  read -rsp "New password again: " REPEAT
  echo >&2
  [ "$PASSWORD" = "$REPEAT" ] || { echo "Error: the two passwords are different." >&2; exit 1; }

  ANSWER=$(jq --arg id "$CLIENT_ID" --arg email "$EMAIL" --rawfile password <(printf %s "$PASSWORD") \
    '{ChallengeName, Session, ClientId: $id, ChallengeResponses: {USERNAME: $email, NEW_PASSWORD: $password}}' \
    <<<"$ANSWER" | cognito RespondToAuthChallenge)
fi

TOKEN=$(jq -r '.AuthenticationResult.IdToken // empty' <<<"$ANSWER")
[ -n "$TOKEN" ] || {
  echo "Error: sign-in failed. $(jq -r '.message // .ChallengeName // empty' <<<"$ANSWER")" >&2; exit 1; }
echo "$TOKEN"
