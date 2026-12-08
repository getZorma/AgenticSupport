#!/usr/bin/env bash
# Erzeugt den Kunden-Installer: eine einzelne setup.sh mit eingebetteter docker-compose.yml,
# fest eingetragenem Image und Update-Adresse. Wird von der Release-Pipeline aufgerufen.
#
#   scripts/build-installer.sh --image ghcr.io/firma/zorma --version 1.2.0 \
#     [--release-url https://github.com/firma/zorma/releases/latest/download] [--out dist/setup.sh]
set -euo pipefail
cd "$(dirname "$0")/.."

image="" version="" release_url="" out="dist/setup.sh"
while [[ $# -gt 0 ]]; do
  case $1 in
    --image) image=$2; shift ;;
    --version) version=$2; shift ;;
    --release-url) release_url=$2; shift ;;
    --out) out=$2; shift ;;
    *) echo "Unbekannte Option: $1" >&2; exit 1 ;;
  esac
  shift
done
[[ -n $image && -n $version ]] || { echo "--image und --version sind Pflicht" >&2; exit 1; }
grep -q '^ZORMA_COMPOSE_EOF$' docker-compose.yml && { echo "docker-compose.yml enthält die Heredoc-Endmarke" >&2; exit 1; }

mkdir -p "$(dirname "$out")"
awk '/^#@@COMPOSE@@$/ { while ((getline line < "docker-compose.yml") > 0) print line; next } { print }' scripts/setup.sh |
  sed -e "s|^ZORMA_VERSION=\"@@VERSION@@\"|ZORMA_VERSION=\"${version}\"|" \
    -e "s|^ZORMA_IMAGE_DEFAULT=\"@@IMAGE@@\"|ZORMA_IMAGE_DEFAULT=\"${image}:${version}\"|" \
    -e "s|^ZORMA_RELEASE_URL=\"@@RELEASE_URL@@\"|ZORMA_RELEASE_URL=\"${release_url:-@@RELEASE_URL@@}\"|" \
    -e "s|^EMBEDDED=0|EMBEDDED=1|" > "$out"
chmod +x "$out"
bash -n "$out"
grep -q '^EMBEDDED=1$' "$out" && ! grep -q '^#@@COMPOSE@@$' "$out" || { echo "Installer unvollständig" >&2; exit 1; }
echo "Installer: $out (Image ${image}:${version})"
