#!/bin/sh
set -eu
: "${NEXUS_RELEASE_ROOT:?Set release root}"
: "${NEXUS_ROLLBACK_RELEASE_ID:?Set rollback release id}"
: "${NEXUS_ROLLBACK_APPROVAL:?Set explicit approval}"
[ "$NEXUS_ROLLBACK_APPROVAL" = APPROVE_APPLICATION_ROLLBACK ] || { echo 'rollback approval required' >&2; exit 2; }
case "$NEXUS_ROLLBACK_RELEASE_ID" in *[!A-Za-z0-9._-]*|'') echo 'invalid release id' >&2; exit 2;; esac
root=$(realpath "$NEXUS_RELEASE_ROOT")
[ -L "$root/current" ] || { echo 'current release pointer missing' >&2; exit 3; }
current=$(readlink "$root/current")
case "$current" in "$root/releases/"*) :;; *) echo 'current release pointer unsafe' >&2; exit 3;; esac
target="$root/releases/$NEXUS_ROLLBACK_RELEASE_ID"
[ -d "$target" ] && [ -f "$target/REVISION" ] && [ -f "$target/IMAGE" ] || { echo 'rollback release incomplete' >&2; exit 3; }
[ -f "$target/deployment/compose.yaml" ] && [ -f "$target/package-lock.json" ] || { echo 'rollback release incomplete' >&2; exit 3; }
revision=$(tr -d '\r\n' < "$target/REVISION")
image=$(tr -d '\r\n' < "$target/IMAGE")
case "$revision" in *[!0-9a-f]*|'') echo 'rollback release invalid' >&2; exit 3;; esac
[ "${#revision}" -eq 40 ] || { echo 'rollback release invalid' >&2; exit 3; }
case "$image" in *@sha256:????????????????????????????????????????????????????????????????) :;; *) echo 'rollback release invalid' >&2; exit 3;; esac
digest=${image##*@sha256:}
case "$digest" in *[!0-9a-f]*) echo 'rollback release invalid' >&2; exit 3;; esac
: "${NEXUS_ROLLBACK_IMAGE:?Set rollback immutable image digest}"
[ "$NEXUS_ROLLBACK_IMAGE" = "$image" ] || { echo 'rollback image mismatch' >&2; exit 3; }
ln -s "$target" "$root/.rollback.$NEXUS_ROLLBACK_RELEASE_ID"
rm -f "$root/current.next"
mv "$root/.rollback.$NEXUS_ROLLBACK_RELEASE_ID" "$root/current.next"
rm -f "$root/current"
mv "$root/current.next" "$root/current"
printf '%s\n' "$target"
