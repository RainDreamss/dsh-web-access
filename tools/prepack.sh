#!/bin/sh
# Prepack guard: the launcher binaries are git-ignored, so a tarball built from a
# clean checkout would silently ship without them. Fail with instructions instead.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
bin="$here/bin"
missing=

for name in dsh-web-url-linux-amd64 dsh-web-url-windows-amd64.exe; do
  [ -f "$bin/$name" ] || missing="$missing $name"
done

if [ -n "$missing" ]; then
  cat >&2 <<EOF
prepack: missing launcher binaries under tools/bin:$missing

The binaries are git-ignored on purpose. Build them first on a host with Go:

  sh tools/build.sh

(or copy a previously built tools/bin/ from the build machine), then pack again.
EOF
  exit 1
fi

echo "prepack: launcher binaries present:"
ls -1 "$bin"
