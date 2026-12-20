// Run the provider's CLI with a fresh installation token for just this invocation.
export const ghWrapper = `#!/bin/bash
# PATH can contain several names for this file, even with a different HOME.
self=$(readlink -f "$0" 2>/dev/null) || self=$0
# Older BSD readlink has no -f. Follow relative links from their own directory.
while [[ -L "$self" ]]; do
  link=$(readlink "$self") || break
  [[ "$link" = /* ]] || link="\${self%/*}/$link"
  self=$link
done
self_dir=\${self%/*}
real=
while IFS= read -r candidate; do
  [[ "$candidate" -ef "$self" ]] && continue
  real=$candidate
  break
done < <(type -ap gh)
if [[ -z "$real" ]]; then
  echo 'GitHub CLI is missing. Install gh in the sandbox image or setup script.' >&2
  exit 127
fi
if [[ -n "$GH_TOKEN$GITHUB_TOKEN" ]]; then exec "$real" "$@"; fi

# Parse a copy so the real CLI always receives the original argv. Consume
# option values before inspecting flags, including values starting with '-'.
parse_args() {
  while (( $# )); do
    case "$1" in
      --) shift; args+=("$@"); break ;;
      --help|--help=true|-h|--version|--version=true) return 1 ;;
      -R|--repo) shift; repo=$1; [[ -n "$repo" ]] || return 1 ;;
      --repo=*|-R=*) repo=\${1#*=}; [[ -n "$repo" ]] || return 1 ;;
      -R?*) repo=\${1#-R} ;;
      --hostname) shift; host=$1 ;;
      --hostname=*) host=\${1#*=} ;;
      --*=*) ;;
      --title|--body|--body-file|--template|--jq|--json|--attach|--recover|--subject|--author-email|\\
      --assignee|--label|--milestone|--project|--reviewer|--base|--head|--search|--state|--limit|\\
      --author|--mention|--app|--type|--reason|--duplicate-of|--parent|--blocked-by|--blocking|\\
      --match-head-commit|--color|--exclude|--interval|--method|--field|--raw-field|--header|--input|--preview|--cache) shift ;;
      -*)
        # Short options vary by command (e.g. -s is state on list, squash on merge).
        case "\${args[0]}:\${args[1]}:$1" in
          api:*:-[XfHp]|*:*:-[Fqt]) shift ;;
          *:create:-[abBlmHprT]|*:edit:-[bBm]|*:edit:--add-*|*:edit:--remove-*) shift ;;
          *:list:-[aABlLmHsS]|*:checks:-i|*:diff:-e) shift ;;
          *:comment:-b|*:review:-b|*:merge:-[Ab]|*:close:-[cr]|*:close:--comment) shift ;;
        esac ;;
      *) args+=("$1") ;;
    esac
    shift
  done
}

args=()
repo=
host=$GH_HOST
parse_args "$@" || exec "$real" "$@"
cmd=\${args[0]}
sub=\${args[1]}
target=\${args[2]}
case "$cmd" in
  ''|help|version|completion|config|alias|__complete|__completeNoDesc) exec "$real" "$@" ;;
  auth) case "$sub" in status|token) ;; *) exec "$real" "$@" ;; esac ;;
  issue|pr|repo|release|run|workflow) [[ -n "$sub" ]] || exec "$real" "$@" ;;
esac

# Match GitHub hosts case-insensitively without changing owner or repo case.
shopt -s nocasematch
if [[ -n "$host" && "$host" != github.com ]]; then exec "$real" "$@"; fi
if [[ -z "$repo" ]]; then
  case "$cmd" in
    issue|pr)
      if [[ "$target" = https://* ]]; then
        [[ "$target" =~ ^https://github[.]com/([^/]+/[^/]+)/(pull|issues)/ ]] || exec "$real" "$@"
        repo=\${BASH_REMATCH[1]}
      fi ;;
    api)
      if [[ "$sub" =~ ^/?repos/([^/]+)/([^/?]+) ]]; then
        # gh expands {owner} and {repo} from the current repository.
        if [[ "\${BASH_REMATCH[0]}" != *'{'* ]]; then repo=\${BASH_REMATCH[1]}/\${BASH_REMATCH[2]}; fi
      fi ;;
    repo) if [[ "$sub" = view ]]; then repo=$target; fi ;;
  esac
fi
repo=\${repo:-$GH_REPO}
remote='^((https|ssh)://([^/@]+@)?github[.]com/|git@github[.]com:)(.+)$'
if [[ -z "$repo" ]]; then
  repo=$(git remote get-url origin 2>/dev/null)
  [[ "$repo" =~ $remote ]] || exec "$real" "$@"
  repo=\${BASH_REMATCH[4]}
elif [[ "$repo" =~ $remote ]]; then
  repo=\${BASH_REMATCH[4]}
elif [[ "$repo" = github.com/*/* ]]; then
  repo=\${repo#*/}
fi
repo=\${repo%/}
repo=\${repo%.git}
if [[ ! "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then exec "$real" "$@"; fi
GH_TOKEN=$(printf 'host=github.com\\npath=%s\\n\\n' "$repo" | "$self_dir/git-credential-lunal" get gh | sed -n 's/^password=//p')
if [[ -z "$GH_TOKEN" ]]; then
  echo "Lunal could not authorize $repo. Check the environment and GitHub App permissions." >&2
  exit 1
fi
export GH_TOKEN
exec "$real" "$@"
`
