#!/bin/sh
# Optional desktop helper. For other platforms, install rbx-cli on PATH.
set -eu
test "$(uname -sm)" = "Linux x86_64" || { echo "This helper installer supports Linux x86_64 only"; exit 1; }
cd "$(dirname "$0")/.."
name=rbx-cli-1.13.0-x86_64-unknown-linux-gnu
work=$(mktemp -d)
trap 'unlink "$work/package.tgz" 2>/dev/null || true; unlink "$work/rbx-cli" 2>/dev/null || true; rmdir "$work"' EXIT
curl -fLsS "https://github.com/tainakanchu/rbx-cli/releases/download/v1.13.0/$name.tar.gz" -o "$work/package.tgz"
echo "b6493867c7abe9d1fd009b9caa4a00d3d47e4730d8c556436c87ec9e01c05455  $work/package.tgz" | sha256sum -c -
tar -xOzf "$work/package.tgz" "$name/rbx-cli" > "$work/rbx-cli"
install -Dm755 "$work/rbx-cli" node_modules/.bin/rbx-cli
node_modules/.bin/rbx-cli --version
