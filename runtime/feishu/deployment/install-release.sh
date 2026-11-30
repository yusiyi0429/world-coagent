#!/bin/sh
set -eu

: "${NEXUS_RELEASE_ROOT:?Set release root}"
: "${NEXUS_RELEASE_ID:?Set immutable release id}"
: "${NEXUS_RELEASE_SOURCE:?Set staged release directory}"

case "$NEXUS_RELEASE_ID" in *[!A-Za-z0-9._-]*|'') echo 'invalid release id' >&2; exit 2;; esac
root=$(realpath "$NEXUS_RELEASE_ROOT")
source_dir=$(realpath "$NEXUS_RELEASE_SOURCE")
case "$source_dir/" in "$root/"*) echo 'source must be outside release root' >&2; exit 2;; esac
[ -f "$source_dir/deployment/compose.yaml" ] || { echo 'release compose missing' >&2; exit 4; }
[ -f "$source_dir/package-lock.json" ] || { echo 'release lockfile missing' >&2; exit 4; }
[ -f "$source_dir/REVISION" ] || { echo 'release revision missing' >&2; exit 4; }
revision=$(tr -d '\r\n' < "$source_dir/REVISION")
case "$revision" in *[!0-9a-f]*|'') echo 'invalid release revision' >&2; exit 4;; esac
[ "${#revision}" -eq 40 ] || { echo 'invalid release revision' >&2; exit 4; }
[ -f "$source_dir/IMAGE" ] || { echo 'release image missing' >&2; exit 4; }
image=$(tr -d '\r\n' < "$source_dir/IMAGE")
case "$image" in *@sha256:????????????????????????????????????????????????????????????????) :;; *) echo 'invalid release image' >&2; exit 4;; esac
digest=${image##*@sha256:}
case "$digest" in *[!0-9a-f]*) echo 'invalid release image' >&2; exit 4;; esac
: "${NEXUS_DEMO_IMAGE:?Set selected immutable image digest}"
[ "$NEXUS_DEMO_IMAGE" = "$image" ] || { echo 'release image mismatch' >&2; exit 4; }
target="$root/releases/$NEXUS_RELEASE_ID"
if [ -e "$root/current" ] || [ -L "$root/current" ]; then
  [ -L "$root/current" ] || { echo 'current release pointer unsafe' >&2; exit 3; }
  current=$(readlink "$root/current")
  case "$current" in "$root/releases/"*) :;; *) echo 'current release pointer unsafe' >&2; exit 3;; esac
fi
# 只允许安装全新 release，旧制品和 current 指针都不覆盖。
[ ! -e "$target" ] || { echo 'release already exists' >&2; exit 3; }
mkdir -p "$root/releases"
trap 'rm -rf "$target" "$root/.current.$NEXUS_RELEASE_ID"' HUP INT TERM
cp -a "$source_dir" "$target"
ln -s "$target" "$root/.current.$NEXUS_RELEASE_ID"
rm -f "$root/current.next"
mv "$root/.current.$NEXUS_RELEASE_ID" "$root/current.next"
rm -f "$root/current"
mv "$root/current.next" "$root/current"
trap - HUP INT TERM
printf '%s\n' "$target"
