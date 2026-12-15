#!/usr/bin/env bash
# tmr-nvim's file system helper on macOS and Linux, run by host.js:
#   bash fs.sh <op> [args...]
# Every op prints one line of JSON on stdout.
#
#   list <dir>              {"entries":[{name, dir, hidden}]} (unsorted; .git left out)
#   files <dir> [limit]     {"files":["a/b.txt", ...]} (relative, .git left out)
#   exists <path>...        {"paths":["<the ones that exist>"]}
#   stage <src> <dest>      copies a file the mod may not read where it may
#   mkdir <dir>             creates a folder (and its parents)
set -u
op="${1:-}"
shift || true

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

case "$op" in
  list)
    dir="${1:-}"
    [ -d "$dir" ] || { echo "not a folder: $dir" >&2; exit 1; }
    printf '{"entries":['
    first=1
    while IFS= read -r -d '' path; do
      name="${path##*/}"
      [ "$name" = ".git" ] && continue
      # Follows a link: a link to a folder is a folder, a broken one a file.
      if [ -d "$path" ]; then is_dir=true; else is_dir=false; fi
      case "$name" in .*) hidden=true ;; *) hidden=false ;; esac
      [ "$first" -eq 1 ] || printf ','
      first=0
      printf '{"name":"%s","dir":%s,"hidden":%s}' "$(json_escape "$name")" "$is_dir" "$hidden"
    done < <(find "$dir" -mindepth 1 -maxdepth 1 -print0 2>/dev/null)
    printf ']}'
    ;;
  files)
    dir="${1:-}"
    limit="${2:-20000}"
    [ -d "$dir" ] || { echo "not a folder: $dir" >&2; exit 1; }
    printf '{"files":['
    first=1
    cd "$dir" || exit 1
    while IFS= read -r path; do
      [ "$first" -eq 1 ] || printf ','
      first=0
      printf '"%s"' "$(json_escape "${path#./}")"
    done < <(find . -type f -not -path './.git/*' 2>/dev/null | head -n "$limit")
    printf ']}'
    ;;
  exists)
    printf '{"paths":['
    first=1
    for path in "$@"; do
      if [ -e "$path" ] || [ -L "$path" ]; then
        [ "$first" -eq 1 ] || printf ','
        first=0
        printf '"%s"' "$(json_escape "$path")"
      fi
    done
    printf ']}'
    ;;
  stage)
    source="${1:-}"
    dest="${2:-}"
    [ -f "$source" ] || { echo "no such file: $source" >&2; exit 1; }
    mkdir -p "$(dirname "$dest")" || exit 1
    cp -f "$source" "$dest" || exit 1
    printf '{"path":"%s"}' "$(json_escape "$dest")"
    ;;
  mkdir)
    mkdir -p "${1:-}" || exit 1
    printf '{"path":"%s"}' "$(json_escape "${1:-}")"
    ;;
  *)
    echo "unknown op: $op" >&2
    exit 1
    ;;
esac
