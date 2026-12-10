#!/usr/bin/env bash
# Rebuild the site's team portraits: team-images/<id>.png (1024px masters) to
# team-images/web/<id>.webp (256px). index.html loads the WebP copies; the largest
# place it shows one is about 90px wide, so 256px covers 2x and 3x screens.
# Needs cwebp (brew install webp).
set -euo pipefail
cd "$(dirname "$0")/.."
command -v cwebp >/dev/null || { echo "team-thumbs: cwebp not found (brew install webp)" >&2; exit 1; }
mkdir -p team-images/web
n=0
for png in team-images/*.png; do
  id="$(basename "$png" .png)"
  cwebp -quiet -resize 256 256 -q 82 -m 6 "$png" -o "team-images/web/$id.webp"
  n=$((n + 1))
done
echo "team-thumbs: wrote $n portraits to team-images/web/"
