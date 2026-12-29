#!/bin/sh
set -eu

source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
deployment_target="$(uname -m)-apple-macosx14.0"

if [ "${1:-}" = "--test-live" ] || [ "${1:-}" = "--test-live-window" ] || \
   [ "${1:-}" = "--test-window-rebind" ] || [ "${1:-}" = "--test-live-input" ] || [ "${1:-}" = "--test-room-speaker" ]; then
    : "${QWEN_SKYDIVE_WEBRTC_ARCHIVE:?Set the path to the official LiveKit WebRTC archive.}"
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-rtc-tests.XXXXXXXX")
    trap 'rm -rf "$test_dir"' EXIT
    "$source_dir/prepare-webrtc.sh" "$QWEN_SKYDIVE_WEBRTC_ARCHIVE" "$test_dir/Smoke.app"
    frameworks="$test_dir/Smoke.app/Contents/Frameworks"
    xcrun swiftc -D SKYDIVE_TEST -target "$deployment_target" -F "$frameworks" -framework LiveKitWebRTC -lsqlite3 \
        -Xlinker -rpath -Xlinker "$frameworks" \
        -o "$test_dir/live" "$source_dir/LiveReadiness.swift" "$source_dir/LiveInk.swift" "$source_dir/LiveLineInk.swift" "$source_dir/LiveInkFeedback.swift" "$source_dir/LiveResponseCancel.swift" "$source_dir/LivePeer.swift" \
        "$source_dir/DisplayCanvas.swift" "$source_dir/DisplayFrameSet.swift" "$source_dir/DisplayCanvasRenderer.swift" \
        "$source_dir/InkGeometry.swift" "$source_dir/PictureGeometry.swift" "$source_dir/InkPanel.swift" \
        "$source_dir/TaskStore.swift" "$source_dir/LocalActionBatch.swift" "$source_dir/LocalInputMonitor.swift" \
        "$source_dir/LiveDraftPrefixFixture.swift" "$source_dir/LivePeerSmoke.swift" \
        "$source_dir/Geometry.swift" "$source_dir/DisplayCapture.swift" "$source_dir/PictureCapture.swift" \
        "$source_dir/WorkerPipe.swift" "$source_dir/PicturePlanner.swift" "$source_dir/WindowControls.swift" \
        "$source_dir/RealtimeSignal.swift" "$source_dir/LiveFrameSource.swift" "$source_dir/RoomLivePeer.swift" \
        "$source_dir/RoomMicrophone.swift" "$source_dir/RoomSpeaker.swift" "$source_dir/LiveSession.swift" "$source_dir/Skydive.swift"
    "$test_dir/live" "$test_dir" "$1"
    exit
fi

if [ "${1:-}" = "--test" ]; then
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-tests.XXXXXXXX")
    trap 'rmdir "$test_dir" 2>/dev/null || true' EXIT
    xcrun swiftc -D SKYDIVE_TEST -target "$deployment_target" -o "$test_dir/geometry" \
        "$source_dir/Geometry.swift" "$source_dir/InkGeometry.swift" "$source_dir/PictureGeometry.swift" "$source_dir/PictureCapture.swift" "$source_dir/LiveReadiness.swift" "$source_dir/LiveInk.swift" "$source_dir/LiveLineInk.swift" "$source_dir/LiveInkFeedback.swift" \
        "$source_dir/DisplayCanvas.swift" "$source_dir/DisplayFrameSet.swift" "$source_dir/DisplayCanvasRenderer.swift" "$source_dir/DisplayCapture.swift" "$source_dir/LiveFrameSource.swift" \
        "$source_dir/CanvasCodecCheck.swift" "$source_dir/CaptureRaster.swift" "$source_dir/InkPanel.swift" \
        "$source_dir/WindowControls.swift" "$source_dir/GeometryTests.swift"
    trap 'rm "$test_dir/geometry"; rmdir "$test_dir"' EXIT
    "$test_dir/geometry"
    exit
fi

if [ "${1:-}" = "--test-live-overlay" ]; then
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-overlay-tests.XXXXXXXX")
    trap 'rm -rf "$test_dir"' EXIT
    xcrun swiftc -D SKYDIVE_TEST -target "$deployment_target" -o "$test_dir/overlay" \
        "$source_dir/InkGeometry.swift" "$source_dir/PictureGeometry.swift" "$source_dir/InkPanel.swift" \
        "$source_dir/LiveInk.swift" "$source_dir/LiveLineInk.swift" "$source_dir/LiveWindowInkSmoke.swift"
    "$test_dir/overlay"
    exit
fi

if [ "${1:-}" = "--test-live-capture" ]; then
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-capture-tests.XXXXXXXX")
    trap 'rm -rf "$test_dir"' EXIT
    fixture=${2:-"$test_dir/Skydive Capture Test.app"}
    case "$fixture" in
        /*.app) ;;
        *) echo "Provide an absolute .app path for the capture test." >&2; exit 2 ;;
    esac
    if [ ! -e "$fixture" ]; then
        mkdir "$fixture"
        mkdir -p "$fixture/Contents/MacOS"
        cp "$source_dir/Info.plist" "$fixture/Contents/Info.plist"
        /usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier com.alibaba.qwen-code.skydive.capture-test' \
            -c 'Set :CFBundleName Skydive Capture Test' "$fixture/Contents/Info.plist"
        xcrun swiftc -D SKYDIVE_TEST -target "$deployment_target" -o "$fixture/Contents/MacOS/Skydive" \
            "$source_dir/InkGeometry.swift" "$source_dir/PictureGeometry.swift" "$source_dir/InkPanel.swift" \
            "$source_dir/LiveInk.swift" "$source_dir/LiveLineInk.swift" "$source_dir/LiveReadiness.swift" \
            "$source_dir/PictureCapture.swift" "$source_dir/LiveFrameSource.swift" "$source_dir/CanvasCodecCheck.swift" "$source_dir/CaptureRaster.swift" \
            "$source_dir/DisplayCanvas.swift" "$source_dir/DisplayFrameSet.swift" "$source_dir/DisplayCapture.swift" \
            "$source_dir/LiveWindowCaptureSmoke.swift"
        codesign --force --sign - "$fixture"
    fi
    if [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$fixture/Contents/Info.plist")" != com.alibaba.qwen-code.skydive.capture-test ]; then
        echo "The app must be the Skydive Capture Test fixture." >&2
        exit 2
    fi
    codesign --verify --strict "$fixture"
    /usr/bin/open -ngW --stdout "$test_dir/out" --stderr "$test_dir/err" "$fixture"
    cat "$test_dir/out"
    cat "$test_dir/err" >&2
    if /usr/bin/grep -Fqx 'Live capture smoke requires macOS 14.2 and existing screen-recording permission.' "$test_dir/err"; then
        exit 77
    fi
    if /usr/bin/grep -Fqx 'The single-window capture smoke exceeded its deadline.' "$test_dir/err"; then
        exit 124
    fi
    /usr/bin/grep -Fqx 'Fresh single-window capture and local H.264 decode excluded the composited Ink overlay.' "$test_dir/out"
    exit
fi

if [ "${1:-}" = "--test-cua-draft" ]; then
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-cua-draft.XXXXXXXX")
    trap 'rm -rf "$test_dir"' EXIT
    xcrun swiftc -target "$deployment_target" -lsqlite3 -o "$test_dir/fixture" \
        "$source_dir/TaskStore.swift" "$source_dir/LocalActionBatch.swift" "$source_dir/CuaDraftFixture.swift"
    node "$source_dir/../test-cua-draft.mjs" "$test_dir/fixture" "${2:?Set the absolute path to qwen-cua-driver}" "$test_dir"
    exit
fi

if [ "${1:-}" = "--test-cua-sdk" ]; then
    library=${2:?Set the absolute path to libcua_driver_sdk.dylib}
    case "$library" in
        /*/libcua_driver_sdk.dylib) test -f "$library" ;;
        *) echo "Provide the absolute path to libcua_driver_sdk.dylib." >&2; exit 2 ;;
    esac
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-cua-sdk.XXXXXXXX")
    trap 'rm -rf "$test_dir"' EXIT
    mkdir "$test_dir/driver"
    xcrun swiftc -swift-version 6 -target "$deployment_target" -Xcc -std=gnu2x \
        -import-objc-header "$source_dir/../../../cua-driver/rust/include/cua_driver_abi.h" \
        -Xlinker -rpath -Xlinker "$(dirname "$library")" "$library" -lsqlite3 -o "$test_dir/smoke" \
        "$source_dir/TaskStore.swift" "$source_dir/LocalActionBatch.swift" \
        "$source_dir/CuaSdkOperation.swift" "$source_dir/CuaSdkOperationSmoke.swift"
    /usr/bin/env -i PATH=/usr/bin:/bin CUA_DRIVER_RS_HOME="$test_dir/driver" \
        CUA_DRIVER_DISABLE_UNRESTRICTED=1 CUA_DRIVER_RS_TELEMETRY_ENABLED=0 CUA_DRIVER_RS_UPDATE_CHECK=0 \
        "$test_dir/smoke" "$test_dir"
    exit
fi

if [ "${1:-}" = "--test-input-takeover" ]; then
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-input-tests.XXXXXXXX")
    trap 'rm -rf "$test_dir"' EXIT
    xcrun swiftc -D SKYDIVE_TEST -target "$deployment_target" -lsqlite3 -o "$test_dir/input" \
        "$source_dir/TaskStore.swift" "$source_dir/LocalActionBatch.swift" \
        "$source_dir/LocalInputMonitor.swift" "$source_dir/InputTakeoverSmoke.swift"
    if [ "${2:-}" = "--receipts-json" ]; then
        "$test_dir/input" "$test_dir" --receipts-json
        exit
    fi
    "$test_dir/input" "$test_dir"
    exit
fi

if [ "${1:-}" = "--test-store" ] || [ "${1:-}" = "--test-actions" ]; then
    test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-store-tests.XXXXXXXX")
    trap 'rm -rf "$test_dir"' EXIT
    test_source=TaskStoreTests.swift
    if [ "$1" = "--test-actions" ]; then test_source=ActionBatchTests.swift; fi
    xcrun swiftc -target "$deployment_target" -lsqlite3 -o "$test_dir/task-store" \
        "$source_dir/TaskStore.swift" "$source_dir/LocalActionBatch.swift" "$source_dir/$test_source"
    if [ "$1" = "--test-actions" ] && [ "${2:-}" = "--receipts-json" ]; then
        "$test_dir/task-store" "$test_dir" --receipts-json
    else
        "$test_dir/task-store" "$test_dir"
    fi
    exit
fi

desktop_test=
case "${1:-}" in
    /*.app) bundle=$1 ;;
    --test-protected-input|--test-picture-ink-tracking|--test-picture-answer)
        test_dir=$(mktemp -d "${TMPDIR:-/tmp}/qwen-skydive-desktop-tests.XXXXXXXX")
        trap 'rm -rf "$test_dir"' EXIT
        bundle="$test_dir/Skydive.app"
        desktop_test=$1
        ;;
    *) echo "Usage: $0 /absolute/path/Skydive.app, --test, --test-store, --test-actions, --test-input-takeover, --test-cua-draft /absolute/path/to/qwen-cua-driver, --test-cua-sdk /absolute/path/to/libcua_driver_sdk.dylib, --test-live, --test-live-overlay, --test-live-capture, --test-live-input, --test-live-window, --test-window-rebind, --test-room-speaker, --test-picture-ink-tracking, --test-picture-answer, or --test-protected-input" >&2; exit 2 ;;
esac

mkdir -p "$bundle/Contents/MacOS"
mkdir -p "$bundle/Contents/Helpers"
cp "$source_dir/Info.plist" "$bundle/Contents/Info.plist"
xcrun swiftc -parse-as-library -target "$deployment_target" -o "$bundle/Contents/Helpers/SkydiveHotkeys" "$source_dir/HotkeyHelper.swift"
codesign --force --sign - --identifier com.alibaba.qwen-code.skydive.hotkeys "$bundle/Contents/Helpers/SkydiveHotkeys"
set --
if [ -n "$desktop_test" ]; then
    set -- -D SKYDIVE_DESKTOP_TEST
fi
if [ -n "${QWEN_SKYDIVE_WEBRTC_ARCHIVE:-}" ]; then
    "$source_dir/prepare-webrtc.sh" "$QWEN_SKYDIVE_WEBRTC_ARCHIVE" "$bundle"
    set -- "$@" -F "$bundle/Contents/Frameworks" -framework LiveKitWebRTC \
        -Xlinker -rpath -Xlinker @executable_path/../Frameworks
fi
xcrun swiftc -target "$deployment_target" "$@" -lsqlite3 -o "$bundle/Contents/MacOS/Skydive" \
    "$source_dir/Geometry.swift" "$source_dir/InkGeometry.swift" "$source_dir/PictureGeometry.swift" "$source_dir/PictureCapture.swift" \
    "$source_dir/WorkerPipe.swift" "$source_dir/PicturePlanner.swift" \
    "$source_dir/LiveReadiness.swift" "$source_dir/LiveInk.swift" "$source_dir/LiveLineInk.swift" "$source_dir/LiveInkFeedback.swift" "$source_dir/LiveResponseCancel.swift" "$source_dir/LivePeer.swift" "$source_dir/RealtimeSignal.swift" \
    "$source_dir/LiveFrameSource.swift" "$source_dir/RoomLivePeer.swift" "$source_dir/RoomMicrophone.swift" "$source_dir/RoomSpeaker.swift" "$source_dir/LiveSession.swift" \
    "$source_dir/DisplayCanvas.swift" "$source_dir/DisplayFrameSet.swift" "$source_dir/DisplayCanvasRenderer.swift" \
    "$source_dir/DisplayCapture.swift" \
    "$source_dir/InkPanel.swift" "$source_dir/TaskStore.swift" "$source_dir/LocalActionBatch.swift" \
    "$source_dir/WindowControls.swift" "$source_dir/Skydive.swift"
codesign --force --sign - "$bundle"
codesign --verify --strict "$bundle"
if [ "$desktop_test" = --test-picture-ink-tracking ]; then
    # LaunchServices registers the fixture as a window owner with a launch date.
    /usr/bin/open -ngW --stdout "$test_dir/fixture.out" --stderr "$test_dir/fixture.err" \
        "$bundle" --args "$desktop_test"
    cat "$test_dir/fixture.err" >&2
    cat "$test_dir/fixture.out"
    /usr/bin/grep -Fqx 'Picture Ink tracked the same native window through movement and resize, respected scope, and cleared.' \
        "$test_dir/fixture.out"
elif [ -n "$desktop_test" ]; then
    "$bundle/Contents/MacOS/Skydive" "$desktop_test"
fi
