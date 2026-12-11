#!/usr/bin/env bash
# Holds the Pages deploy until the live API carries this commit's API code.
#
#   dev/deploy-order.sh        (a step in .github/workflows/deploy-pages.yml)
#
# One push can start both deploy workflows, and Pages usually finishes first.
# A new web build in front of the old API is the unsafe order
# (docs/DECISIONS.md, 2026-10-12).
#
# The live API is the head of the newest finished Deploy API run for this
# environment. deploy-api.yml's run-name resolves the environment the way the
# deploy does, so the title names it on every run, and this script keeps no
# branch mapping of its own. A push run counts whatever it concluded. A
# dispatch counts only when it succeeded: a refused one (prod from `main`)
# deployed nothing.
# The step waits while such a run is queued or running, fails when the newest
# one failed, and otherwise waits until no Deploy API path differs between the
# live API and this commit. Asking git rather than the push event covers a
# dispatch, a new branch and a push of any size the same way.
#
# When no finished run exists, or the live API predates this commit, and no
# run is queued or running, waiting cannot help. After a grace period for run
# creation, the step fails with the remedy.
#
# Reads GITHUB_REPOSITORY, GITHUB_SHA, ENVIRONMENT and GH_TOKEN, and needs the
# full history in the checkout. LF_DEPLOY_ORDER_POLL_S,
# LF_DEPLOY_ORDER_GRACE_S and LF_DEPLOY_ORDER_TIMEOUT_S set the poll interval,
# the grace period and the cap.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/workflow-paths.sh
. dev/lib/workflow-paths.sh

REPO="${LF_DEPLOY_ORDER_REPO:-.}"
API_WF=.github/workflows/deploy-api.yml
POLL_S="${LF_DEPLOY_ORDER_POLL_S:-30}"
GRACE_S="${LF_DEPLOY_ORDER_GRACE_S:-180}"
TIMEOUT_S="${LF_DEPLOY_ORDER_TIMEOUT_S:-2700}"
: "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${ENVIRONMENT:?}"
# The run-name in deploy-api.yml; dev/deploy-order-test.sh checks the two agree.
RUN_TITLE="Deploy API to $ENVIRONMENT"

PATTERNS="$(lf_workflow_push_paths "$REPO/$API_WF")"
if [ -z "$PATTERNS" ] || printf '%s\n' "$PATTERNS" | grep -q '^BAD-SHAPE '; then
  echo "::error::cannot read push.paths in $API_WF"
  exit 1
fi

# Exit 0 when this commit changed a Deploy API path since its merge base with
# <live>. A live commit git cannot find or diff counts as a difference.
# --no-renames lists a file moved out of apps/api under its old path too.
# A merge that lands after this run's checkout can deploy the API first. Its
# commit contains this commit but is not in the checkout, so fetch it by SHA.
api_code_differs() {
  local live="$1" changed f p
  git -C "$REPO" cat-file -e "$live^{commit}" 2>/dev/null ||
    git -C "$REPO" fetch -q --no-tags origin "$live" 2>/dev/null || true
  git -C "$REPO" cat-file -e "$live^{commit}" 2>/dev/null || return 0
  changed="$(git -C "$REPO" diff --no-renames --name-only "$live...$GITHUB_SHA")" ||
    return 0
  set -f
  while IFS= read -r f; do
    while IFS= read -r p; do
      if lf_path_matches "$f" "$p"; then
        set +f
        return 0
      fi
    done <<< "$PATTERNS"
  done <<< "$changed"
  set +f
  return 1
}

grace_end=$((SECONDS + GRACE_S))
deadline=$((SECONDS + TIMEOUT_S))
while :; do
  # A failed or unreadable answer from GitHub is a reason to look again, not
  # a verdict.
  # Every environment shares this window, and `main` deploys most often. 200
  # runs reached back about four months on 2026-10-12.
  runs="$(gh run list -R "$GITHUB_REPOSITORY" --workflow deploy-api.yml \
    --limit 200 \
    --json databaseId,status,conclusion,headSha,startedAt,event,headBranch,displayTitle)" ||
    runs=unavailable
  # A rerun keeps its createdAt but gets a new startedAt, and a rerun of an
  # older run puts older code live, so the newest start is the live API.
  state=unavailable
  [ "$runs" = unavailable ] || state="$(jq -r \
    --arg title "$RUN_TITLE" '
    def live: .status | IN("queued", "in_progress", "waiting", "pending", "requested");
    map(select(.displayTitle == $title
      and (.event == "push"
           or (.event == "workflow_dispatch"
               and ((.status != "completed") or .conclusion == "success")))))
    | (map(select(live)) | first) as $running
    | (map(select(.status == "completed"
                  and (.conclusion | IN("cancelled", "skipped") | not)))
        | sort_by(.startedAt) | last) as $last
    | if $running != null then "running \($running.databaseId) \($running.status)"
      elif $last == null then "none"
      else "\($last.conclusion) \($last.databaseId) \($last.headSha)"
      end' <<< "$runs" 2>/dev/null)" || state=unavailable
  [ -n "$state" ] || state=unavailable
  read -r kind id rest <<< "$state"

  case "$kind" in
    none)
      # Either the run for this push does not exist yet, or every recent run
      # was cancelled. Neither tells which API is live.
      why="no finished Deploy API run for $ENVIRONMENT"
      if [ "$SECONDS" -ge "$grace_end" ]; then
        echo "::error::deploy order: $why, and none is queued or running. Run Deploy API for $ENVIRONMENT on this commit (Actions, Deploy API, Run workflow), then rerun this workflow."
        exit 1
      fi
      ;;
    running)
      why="Deploy API run $id is $rest"
      ;;
    unavailable)
      why="GitHub did not return a readable list of Deploy API runs"
      ;;
    success)
      if ! api_code_differs "$rest"; then
        echo "deploy order: the live API ($rest, run $id) carries this commit's API code"
        exit 0
      fi
      why="the live API ($rest) predates this commit's API code"
      if [ "$SECONDS" -ge "$grace_end" ]; then
        echo "::error::deploy order: $why, and no Deploy API run is queued or running. Run Deploy API for $ENVIRONMENT on this commit (Actions, Deploy API, Run workflow), then rerun this workflow."
        exit 1
      fi
      ;;
    *)
      echo "::error::deploy order: Deploy API run $id for $rest ended $kind. Rerun Deploy API, then rerun this workflow."
      exit 1
      ;;
  esac

  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error::deploy order: still waiting after ${TIMEOUT_S}s: $why"
    exit 1
  fi
  echo "deploy order: $why; next check in ${POLL_S}s"
  sleep "$POLL_S"
done
