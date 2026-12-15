import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

import type { Sharp } from 'sharp';

import { AVIF_QUALITY, AVIFENC_PATH, ORIGINAL_AVIF, ORIGINAL_AVIF_HDR } from '../config.js';
import { log } from '../log.js';
import { promOriginalAvifCounter, promOriginalAvifDuration } from '../metrics/prometheus.js';

import { storedSize } from './original.js';
import { removePrivateExif, removePrivateXmp } from './private-metadata.js';
import { encode, openImage } from './sharp.js';

// A JPEG is stored as AVIF only when the AVIF is at least this smaller: an already well-compressed JPEG is kept as it
// is, without a second lossy pass (c2corg/c2c_images#1264). HEIC, WebP and TIFF are converted anyway.
export const MIN_AVIF_SAVING = 0.3;

/**
 * Writes an image as an AVIF original: the colour profile and the EXIF are kept (the XMP and IPTC are not: what the
 * originals keep is edited by removePrivateAvifMetadata). `format` is the format as uploaded, for the metric. The image
 * must not ask for all its metadata (keepMetadata): sharp adds up what is kept.
 */
export const writeAvifOriginal = async (
  image: Sharp,
  output: string,
  format: string,
  { icc = true }: { icc?: boolean } = {}
): Promise<void> => {
  const end = promOriginalAvifDuration.startTimer({ format });
  // `icc: false` for an image converted to sRGB: its pixels no longer are in the profile of the file
  await encode(icc ? image.keepExif().keepIccProfile() : image.keepExif(), '.avif').toFile(output);
  end();
};

// the TIFF structure inside the EXIF block as libvips gives it ("Exif\0\0", then the TIFF header)
const tiffOffset = (exif: Buffer): number => {
  for (let offset = 0; offset < Math.min(exif.length - 4, 16); offset++) {
    const header = exif.toString('latin1', offset, offset + 4);
    if (header === 'II*\0' || header === 'MM\0*') {
      return offset;
    }
  }
  return -1;
};

/**
 * Removes the private metadata of an AVIF, in place and without encoding it again: the GPS IFD is emptied and the serial
 * numbers and owner blanked in its EXIF, the private properties of its XMP are blanked (the packet keeps its size,
 * padded with spaces). Tells whether it changed. Throws when the EXIF or XMP cannot be found in the file as libvips read
 * them: the caller then encodes the image again (what the originals keep is chosen at the encoding), rather than storing
 * the position of an image.
 */
export const removePrivateAvifMetadata = async (file: string): Promise<boolean> => {
  const { exif, xmp } = await openImage(file).metadata();
  if (!exif && !xmp) {
    return false;
  }
  const content = await fs.promises.readFile(file);
  let changed = false;
  if (exif) {
    const at = content.indexOf(exif);
    const offset = tiffOffset(exif);
    if (at < 0 || offset < 0) {
      throw new Error('EXIF of an AVIF not found.');
    }
    // a view of the file: edited in place
    changed = removePrivateExif(content.subarray(at + offset, at + exif.length));
  }
  if (xmp) {
    const at = content.indexOf(xmp);
    if (at < 0) {
      throw new Error('XMP of an AVIF not found.');
    }
    const packet = xmp.toString('utf8');
    const kept = Buffer.from(removePrivateXmp(packet), 'utf8');
    if (kept.length > xmp.length) {
      throw new Error('XMP of an AVIF grew.');
    }
    if (kept.toString('utf8') !== packet) {
      // padded with spaces: the packet stays well formed, and the boxes of the file keep their size
      Buffer.concat([kept, Buffer.alloc(xmp.length - kept.length, 0x20)]).copy(content, at);
      changed = true;
    }
  }
  if (changed) {
    await fs.promises.writeFile(file, content);
  }
  return changed;
};

/**
 * Whether an uploaded AVIF is stored as it is, without encoding it again: a photo (opaque) under the pixel budget. The
 * others are encoded again, by convertImage.
 */
export const isKeptAvif = async (file: string): Promise<boolean> => {
  const { autoOrient } = await openImage(file).metadata();
  return !storedSize(autoOrient) && (await openImage(file).stats()).isOpaque;
};

const execFileAsync = promisify(execFile);

// avifenc: speed 6 (about 3 to 5 s for 12 MP, 2 threads), the quality of the gain map (c2corg/c2c_images#1264). The
// XMP is not kept, as for the other AVIF originals.
const AVIFENC_SPEED = '6';
const AVIFENC_TIMEOUT_MS = 120_000;
const GAIN_MAP_QUALITY = '40';

/**
 * Encodes a JPEG with a gain map (an HDR photo) as an AVIF with its gain map, by libavif, which sharp cannot do: its
 * EXIF and colour profile are copied. Throws when avifenc is missing or fails.
 */
export const encodeHdrAvif = async (jpeg: string, output: string): Promise<void> => {
  const end = promOriginalAvifDuration.startTimer({ format: 'jpg-hdr' });
  await execFileAsync(
    AVIFENC_PATH,
    [
      '--ignore-xmp',
      '-q',
      String(AVIF_QUALITY),
      '--qgain-map',
      GAIN_MAP_QUALITY,
      '-s',
      AVIFENC_SPEED,
      '-j',
      '2',
      jpeg,
      output
    ],
    { timeout: AVIFENC_TIMEOUT_MS }
  );
  end();
};

/**
 * A JPEG with a gain map, under the pixel budget, as an AVIF with its gain map (ORIGINAL_AVIF_HDR). False, the JPEG kept
 * as it is, when it is over the budget (avifenc does not reduce: the reduction would drop the gain map), when the AVIF
 * is not 30 % smaller or when the encoding fails.
 */
const hdrJpegToAvifOriginal = async (file: string, overBudget: boolean): Promise<boolean> => {
  if (!ORIGINAL_AVIF_HDR || overBudget) {
    promOriginalAvifCounter.inc({ outcome: 'hdr' });
    return false;
  }
  const avifFile = `${file}.avif`;
  try {
    await encodeHdrAvif(file, avifFile);
    const [jpeg, avif] = await Promise.all([fs.promises.stat(file), fs.promises.stat(avifFile)]);
    if (avif.size > jpeg.size * (1 - MIN_AVIF_SAVING)) {
      promOriginalAvifCounter.inc({ outcome: 'hdr_kept' });
      return false;
    }
    await fs.promises.rename(avifFile, file);
    promOriginalAvifCounter.inc({ outcome: 'hdr_avif' });
    return true;
  } catch (error) {
    log.warn(error);
    promOriginalAvifCounter.inc({ outcome: 'hdr_failed' });
    return false;
  } finally {
    await fs.promises.rm(avifFile, { force: true });
  }
};

/**
 * Replaces an uploaded SDR JPEG by an AVIF, upright and reduced to the pixel budget, when the AVIF is at least
 * MIN_AVIF_SAVING smaller than the JPEG as uploaded. A JPEG with an HDR gain map is kept as it is, unless
 * ORIGINAL_AVIF_HDR (the encoder of sharp would drop the gain map). Tells whether the file is now an AVIF.
 */
export const jpegToAvifOriginal = async (file: string): Promise<boolean> => {
  if (!ORIGINAL_AVIF) {
    return false;
  }
  const { gainMap, autoOrient } = await openImage(file).metadata();
  const size = storedSize(autoOrient);
  if (gainMap) {
    return hdrJpegToAvifOriginal(file, !!size);
  }
  let image = openImage(file).autoOrient();
  if (size) {
    image = image.resize(size.width, size.height, { fit: 'fill' });
  }
  const avifFile = `${file}.avif`;
  try {
    await writeAvifOriginal(image, avifFile, 'jpg');
    const [jpeg, avif] = await Promise.all([fs.promises.stat(file), fs.promises.stat(avifFile)]);
    if (avif.size > jpeg.size * (1 - MIN_AVIF_SAVING)) {
      promOriginalAvifCounter.inc({ outcome: 'kept' });
      return false;
    }
    await fs.promises.rename(avifFile, file);
    promOriginalAvifCounter.inc({ outcome: 'avif' });
    return true;
  } finally {
    await fs.promises.rm(avifFile, { force: true });
  }
};
