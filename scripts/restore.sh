#!/usr/bin/env bash
# Lists or restores database backups. Restoring stops the server until the copy is done.
#
#   scripts/restore.sh                 list backups
#   scripts/restore.sh <backup-file>   restore one

set -euo pipefail

k() { kubectl -n "${NAMESPACE:-macrofactor}" "$@"; }
file="${1:-}"

if [[ -n $file && ! $file =~ ^macrofactor-[0-9]{8}T[0-9]{6}Z\.db$ ]]; then
  echo "not a backup file name: $file" >&2
  exit 1
fi

run_job() {
  k delete job macrofactor-restore --ignore-not-found >/dev/null
  local manifest
  manifest=$(k create job macrofactor-restore --from=cronjob/macrofactor-restore --dry-run=client -o yaml)

  # set env prints nothing when the value is unchanged, so listing skips it.
  if [[ -n $file ]]; then
    manifest=$(k set env --local -f - "BACKUP_FILE=$file" -o yaml <<<"$manifest")
  fi
  k apply -f - <<<"$manifest" >/dev/null
  if ! k wait job/macrofactor-restore --for=condition=complete --timeout=240s >/dev/null; then
    k logs job/macrofactor-restore >&2
    return 1
  fi
  k logs job/macrofactor-restore
  k delete job macrofactor-restore >/dev/null
}

if [[ -n $file ]]; then
  k scale deployment/macrofactor-mcp --replicas=0
  trap 'k scale deployment/macrofactor-mcp --replicas=1' EXIT
  k wait pod -l app=macrofactor-mcp --for=delete --timeout=120s
fi

run_job
