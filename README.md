# Image backend service

[![GitHub license](https://img.shields.io/github/license/c2corg/c2c_images)](https://github.com/c2corg/c2c_images/blob/master/LICENSE)
![Build status](https://github.com/c2corg/c2c_images/actions/workflows/ci.yml/badge.svg)
![Github code scanning](https://github.com/c2corg/c2c_images/actions/workflows/codeql-analysis.yml/badge.svg)
[![Codacy Badge](https://app.codacy.com/project/badge/Coverage/95980766784c4f99865629175b4c96b6)](https://www.codacy.com/gh/c2corg/c2c_images/dashboard)

This service receives the images uploaded by the users of
[camptocamp.org](https://www.camptocamp.org) and renders their thumbnails
(`BI` 1500 px, `MI` 400 px, `SI` 200 px; JPEG or PNG, and AVIF) with
[sharp](https://sharp.pixelplumbing.com). It stores them in S3 buckets
(Exoscale SOS), published on the media domain. c2c_ui uploads the images,
v6_api publishes, rotates, deletes and restores them.

It runs as a Docker image (`c2corg/c2c_images`), deployed in production by the
infrastructure admins.

## Architecture diagrams

Click a diagram to open its interactive version (zoom, search, details, links to the source code). All the diagrams of camptocamp.org: <https://c2corg.github.io/v6_api/>.

### Images (c2c_images)

[![Images (c2c_images)](docs/architecture/images.png)](https://c2corg.github.io/v6_api/architecture/images.html)

## Upload

The original image uploaded by the user is:

- optionally rotated according to the EXIF orientation value;
- converted when it is not JPEG, PNG or SVG (see below);
- reduced when over the pixel budget of the originals (all but SVG): a height
  of 3072 px for a landscape, which is at least 12.6 megapixels (4096x3072, so
  the 12 megapixels photos of the phones are kept, in both orientations) and at
  most 20 megapixels (panoramas). The UI reduces the images before the upload
  (at 16.7 megapixels at most, the limit of the canvas of Safari): this is for
  the other clients;
- a JPEG or PNG keeps its metadata (date, camera, artist, copyright), but not
  the position where it was taken (GPS, also in XMP), the serial numbers nor
  the owner of the camera (nor the maker notes, which hold serial numbers): the
  originals are public, the position of an image is the one of its document.
  How the photo was framed is kept, to align it with the relief: focal length
  (and its 35 mm equivalent), sensor and zoom, direction of the camera
  (`GPSImgDirection`), and of the maker notes of iPhones the tilt
  (`AccelerationVector`) and the strength of the HDR gain map. The
  metadata is edited, the image is not re-encoded;
- an SVG is sanitized: only static drawings are kept (no scripts, event
  handlers, animations or external references);
- uniquely renamed using a timestamp and random number;
- converted to smaller sizes, in a temporary folder.

The image and its JPEG/PNG thumbnails are uploaded immediately to the incoming
storage, the AVIF thumbnails after the answer.
The user receives the renamed filename, and the size of the original as
stored (but SVG).

## Activation

The user associates the filename to a document, which is stored in the API.
At that time, a request is sent to image backend to move original and resized
images from the incoming bucket to the public bucket. This step ensures the
image is associated with an authenticated user.

## Configuration

Configuration should be set by environment variables. They are checked at
startup: the service refuses to start with a missing or invalid value, and
lists them. An empty variable counts as unset. Flags accept `1`, `true`,
`yes`, `on`, `y`, `enabled` and their opposites (`0`, `false`...).

`STORAGE_BACKEND`: (required) `s3` or `local`

- `s3`: requires `INCOMING_BUCKET` and `ACTIVE_BUCKET`, should be used in
  production.
- `local`: requires `INCOMING_FOLDER` and `ACTIVE_FOLDER`, should be used
  for tests and development.

`TEMP_FOLDER`: Local folder to store images temporarily. Default is
`<OSTMPDIR>/images/temp` where `<OSTMPDIR>` is the operating system's
default directory for temporary files.

`INCOMING_FOLDER`: Local folder for incoming files.

`ACTIVE_FOLDER`: Local folder for active files.

`INCOMING_BUCKET`: Name bucket for incoming files.

`INCOMING_PREFIX`: Prefix of the incoming bucket connection options.

`ACTIVE_BUCKET`: Name bucket for active files.

`ACTIVE_PREFIX`: Prefix of the active bucket connection options.

_PREFIX_`_ENDPOINT`: Endpoint url for corresponding prefix.

_PREFIX_`_ACCESS_KEY_ID`: API key for corresponding prefix.

_PREFIX_`_SECRET_KEY`: Secret key for corresponding prefix.

_PREFIX_`_DEFAULT_REGION`: (required) Region for corresponding prefix, used to
sign the requests (Exoscale: the zone, e.g. `ch-dk-2`).

`API_SECRET_KEY`: (required) API secret key, needed to publish images on the
active bucket.

`RESIZING_CONFIG`: The thumbnail sizes, in JSON, for example:

```json
[{ "suffix": "BI", "width": 1500, "height": 1500, "fit": "inside" }]
```

`fit`: `inside` keeps the proportions within the size, without enlarging;
`cover` fills the size, cropped around the center. Default: `BI` 1500x1500 and
`MI` 400x400 inside, `SI` 200x200 cover, as v6_images.

`AUTO_ORIENT_ORIGINAL`: `1` to rotate the uploaded image according to the
EXIF orientation. Default is `0`.

`GENERATE_WEBP`: `1` to generate webp thumbnails along with jpeg/png/gif
ones. Default is `0`.

`ORIGINAL_AVIF`: on by default (c2corg/c2c_images#1264), `0` to store the
originals as before. The originals of the photos are stored as AVIF, upright,
reduced to the pixel budget, with their EXIF (without the position nor the
serial numbers) and colour profile, but not their XMP and IPTC, except the
framing of the photo in the XMP: panorama (`GPano`), angles of the drones,
direction (`src/image/view-metadata.ts`). A JPEG upload is stored as a JPEG when
the AVIF is not at least 30 % smaller (an already well-compressed JPEG is not
encoded twice); the opaque HEIC, WebP and TIFF uploads are always stored as
AVIF. An AVIF photo under the pixel budget is stored as it is, not encoded
again: the private properties of its EXIF and XMP are blanked in place (the
others are encoded again). A JPEG with an HDR gain map is kept as it is (the
AVIF encoder of sharp would drop the gain map), unless `ORIGINAL_AVIF_HDR`. PNG,
SVG and GIF are as before. The thumbnails of an AVIF original are JPEG (as for
an SVG) and AVIF, with the quality and effort of `AVIF_QUALITY` and
`AVIF_EFFORT`; the original has its own quality, `ORIGINAL_AVIF_QUALITY`.
Encoding an original takes seconds (`original_avif_duration_seconds`), on the
upload path. Default is `1`. Set `0` while the UI or the API do not accept the
`.avif` originals.

`ORIGINAL_AVIF_HDR`: on by default, `0` to drop the gain map of the HDR photos
in AVIF. Storing their originals as AVIF also needs `ORIGINAL_AVIF`; their BI
AVIF thumbnail (`GENERATE_AVIF`) only needs `ORIGINAL_AVIF_HDR`, also with JPEG
originals (`ORIGINAL_AVIF=0`). With `ORIGINAL_AVIF`, a JPEG with a gain map is
stored as an AVIF with its gain map, at `ORIGINAL_AVIF_HDR_QUALITY`, a gain map
quality of 60 and speed 8 of libaom whatever `AVIF_EFFORT` (the user waits), in
1 to 3 s for 12 MP. Under the pixel budget and upright, `avifenc` of libavif 1.4 or later, with libaom 3.12 or later for
`tune=iq`, the tuning of sharp (`AVIFENC_PATH`, default `avifenc`),
encodes the JPEG; over the budget or turned by its EXIF orientation, sharp makes
the upright, reduced base and gain map (at the same scale), and the helper
`avif-gainmap` (`AVIF_GAINMAP_PATH`, `tools/avif-gainmap.c`, on the libavif
library) encodes them. The same helper writes the BI thumbnail AVIF of an HDR
photo with its gain map (the JPEG thumbnails stay SDR), and rotates an HDR AVIF
original (base and gain map, a second lossy pass). Both are built in the Docker
image. If the encoding fails, or the AVIF has no gain map (checked in its `meta`
box), the JPEG is stored, with its gain map (no second heavy encoding), as when
the AVIF is not 30 % smaller. An AVIF with a rotation (`irot`) or a mirror, as
the HDR AVIF uploads of other tools, is rotated as an SDR one.
`AVIF_TOOL_CONCURRENCY` (default `2`): the `avifenc` and helper processes at the
same time, each with 2 threads; `AVIF_TOOL_TIMEOUT` (default `30`): seconds
before one is killed. On Linux, out of memory, these processes are killed before
the service (`oom_score_adj`). To check them on real photos:
`HDR_SAMPLES=<folder of HDR JPEGs> AVIFENC_PATH=...
AVIF_GAINMAP_PATH=... npm run test:hdr`. Default is `1`.

A JPEG with a gain map stays HDR when it is encoded again (turned upright from
its EXIF orientation, reduced to the pixel budget, rotated), whatever
`ORIGINAL_AVIF_HDR`: the gain map is turned and scaled with the photo, its
metadata (XMP, ISO 21496-1) copied from the file (`src/image/gainmap-jpeg.ts`).
If that fails, the photo is stored as an SDR one.

An HDR AVIF without a gain map (PQ or HLG, as the HDR photos of some cameras and
tools) is stored as it is, and its AVIF thumbnails keep its colour space: sharp
writes its AVIF as sRGB, which would show the PQ values as an SDR image. With
`ORIGINAL_AVIF_HDR`, the helper (`avif-gainmap cicp`) reads the colour primaries
and transfer of the AVIF, and `avifenc` encodes the thumbnails as 10-bit AVIF
with them. The JPEG and WebP thumbnails of such an image are still not tone
mapped.

An HDR JPEG whose MPF index lists other images than the photo and its gain map
(a thumbnail, a depth map) is put in the usual form at the upload, with
`ORIGINAL_AVIF_HDR` or not: the photo, then the image with the gain map
namespace in its XMP (`src/image/mpf.ts`), the others dropped. The gain map is
not always the second image, where libvips and libavif look for it. A file is left
as it is when its XMP (`Container:Directory`) lists other images, or when its MPF
index is not consistent.

`GENERATE_AVIF`: `1` to generate avif thumbnails along with jpeg/png/gif
ones. Default is `0`.

`INCOMING_CLEANUP`: `auto` (default) or `off`, see [Cleaning](#cleaning).
`INCOMING_MAX_AGE_HOURS`: Age of the files of the incoming bucket deleted.
Default is `24`. `INCOMING_CLEANUP_INTERVAL_MINUTES`: Default is `60`.
`INCOMING_CLEANUP_DRY_RUN`: `1` to only log. Default is `0`.

`THUMBNAILS_PUBLISH_DELAY`: Delay in ms before publishing the webp/avif
thumbnails not rendered yet when an image is published. Default is `20000`.

`JPEG_QUALITY`, `AVIF_QUALITY`, `WEBP_QUALITY`: Quality of the thumbnails,
per format: the scales differ. Defaults are `82` (JPEG, through mozjpeg),
`55` (AVIF) and `80` (WebP). `AVIF_EFFORT`: CPU spent by the AVIF encoder,
`0` (fast) to `9` (smaller files). Default is `3`: 4 to 5 times faster than
`4`, for files of the same size.

`ORIGINAL_AVIF_QUALITY`: Quality of the AVIF originals (`ORIGINAL_AVIF`), also
when they are rotated. Default is `75`, over the thumbnails, which are encoded
from them: the losses of both add up. `ORIGINAL_AVIF_HDR_QUALITY`: the same for
the originals with an HDR gain map (`ORIGINAL_AVIF_HDR`). Default is `80`: they
are encoded faster, which loses more at the same quality.

`AVIF_QUALITY_DRAWING`: Quality of the AVIF thumbnails of SVG drawings
(embedded raster images under half of the drawing), for sharp lines and text.
Default is `80`; SVGs with a photo use `AVIF_QUALITY`.

`CACHE_CONTROL`: Cache-Control value to be set to all the images uploaded
to s3. Default is `public, max-age=3600`.

`ALLOWED_ORIGINS`: Comma separated list of allowed origins for CORS requests.
This is currently only for the `/upload` endpoint. Default is `*`.

`MAX_UPLOAD_SIZE`: Maximum size of an uploaded file, in bytes (413 above).
Default is `10000000` (10 MB). Keep it in sync with c2c_ui and Varnish: see
`src/config.ts`.

`MAX_IMAGE_PIXELS`: Maximum width x height x frames of an uploaded image
(400 above), against decompression bombs. Default is `100000000` (100
megapixels: large panoramas and the high resolution modes of the phones; the
originals are reduced to 20 megapixels at most). The images already stored
are processed up to 16383² pixels, the limit of libvips.

`MAX_HEIC_PIXELS`: Maximum width x height of an uploaded HEIC (400 above).
HEIC are decoded whole in WebAssembly, about 800 MB at the peak for 48
megapixels, one at a time. Default is `50000000` (50 megapixels: the 48
megapixel HEIC of the phones).

`IMAGE_TIMEOUT`: Seconds after which an image operation (decoding, resizing,
encoding) is stopped: an image with few pixels can still be slow to decode.
Default is `40`, under the 50 s of HAProxy (a 100 megapixel PNG takes about
6 s).

`MAX_SVG_IMAGE_PIXELS`: Maximum width x height x frames of the raster images
embedded in an uploaded SVG, together (400 above). librsvg decodes them at
their full size, whatever the size of the thumbnails. Default is `25000000`.

Uploaded SVG are sanitized: only static drawings are kept, without scripts,
event handlers, animations or references to external resources.

`UPLOAD_RATE_LIMIT`: Uploads per minute and client address, on each instance
(429 above). Default is `100`.

`AUTH_FAILURE_RATE_LIMIT`: Requests to `/publish`, `/delete`, `/restore` and
`/rotate` with a missing or bad secret, per minute and client address, on each
instance. Then all of them are refused (429) until the end of the minute.
Default is `10`.

`TRUST_PROXY`: Proxies whose `X-Forwarded-For` header gives the client
address (Express' `trust proxy`): a number of hops, `true`, `false`, or a
comma separated list of addresses, subnets or `loopback`, `linklocal`,
`uniquelocal`. Default is `loopback, uniquelocal` (HAProxy on a private
network).

`SERVICE_PORT`, `METRICS_PORT`, `METRICS_PATH`: Defaults are `8080`, `8081`
and `/metrics`. `DISABLE_PROMETHEUS_METRICS`: `1` to disable the metrics.

Here is an example configuration with S3 backend on exoscale:

```bash
STORAGE_BACKEND: s3

INCOMING_FOLDER:
ACTIVE_FOLDER:

INCOMING_BUCKET: c2corg_test_incoming
INCOMING_PREFIX: EXO
ACTIVE_BUCKET: c2corg_test_active
ACTIVE_PREFIX: EXO
EXO_ENDPOINT: https://sos-ch-dk-2.exo.io
EXO_DEFAULT_REGION: ch-dk-2
EXO_ACCESS_KEY_ID: xxx
EXO_SECRET_KEY: xxx

API_SECRET_KEY: xxx
```

## Endpoints

### health

`GET /ping`

Health check.

### upload

`POST /upload`

Parameters:

- file (File)

Publishes the image to the incoming bucket, along with its generated
thumbnails. Responds `{ success, filename, width, height, size }`: width and
height as displayed (after the EXIF orientation), size in bytes, of the
original as stored. No width, height nor size for SVG.

`POST /upload?preview=1` adds `preview`: a JPEG of the original as stored,
480 px at most on its long side, upright, as a data URL (but SVG). The UI asks
for it when the browser cannot decode the file (HEIC, TIFF but in Safari).

Supported file formats are:

- jpeg
- png
- svg
- heic (HEIF with HEVC images): stored as jpeg (avif with `ORIGINAL_AVIF`),
  upright, in sRGB, with its EXIF. The prebuilt libvips of sharp does not decode
  HEVC (patents): the image is decoded by libheif and libde265 compiled to WebAssembly
  ([heic-decode](https://github.com/catdad-experiments/heic-decode)), in a
  worker thread, one conversion at a time.
- webp, avif, tiff: stored as jpeg (avif with `ORIGINAL_AVIF`), or png when
  they have transparency, with their EXIF and colour profile (CMYK converted to
  sRGB). AVIF upright (libvips applies its rotation).
- gif: stored as png (drawings, screenshots).

Animated images (gif, webp, avif sequences) and multi-page tiff are refused.
The gif stored before are still rendered and rotated.

Note that the server responds as soon as 'base' thumbnails are generated
(jpeg or png), but that modern formats (if enabled) are generated
asynchronously and may not be immediately available.

### publish

`POST /publish`

Parameters:

- secret (secret key)
- filename (key of the image to publish)

Moves the images and its thumbnails to the active bucket.

### delete

`POST /delete`

Parameters:

- secret (secret key)
- filenames (key(s) of the image(s) to delete)

Removes the image and its thumbnails from the active bucket.

### restore

`POST /restore`

Parameters:

- secret (secret key)
- filenames (key(s) of the image(s) to restore)

Brings back deleted images and their thumbnails in the active bucket, from the
versions the bucket keeps (c2corg-active: versioning, deleted versions expire
after 30 days). v6_api calls it when a moderator restores a deleted image
document. The last version of each key is read and put again: the bucket policy
denies deleting a version, so the delete markers stay. A local storage keeps no
versions.

Answers `{"success": true, "missing": [...]}`: `missing` lists the images
without a version to restore. The thumbnails without a version (a format added
since the upload, a thumbnail never published) are generated again from the
restored original: the base ones before the answer, the modern formats after it.

### rotate

`POST /rotate`

Parameters:

- secret (secret key)
- filename (key of the image to be rotated)
- rotation (optional, 90, -90 or 180)

Rotates the image and its thumbnails in the active bucket.
A new key will be returned, in order to avoid cache issues.
The image and thumbnails of the old key are kept: the old versions of the
image document still show them, and v6_api deletes them with the document.

Note that SVG files cannot be rotated.

As for the upload endpoint, modern formats (if enabled) are generated
asynchronously and may not be immediately available.

## Cleaning

The files of the incoming bucket never published (the user uploaded an image,
then did not save the document) expire after `INCOMING_MAX_AGE_HOURS`. With
`INCOMING_CLEANUP=auto` (the default, S3 storage only), at startup the service:

- leaves it to the bucket when a lifecycle rule already expires its files;
- creates that rule when the bucket has no lifecycle rules (S3 counts in days:
  the hours are rounded up). Existing rules are never replaced;
- otherwise (lifecycle rules not supported, not allowed to the keys, or other
  rules), deletes the expired files itself every
  `INCOMING_CLEANUP_INTERVAL_MINUTES`.

`INCOMING_CLEANUP_DRY_RUN=1` only logs what it would do. `npm run
clean:incoming` (`-- --dry-run`) deletes the expired files once.

## Testing

Images are processed by [sharp](https://sharp.pixelplumbing.com) (libvips,
with librsvg for SVG), installed by npm with its own binaries: nothing else to
install.

Tests use [Vitest](https://vitest.dev). Run the unit tests via `npm run test`,
or `npm run test:watch` while developing.

To include s3 tests, you need to run the in-memory S3 server (Scality
CloudServer) via docker: `docker compose -f docker-compose.s3.yml up -d s3`.
The tests create the buckets.
Then run all tests via `npm run test:all`. `npm run test:ci` also computes the
coverage (`reports/coverage`).

## Building and running with Docker

Use `docker build` to build an image of the service.

The image installs free fonts for the text of the SVGs: Arial is rendered with
Liberation Sans, Calibri with Carlito, and so on. `fonts/local.conf` maps the
other names the SVGs of the site use to the closest installed font
(Verdana: DejaVu Sans, Illustrator's `Arial-BoldMT`: Liberation Sans bold...).

On SIGTERM, the service refuses new requests and finishes the work in progress
for up to 35 s: the requests, the AVIF thumbnails rendered after the answers and
the delayed retry of `/publish`. Give the container a longer stop grace period
(Docker's default is 10 s): `stop_grace_period: 40s` in Docker Compose.

## Creating a version

1. A pull request with the new version in package.json and package-lock.json
   only, merged:
   `npm version <major|minor|patch> --no-git-tag-version --ignore-scripts`.
2. CI does the rest, on the merge commit, once its tests pass: it creates the
   annotated tag `vX.Y.Z`, publishes the Docker image
   `c2corg/c2c_images:vX.Y.Z` (also as `latest`) and creates the GitHub release.
   Only the push that changes the version releases it: if its run fails, re-run
   the failed jobs or bump again. A tag `vX.Y.Z` pushed by hand does the last
   two.
3. The deployment: the infrastructure admins deploy that version.

## AVIF backfill

`npm run backfill:avif` (`node scripts/backfill-avif.js` in the image) renders
the missing AVIF thumbnails of the published images, from their originals, in
the order of their keys:

- `--dry-run`: only count the images without their AVIF thumbnails;
- `--limit=<n>`: stop after `n` images;
- `--start-after=<key>`: resume after the last image done (each progress
  line gives it, and so does the end of a stopped run);
- `--concurrency=<n>`: images rendered at the same time (default `1`);
- `--pause-ms=<ms>`: pause between two batches;
- `--reencode-jpeg`: also render again the JPEG thumbnails of the JPEG
  originals, with the current encoder.

For SVG originals, the JPEG thumbnails are always rendered again, from a
sanitized copy (the originals stored by v6_images were not sanitized).

`--sanitize-svg` also replaces the SVG originals by that sanitized copy, when
it differs, after their thumbnails: their scripts, event handlers and external
references could run when the file is opened directly. It takes every SVG,
with its AVIF thumbnails or not. `--svg-only` takes the SVG originals only,
to do them first.

`--keys=<file>`: only the originals listed in the file (one key per line,
blank lines and `#` comments ignored), all their thumbnails rendered again
(base format and AVIF), whatever is there; `--start-after` and `--svg-only`
do not apply. With `--restore-from-thumbnail`, a listed original missing or
empty (0 bytes) is rebuilt from its biggest base thumbnail (`BI`, else `MI`,
else `SI`; not for SVG) and stored, and only its AVIF thumbnails are rendered.

A truncated original (a broken upload) is rendered as browsers show it, the
missing part grey. An SVG embedding raster images over `MAX_SVG_IMAGE_PIXELS`
is skipped (counted as failed).

`--sizes=<file>` appends `filename,width,height,file_size` of each original
rendered to a CSV file (created with its header), for the image documents of
v6_api: the size after the EXIF orientation, for an SVG its own width and
height.

SIGINT and SIGTERM stop it after the current batch. `AVIF_QUALITY` and
`AVIF_EFFORT` apply as for the uploads.

## Prometheus metrics

Prometheus metrics are exposed on port `METRICS_PORT` with path
`METRICS_PATH` (defaults to <http://localhost:8081/metrics>). Their names all
start with `c2corg_images_`, and their labels have a few values each (no image
key, address or user agent):

- `http_request_duration_seconds` (`method`, `route`, `code`): `route` is the
  route pattern, `unmatched` for unknown paths;
- `uploaded_images_total` (`format`), `uploaded_image_megapixels` (histogram,
  `format`, `hdr`: the size of the uploads as received, with a gain map or
  not; not SVG nor HEIC), `refused_uploads_total` (`reason`:
  `format`, `svg`, `size`, `pixels`, `rate`), `rate_limited_requests_total`
  (`route`);
- `published_images_total`, `unpublished_thumbnails_total`,
  `deleted_images_total`, `restored_images_total`,
  `regenerated_thumbnails_total`, `rotated_images_total`,
  `reduced_originals_total` (`format`), `original_avif_total` (`outcome`:
  `avif`, `kept` for a JPEG the AVIF would not shrink enough, `hdr` for an
  HDR JPEG kept, `hdr_avif`, `hdr_kept`, `hdr_failed`: the JPEG is then stored,
  with its gain map),
  `original_avif_duration_seconds` (`format` as uploaded, `jpg-hdr` and
  `jpg-hdr-reduced` for the HDR JPEG by `avifenc` and by the helper, `rotate`;
  also the failed encodings);
- `thumbnail_duration_seconds` (`format`, `size`),
  `rotation_duration_seconds`, `autoorient_duration_seconds`;
- `s3_request_duration_seconds` (`operation`, `outcome`: `ok`, `not_found`,
  `error`);
- `incoming_cleanup_info` (`by`: `rule`, `service`, `off`),
  `incoming_cleanup_deleted_files_total`;
- `errors_total` (`kind`: `request` for the 500 answers, `background` for the
  work after the answer);
- `service_info` (`version`, `env`), and the process and Node.js metrics.

You can disable all metrics by setting `DISABLE_PROMETHEUS_METRICS` to `1`.

## v6_images

This project is a reimplementation of <https://github.com/c2corg/v6_images>
in Node.js / TypeScript, with the same HTTP API. It replaced it in production
on 2026-11-07 (c2corg/c2c_images#1160). The originals and thumbnails stored by
v6_images are kept as they were; their AVIF thumbnails were rendered by the
backfill (2026-11-09 to 2026-11-13).
