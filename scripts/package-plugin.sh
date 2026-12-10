#!/bin/sh
# Zips the plugin folder so OpenDeck's "Install from file" can install it.
set -eu
cd "$(dirname "$0")/../plugin"
mkdir -p ../dist
rm -f ../dist/io.github.ingoau.androiddeck.sdPlugin.zip
zip -qr ../dist/io.github.ingoau.androiddeck.sdPlugin.zip io.github.ingoau.androiddeck.sdPlugin -x '*.DS_Store'
echo "dist/io.github.ingoau.androiddeck.sdPlugin.zip"
