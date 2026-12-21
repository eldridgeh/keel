#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
curl --fail --location --retry 3 --output orca.tgz https://github.com/stablyai/orca/releases/download/v1.4.315/orca-server-linux-x64.tar.gz
echo '6e6e4cb367986dd319c2d15b2cd1f9254b6a5f83b6ff2742e40da4a2397cb91a  orca.tgz' | sha256sum --check
mkdir -p orca
tar -xzf orca.tgz -C orca --strip-components=1
echo "ORCA=$RUNNER_TEMP/orca/bin/orca-ide" >> "$GITHUB_ENV"
