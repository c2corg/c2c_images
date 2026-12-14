import fs from 'node:fs';

import type { Sharp } from 'sharp';

import { ORIGINAL_AVIF } from '../config.js';
import { promOriginalAvifCounter, promOriginalAvifDuration } from '../metrics/prometheus.js';

import { storedSize } from './original.js';
import { removePrivateExif } from './private-metadata.js';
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
 * Empties the GPS IFD and blanks the serial numbers and owner in the EXIF of an AVIF, in place: the size does not
 * change. Tells whether it changed. Throws when the EXIF cannot be found in the file, to store nothing rather than the
 * position of an image.
 */
export const removePrivateAvifMetadata = async (file: string): Promise<boolean> => {
  const { exif } = await openImage(file).metadata();
  if (!exif) {
    return false;
  }
  const content = await fs.promises.readFile(file);
  const at = content.indexOf(exif);
  const offset = tiffOffset(exif);
  if (at < 0 || offset < 0) {
    throw new Error('EXIF of an AVIF not found.');
  }
  // a view of the file: edited in place
  const changed = removePrivateExif(content.subarray(at + offset, at + exif.length));
  if (changed) {
    await fs.promises.writeFile(file, content);
  }
  return changed;
};

/**
 * Replaces an uploaded SDR JPEG by an AVIF, upright and reduced to the pixel budget, when the AVIF is at least
 * MIN_AVIF_SAVING smaller than the JPEG as uploaded. A JPEG with an HDR gain map is kept as it is: the AVIF encoder
 * would drop the gain map. Tells whether the file is now an AVIF.
 */
export const jpegToAvifOriginal = async (file: string): Promise<boolean> => {
  if (!ORIGINAL_AVIF) {
    return false;
  }
  const { gainMap, autoOrient } = await openImage(file).metadata();
  if (gainMap) {
    promOriginalAvifCounter.inc({ outcome: 'hdr' });
    return false;
  }
  const size = storedSize(autoOrient);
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
