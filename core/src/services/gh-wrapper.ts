// Run the provider's CLI with a fresh installation token for just this invocation.
// Keep the wrapper out of PATH while locating gh, including after nested shells.
export const ghWrapper = `#!/bin/bash
bin="$HOME/.lunal/bin"
real=$(type -ap gh | grep -Fxv "$bin/gh" | head -n 1)
if [[ -z "$real" ]]; then
  echo 'GitHub CLI is missing. Install gh in the sandbox image or setup script.' >&2
  exit 127
fi
if [[ -n "$GH_TOKEN$GITHUB_TOKEN" || -n "$GH_HOST" && "$GH_HOST" != github.com ]]; then
  exec "$real" "$@"
fi
repo=$GH_REPO
next=
for arg in "$@"; do
  if [[ -n "$next" ]]; then repo=$arg; break; fi
  case "$arg" in
    --) break ;;
    -R|--repo) next=yes ;;
    --repo=*) repo=\${arg#--repo=} ; break ;;
    -R?*) repo=\${arg#-R} ; break ;;
  esac
done
if [[ -z "$repo" ]]; then
  repo=$(git remote get-url origin 2>/dev/null)
  case "$repo" in
    https://github.com/*|git@github.com:*) ;;
    *) exec "$real" "$@" ;;
  esac
fi
repo=\${repo#https://github.com/}
repo=\${repo#git@github.com:}
repo=\${repo#github.com/}
repo=\${repo%/}
repo=\${repo%.git}
if [[ ! "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then exec "$real" "$@"; fi
GH_TOKEN=$(printf 'host=github.com\\npath=%s\\n\\n' "$repo" | "$bin/git-credential-lunal" get gh | sed -n 's/^password=//p')
if [[ -z "$GH_TOKEN" ]]; then
  echo "Lunal could not authorize $repo. Check the environment and GitHub App permissions." >&2
  exit 1
fi
export GH_TOKEN
exec "$real" "$@"
`
