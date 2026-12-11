#!/usr/bin/env bash
# Render a local fixture in a final Teammate image on a native host. The host needs Docker and
# /usr/bin/python3 with Pillow. Usage: check-image.sh <local image> <amd64|arm64>
set -euo pipefail
image=${1:?supply the local Teammate image}
arch=${2:?supply the expected Debian architecture}
case $arch in
  amd64) cpu=x86_64 ;;
  arm64) cpu=aarch64 ;;
  *) echo "Unknown architecture $arch" >&2; exit 1 ;;
esac

host_cpu=$(uname -m)
metadata=$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{.Config.User}}' "$image")
read -r image_id platform image_user <<< "$metadata"
echo "Host CPU=$host_cpu image=$image_id platform=$platform configured user=$image_user"
[[ $host_cpu == "$cpu" && $platform == "linux/$arch" && $image_user == 1000:1000 ]]

# Use the install layer's minimum when checking the final image before launching the browser.
minimum=$(awk -F"'" '/dpkg --compare-versions "\$version" ge / { print $2 }' services/teammate/container/Dockerfile)
dpkg --validate-version "$minimum"

# Keep the fixture and profile inside the container. Only the PNG crosses stdout.
screenshot=$(mktemp)
trap 'rm -f "$screenshot"' EXIT
docker run --rm -i --pull=never --network none "$image_id" sh -eu -s -- "$cpu" "$arch" "$minimum" > "$screenshot" <<'SHELL'
exec 3>&1 1>&2
runtime_cpu=$(uname -m)
runtime_arch=$(dpkg --print-architecture)
runtime_user="$(id -u):$(id -g)"
echo "Runtime CPU=$runtime_cpu Debian arch=$runtime_arch user=$runtime_user launcher=$CHROME_PATH"
[ "$runtime_cpu" = "$1" ] && [ "$runtime_arch" = "$2" ] && [ "$runtime_user" = 1000:1000 ] || exit 1
[ "$CHROME_PATH" = /usr/bin/chromium ] && [ "$(command -v chromium)" = "$CHROME_PATH" ] || exit 1
[ "$PUPPETEER_EXECUTABLE_PATH" = "$CHROME_PATH" ] && [ "$PLAYWRIGHT_MCP_EXECUTABLE_PATH" = "$CHROME_PATH" ] || exit 1
[ "$PUPPETEER_SKIP_DOWNLOAD" = true ] && [ "$PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD" = 1 ] || exit 1
(
  CHROMIUM_FLAGS=
  . /etc/chromium.d/teammate
  echo "Teammate launcher flags=$CHROMIUM_FLAGS"
  [ "$CHROMIUM_FLAGS" = ' --no-sandbox --headless' ]
)
for package in chromium chromium-common; do
  status=$(dpkg-query -W -f='${Status}' "$package")
  version=$(dpkg-query -W -f='${Version}' "$package")
  arch=$(dpkg-query -W -f='${Architecture}' "$package")
  printf '%s status="%s" version=%s arch=%s\n' "$package" "$status" "$version" "$arch"
  [ "$status" = 'install ok installed' ] && [ "$arch" = "$runtime_arch" ] || exit 1
  dpkg --validate-version "$version"
  dpkg --compare-versions "$version" ge "$3"
done

work=$(mktemp -d)
cat > "$work/fixture.html" <<'HTML'
<!doctype html>
<meta charset="utf-8">
<title>Teammate screenshot test</title>
<style>
  body { margin: 0; background: #205080 }
  div { width: 50vw; height: 100vh; background: #f0a040 }
</style>
<div></div>
HTML
status=0
timeout -k 5s 45s "$CHROME_PATH" --user-data-dir="$work/profile" --window-size=640,480 \
  --screenshot="$work/screenshot.png" "file://$work/fixture.html" 2>"$work/chromium.log" || status=$?
echo "Chromium screenshot exit=$status"
[ "$status" = 0 ] || exit "$status"
cat "$work/screenshot.png" >&3
SHELL

/usr/bin/python3 - "$screenshot" <<'PY'
import hashlib
import sys
from pathlib import Path

from PIL import Image

path = Path(sys.argv[1])
with Image.open(path, formats=["PNG"]) as image:
    print(f"{image.format} dimensions={image.width}x{image.height} expected=640x480")
    if image.size != (640, 480):
        sys.exit("Unexpected screenshot dimensions")
    pixels = image.convert("RGBA")
    for x, expected in [(160, (240, 160, 64, 255)), (480, (32, 80, 128, 255))]:
        actual = pixels.getpixel((x, 100))
        print(f"Pixel ({x}, 100) RGBA={actual} expected={expected}")
        if actual != expected:
            sys.exit("Unexpected screenshot content")
print(f"Screenshot bytes={path.stat().st_size} SHA-256={hashlib.sha256(path.read_bytes()).hexdigest()} smoke exit=0")
PY
