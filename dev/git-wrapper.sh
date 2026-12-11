#!/bin/sh
# /usr/local/bin/git inside the dev image. Shadows git for every process in the
# container — gh, pnpm, gitleaks, go, and anything added later — so the rules
# below are the whole contract.
#
# A WORKTREE'S /workspace/.git IS A FILE naming a host path no container can
# resolve. dev/compose.yaml mounts the worktree's real git directory at
# /gitcommon and dev/lib/container.sh exports LF_CONTAINER_GIT_DIR; this points
# git there — but PER INVOCATION, not through the environment.
#
# GIT_DIR as an env var is process-wide, and that is wrong here. Measured: gh
# runs `git -C /root/.local/share/gh/extensions/gh-signoff config
# remote.origin.url` with pwd=/workspace, so a global GIT_DIR made gh read THIS
# repo when resolving its own extensions — `gh extension list` reported
# basecamp/gh-signoff as this repository at this branch's HEAD, and
# dev/signoff.sh then could not find the extension at all.
#
# So: inject --git-dir only when the call is about THIS repository and the
# caller has not fully specified one itself.
#
# `-C <dir>` is not by itself a reason to stand aside — it names a repository,
# and that repository may well be /workspace. gitleaks runs `git -C . log -p -U0`
# from /workspace, so treating any -C as "the caller means somewhere else" made
# the gate's secret scan fail with `fatal: not a git repository` on a worktree.
# The -C value is resolved and compared instead. Two things the scan has to get
# right:
#
#   - It stops at the first non-flag token, which is the subcommand, so
#     `git commit -C <commit>` (reuse a message) is not read as `git -C <dir>`.
#   - Git's value-taking GLOBAL options pass their value as a separate token,
#     so the value must be skipped or it terminates the scan early. Without
#     that, `git -c core.pager=cat -C /some/repo status` stops on
#     `core.pager=cat`, never reaches the -C, and the injection overrides the
#     caller's repository — the exact failure this wrapper exists to prevent.
#
# `clone` and `init` are excluded outright: they CREATE a repository rather than
# act on the current one, so redirecting them is never right. Measured before
# excluding them — `git clone` died with `working tree '/workspace' already
# exists`, which broke `gh extension install`, and `git init /tmp/x`
# reinitialized the REAL gitdir instead of creating /tmp/x.
#
# `--exec-path` is also valid with no value (it prints the path and exits); as a
# bare query it would eat the next token, which is a limitation, not a bug we
# hit — nothing in this image invokes it that way.
#
# THE ESCAPE HATCH: `unset LF_CONTAINER_GIT_DIR` and this file is inert — every
# call goes to stock git. That is also the plain-clone path, so it is a
# well-travelled configuration rather than an untested one. LOCAL.md says so too.
#
# THIS FILE IS TESTED. dev/git-wrapper-test.sh drives the table of invocations
# below through a stub git and asserts the argv each one produces; ci-local.sh
# runs it on every signoff. It parses git's global option grammar, that grammar
# is not frozen, and two bugs in it were found by running the stack rather than
# by reading the code — so the table is what keeps it honest as git moves.

# LF_REAL_GIT IS A TEST SEAM, AND IT SHIPS. Deliberate: the test points it at a
# stub that echoes its argv, which is what lets a row assert the exact command
# this file would have exec'd rather than merely "it did not crash". Nothing
# else in the image sets it, and unset it is inert — but it does mean a process
# that exports LF_REAL_GIT redirects its own git, so this is the line that says
# so out loud rather than leaving it obvious now and mysterious in six months.
REAL_GIT="${LF_REAL_GIT:-/usr/bin/git}"

if [ -n "${LF_CONTAINER_GIT_DIR:-}" ]; then
  target=""; explicit=0; want=0; skip=0
  for a in "$@"; do
    if [ "$want" = 1 ]; then
      target="$(cd "$a" 2>/dev/null && pwd)" || target="$a"
      want=0; continue
    fi
    if [ "$skip" = 1 ]; then skip=0; continue; fi
    case "$a" in
      --git-dir|--git-dir=*|--work-tree|--work-tree=*) explicit=1; break ;;
      -C) want=1 ;;
      -c|--namespace|--exec-path|--super-prefix|--config-env) skip=1 ;;
      -*) continue ;;
      clone|init) explicit=1; break ;;
      *) break ;;
    esac
  done
  if [ "$explicit" = 0 ]; then
    case "${target:-$PWD}" in
      /workspace|/workspace/*)
        exec "$REAL_GIT" --git-dir="$LF_CONTAINER_GIT_DIR" --work-tree=/workspace "$@" ;;
    esac
  fi
fi
exec "$REAL_GIT" "$@"
