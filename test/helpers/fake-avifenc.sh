#!/bin/sh
# A stand-in for avifenc (libavif): writes a file whose size depends on FAKE_AVIFENC (ok: tiny, big: bigger than any
# JPEG of the tests, fail: no output, exit 1). The last argument is the output file.
for last; do :; done
case "$FAKE_AVIFENC" in
  fail) exit 1 ;;
  big) head -c 1000000 /dev/zero > "$last" ;;
  *) printf 'tiny' > "$last" ;;
esac
