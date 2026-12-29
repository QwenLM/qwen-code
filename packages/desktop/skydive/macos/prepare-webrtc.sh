#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
    echo "Usage: $0 /path/to/LiveKitWebRTC.xcframework.zip /path/to/Skydive.app" >&2
    exit 2
fi
archive=$1
bundle=$2
digest=8a521ec9ce843b143310c92260077717d3ddb4df82c21f3d99da92c455b7dd60
if [ "$(shasum -a 256 "$archive" | cut -d' ' -f1)" != "$digest" ]; then
    echo "The LiveKit WebRTC 150.7871.10 archive does not match the pinned digest." >&2
    exit 1
fi

framework_dir="$bundle/Contents/Frameworks"
extract=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-rtc-extract.XXXXXXXX")
trap 'rm -rf "$extract"' EXIT
unzip -q "$archive" '*/macos-*/LiveKitWebRTC.framework/*' -d "$extract"
set -- "$extract"/LiveKitWebRTC.xcframework/macos-*/LiveKitWebRTC.framework
if [ "$#" -ne 1 ] || [ ! -f "$1/LiveKitWebRTC" ]; then
    echo "Could not locate the macOS LiveKit WebRTC framework." >&2
    exit 1
fi
mkdir -p "$framework_dir"
ditto "$1" "$framework_dir/LiveKitWebRTC.framework"
codesign --force --sign - "$framework_dir/LiveKitWebRTC.framework"
codesign --verify --strict "$framework_dir/LiveKitWebRTC.framework"
