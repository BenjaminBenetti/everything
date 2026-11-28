#!/bin/sh
# Compile only against the libraries shipped in the release image. No dependency resolver or network.
set -eu
distribution=$1
output=$2
source_dir=$(dirname "$0")
classes=$(mktemp -d)
trap 'rm -rf "$classes"' EXIT
classpath=$(find "$distribution/lib/lib/main" -name '*.jar' | paste -sd: -)
javac --release 21 -proc:none -classpath "$classpath" -d "$classes" "$source_dir"/*.java
jar --create --file "$output" -C "$classes" . -C "$source_dir/../resources" .
