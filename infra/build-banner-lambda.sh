#!/usr/bin/env bash
set -euo pipefail

infra_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
backend_dir="$infra_dir/../backend"
build_dir="$(mktemp -d)"
trap 'rm -rf -- "$build_dir"' EXIT

cp "$backend_dir"/{package.json,package-lock.json,banner-lambda.js} "$build_dir/"
cp -R "$backend_dir/src" "$build_dir/src"
(
  cd "$build_dir"
  npm ci --omit=dev --include=optional --no-bin-links --os=linux --cpu=x64 --libc=glibc --no-audit --no-fund
  compgen -G 'node_modules/@img/sharp-linux-x64/lib/*.node' >/dev/null
  compgen -G 'node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so*' >/dev/null
  zip -qr banner-lambda.zip banner-lambda.js src node_modules
)

mkdir -p "$infra_dir/build"
mv "$build_dir/banner-lambda.zip" "$infra_dir/build/banner-lambda.zip"
printf 'Pacote Lambda: %s\n' "$infra_dir/build/banner-lambda.zip"
