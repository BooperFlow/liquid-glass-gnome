#!/bin/bash
# Builds installable zips into dist/ (for GitHub Releases or
# `gnome-extensions install`).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
gnome-extensions pack liquid-glass@local --extra-source=lib --out-dir=dist --force
gnome-extensions pack app-placement@local --extra-source=lib --out-dir=dist --force
ls -1 dist/*.zip
