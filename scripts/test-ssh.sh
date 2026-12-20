#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Only the explicitly requested local fixture uses the installed sshd, never its host configuration.
if [[ $# == 1 && $1 == --local ]]; then
  export TMPDIR=/tmp ISSUE_PILOT_TEST_SSHD="$PWD/tests/fixtures/ssh/local-sshd.sh"
  exec node --test tests/integration/ssh-transport.acceptance.ts
fi
if (( $# )); then echo "usage: npm run test:ssh [-- --local]" >&2; exit 2; fi
fixture_root=$(mktemp -d "${TMPDIR:-/tmp}/issue-pilot-ssh-harness-XXXXXX")
fixture_image=localhost/issue-pilot-ssh-fixture:local
trap 'rm -rf "$fixture_root"' EXIT
podman build --build-arg "FIXTURE_USER=$(id -un)" --build-arg "FIXTURE_UID=$(id -u)" --build-arg "FIXTURE_GID=$(id -g)" -t "$fixture_image" -f tests/fixtures/ssh/Containerfile tests/fixtures/ssh
cat > "$fixture_root/sshd" <<'WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
config=
previous=
for argument in "$@"; do
  if [[ "$previous" == -f ]]; then config=$argument; fi
  previous=$argument
done
root=$(dirname "$config")
exec podman run --rm --network=host --userns=keep-id --user "$(id -u):$(id -g)" \
  -v "$root:$root:rw" localhost/issue-pilot-ssh-fixture:local /usr/sbin/sshd "$@"
WRAPPER
chmod 700 "$fixture_root/sshd"
ISSUE_PILOT_TEST_SSHD="$fixture_root/sshd" node --test tests/integration/ssh-transport.acceptance.ts
