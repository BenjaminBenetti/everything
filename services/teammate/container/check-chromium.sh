#!/bin/sh
# DSA-6681-1 fixed these Debian trixie packages at this version.
set -eu

minimum='156.0.8078.129-1~deb13u1'
native_arch=$(dpkg --print-architecture)
for package in chromium chromium-common; do
  status=$(dpkg-query -W -f='${Status}' "$package")
  arch=$(dpkg-query -W -f='${Architecture}' "$package")
  version=$(dpkg-query -W -f='${Version}' "$package")
  printf '%s status="%s" arch=%s version=%s\n' "$package" "$status" "$arch" "$version"
  if [ "$status" != 'install ok installed' ] || [ "$arch" != "$native_arch" ]; then
    echo "$package must be installed and configured for $native_arch." >&2
    exit 1
  fi
  dpkg --validate-version "$version"
  if ! dpkg --compare-versions "$version" ge "$minimum"; then
    echo "$package must be $minimum or newer." >&2
    exit 1
  fi
done
