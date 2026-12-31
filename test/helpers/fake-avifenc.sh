#!/bin/sh
# A stand-in for avifenc (libavif) and for its helper tools/avif-gainmap.c: writes a file that has the boxes of an AVIF
# with a gain map (ftyp, then meta with a tmap item), whose size depends on FAKE_AVIFENC (ok: tiny, big: bigger than any
# JPEG of the tests, sdr: tiny and without gain map, fail: no output, exit 1). The command is appended to FAKE_LOG when
# set (its first argument), and all its arguments to FAKE_ARGS_LOG. The output is the last argument of avifenc, the 5th of `avif-gainmap compose`.
if [ -n "$FAKE_LOG" ]; then
  echo "$1" >> "$FAKE_LOG"
fi
if [ -n "$FAKE_ARGS_LOG" ]; then
  echo "$*" >> "$FAKE_ARGS_LOG"
fi
for last; do :; done
case "$1" in
  compose) last="$5" ;;
  extract) exit 1 ;;
esac
case "$FAKE_AVIFENC" in
  fail) exit 1 ;;
  big) printf '\000\000\000\020ftypavif\000\000\000\000\000\000\000\020metatmap\000\000\000\000' > "$last"; head -c 1000000 /dev/zero >> "$last" ;;
  sdr) printf '\000\000\000\020ftypavif\000\000\000\000\000\000\000\020metaxxxx\000\000\000\000' > "$last" ;;
  *) printf '\000\000\000\020ftypavif\000\000\000\000\000\000\000\020metatmap\000\000\000\000' > "$last" ;;
esac
