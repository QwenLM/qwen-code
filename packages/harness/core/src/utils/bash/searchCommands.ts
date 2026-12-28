/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SEARCH_SHELL_FUNCTIONS = `
# Keep the shell's find semantics for directory queries, other predicates, and actions.
if ! alias find >/dev/null 2>&1 && ! typeset -f find >/dev/null 2>&1; then
  function find {
    local -a original=("$@") searchArgs=(--no-config --files --hidden --no-ignore)
    local root="\${1:-}" filesOnly= depth= name= printAction= rc=0
    if [[ "$root" == -* || "$root" == '!' || "$root" == '(' ||
      "$root" == ')' || ! -d "$root" || -L "$root" ]]; then
      command find "$@"
      return $?
    fi
    shift
    while (( $# )); do
      case "$1" in
        -type)
          [[ "\${2:-}" == f ]] || break
          filesOnly=1
          shift ;;
        -maxdepth)
          [[ -n "\${2:-}" && "$2" != *[!0-9]* && -z "$depth" ]] || break
          depth="$2"
          searchArgs+=(--max-depth "$depth")
          shift ;;
        -name|-iname)
          # Limit this to basename patterns with the same glob semantics.
          case "\${2:-}" in
            ''|!*|*/*|*'['*|*']'*|*'{'*|*'}'*|*\\\\*) break ;;
          esac
          [[ -z "$name" ]] || break
          name="$2"
          if [[ "$1" == -name ]]; then
            searchArgs+=(--glob "$name")
          else
            searchArgs+=(--iglob "$name")
          fi
          shift ;;
        -print|-print0)
          [[ $# == 1 ]] || break
          printAction="$1" ;;
        *) break ;;
      esac
      shift
    done
    if (( $# != 0 )) || [[ -z "$filesOnly" ]]; then
      command find "\${original[@]}"
      return $?
    fi
    [[ "$printAction" == -print0 ]] && searchArgs+=(--null)
    __qoder_search_rg "\${searchArgs[@]}" -- "$root" || rc=$?
    # Unlike rg --files, find succeeds when its predicates match no files.
    if (( rc == 1 )); then return 0; fi
    return "$rc"
  }
fi

if ! alias grep >/dev/null 2>&1 && ! typeset -f grep >/dev/null 2>&1; then
  function grep {
    local -a original=("$@") grepArgs=() matchArgs=(--with-filename --no-heading --color=never)
    local -a walkArgs=(--no-config --hidden --no-require-git
      --no-ignore-dot --no-ignore-global --no-ignore-exclude
      --glob '!.git' --glob '!.svn' --glob '!.hg' --glob '!.bzr' --glob '!.jj' --glob '!.sl')
    local recursive= directory= quiet= mode= flags= flag= kind= glob= pattern= root=
    local nativeMatch= onlyMatching=
    while (( $# )); do
      case "$1" in
        --) shift; break ;;
        --recursive) recursive=1 ;;
        --dereference-recursive) recursive=1; walkArgs+=(--follow) ;;
        --include|--include=*|--exclude|--exclude=*|--exclude-dir|--exclude-dir=*)
          kind="\${1%%=*}"
          if [[ "$kind" == "$1" ]]; then
            [[ $# -ge 2 ]] || break
            glob="$2"
            shift
          else
            glob="\${1#*=}"
          fi
          case "$glob" in
            ''|*[/{}:,]*) command grep "\${original[@]}"; return $? ;;
          esac
          # A positive --glob overrides gitignore. Type filters run after ignores.
          case "$kind" in
            --include) walkArgs+=(--type-add "qodershellinclude:$glob" --type qodershellinclude) ;;
            --exclude) walkArgs+=(--type-add "qodershellexclude:$glob" --type-not qodershellexclude) ;;
            --exclude-dir) walkArgs+=(--glob "!$glob/") ;;
          esac ;;
        --extended-regexp|--basic-regexp|--fixed-strings) mode="$1"; grepArgs+=("$1") ;;
        --quiet|--silent) quiet=1; grepArgs+=("$1"); matchArgs+=(--quiet) ;;
        --ignore-case|--invert-match|--word-regexp|--line-regexp|--line-number|--files-with-matches|--count|--with-filename|--no-filename|--only-matching|--no-messages|--text)
          grepArgs+=("$1")
          matchArgs+=("$1")
          case "$1" in
            --count) nativeMatch=1 ;;
            --only-matching) onlyMatching=1 ;;
          esac ;;
        -?*)
          flags="\${1#-}"
          if [[ "$flags" == *[!aEFGHIbchilnoqrsvwxR]* ]]; then
            command grep "\${original[@]}"
            return $?
          fi
          flag="\${flags//[rR]/}"
          [[ -z "$flag" ]] || grepArgs+=("-$flag")
          while [[ -n "$flags" ]]; do
            flag="\${flags:0:1}"
            case "$flag" in
              r) recursive=1 ;;
              R) recursive=1; walkArgs+=(--follow) ;;
              E) mode=--extended-regexp ;;
              G) mode=--basic-regexp ;;
              F) mode=--fixed-strings ;;
              I) matchArgs+=(--no-text) ;;
              s) matchArgs+=(--no-messages) ;;
              h) matchArgs+=(--no-filename) ;;
              q) quiet=1; matchArgs+=(-q) ;;
              c) nativeMatch=1; matchArgs+=(-c) ;;
              o) onlyMatching=1; matchArgs+=(-o) ;;
              *) matchArgs+=("-$flag") ;;
            esac
            flags="\${flags:1}"
          done ;;
        *) break ;;
      esac
      shift
    done
    if [[ -z "$recursive" || $# -lt 2 ]]; then
      command grep "\${original[@]}"
      return $?
    fi
    pattern="$1"
    shift
    for root in "$@"; do
      if [[ -L "$root" || "$root" == - || ! -e "$root" ]]; then
        command grep "\${original[@]}"
        return $?
      elif [[ -d "$root" ]]; then
        directory=1
      elif [[ ! -f "$root" ]]; then
        command grep "\${original[@]}"
        return $?
      fi
    done
    if [[ -z "$directory" ]]; then
      command grep "\${original[@]}"
      return $?
    fi

    if [[ "$mode" == --fixed-strings ]]; then
      matchArgs+=(--fixed-strings)
    elif [[ "$pattern" == *\\\\* || "$pattern" == *'[[:<'* || "$pattern" == *'[[:>'* ||
      ( "$mode" != --extended-regexp && "$pattern" == *[\\(\\)\\{\\}\\|\\?\\+]* ) ]]; then
      nativeMatch=1
    fi
    # Native grep preserves zero counts and POSIX longest-match ERE extraction,
    # as well as BRE operators, escaped constructs, and backreferences.
    if [[ -n "$nativeMatch" || ( "$mode" == --extended-regexp && -n "$onlyMatching" ) ]]; then
      local file= result=1 batchResult= walkResult= pending=0
      local -a files=()
      while IFS= read -r -d '' file; do
        if [[ -n "$file" ]]; then
          files+=("$file")
          pending=$((pending + 4 * \${#file} + 8))
        fi
        if (( pending >= 40000 )) || [[ -z "$file" ]]; then
          if (( pending > 0 )); then
            if command grep -H \${grepArgs[@]+"\${grepArgs[@]}"} -- "$pattern" "\${files[@]}"; then
              if [[ -n "$quiet" ]]; then return 0; fi
              if (( result == 1 )); then result=0; fi
            else
              batchResult=$?
              if (( batchResult > 1 )); then result="$batchResult"; fi
            fi
            pending=0
            files=()
          fi
        fi
        if [[ -z "$file" ]]; then
          IFS= read -r -d '' walkResult || return 2
          if (( walkResult > 1 )); then return "$walkResult"; fi
          return "$result"
        fi
      done < <(
        walkResult=0
        __qoder_search_rg "\${walkArgs[@]}" --files --null -- "$@" || walkResult=$?
        # Paths are NUL-delimited. An empty record introduces the walker status.
        printf '\\0%s\\0' "$walkResult"
      )
      return 2
    fi
    __qoder_search_rg "\${walkArgs[@]}" "\${matchArgs[@]}" -- "$pattern" "$@"
  }
fi
`;
