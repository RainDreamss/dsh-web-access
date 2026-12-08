#!/bin/sh
# Cross-compile the launcher. CGO is off, so the binaries are fully static and
# carry no runtime dependency.
#
#   tools/build.sh                       # default targets, output to dist/
#   GO=/home/crazy/.local/go/bin/go tools/build.sh
#   TARGETS="linux/amd64" tools/build.sh # subset
#
# Output: dist/dsh-web-url-<os>-<arch>[.exe]  (git-ignored)
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(dirname -- "$here")
GO=${GO:-go}
TARGETS=${TARGETS:-"linux/amd64 linux/arm64 windows/amd64 darwin/arm64"}

ver=${VERSION:-$(git -C "$repo" describe --tags --always 2>/dev/null || echo dev)}
commit=${COMMIT:-$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo unknown)}
out=${OUT:-$repo/dist}

mkdir -p "$out"
cd "$here/dsh-web-url"

for target in $TARGETS; do
  os=${target%/*}
  arch=${target#*/}
  ext=
  [ "$os" = "windows" ] && ext=.exe
  name="dsh-web-url-$os-$arch$ext"
  GOOS=$os GOARCH=$arch CGO_ENABLED=0 "$GO" build -trimpath \
    -ldflags "-s -w -X main.version=$ver -X main.commit=$commit" \
    -o "$out/$name" .
  printf '%-32s %s\n' "$name" "$(du -h "$out/$name" | cut -f1)"
done

echo "output: $out"
