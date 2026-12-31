import fs from 'node:fs';

import type { Sharp } from 'sharp';

import { AVIFENC_PATH, ORIGINAL_AVIF, ORIGINAL_AVIF_HDR, ORIGINAL_AVIF_QUALITY } from '../config.js';
import { log } from '../log.js';
import { promOriginalAvifCounter, promOriginalAvifDuration } from '../metrics/prometheus.js';

import { AVIF_SPEED, AVIFENC_TUNE, GAIN_MAP_QUALITY, avifHasGainMap, composeHdrAvif } from './gainmap.js';
import { runNativeTool } from './native-tool.js';
import { storedSize, type Size } from './original.js';
import { removePrivateExif, removePrivateXmp } from './private-metadata.js';
import { encode, openImage } from './sharp.js';
import { readViewXmp } from './view-metadata.js';

// A JPEG is stored as AVIF only when the AVIF is at least 30 % smaller: an already well-compressed JPEG is kept as it
// is, without a second lossy pass (c2corg/c2c_images#1264). HEIC, WebP and TIFF are converted anyway.
// integers: 70 % of 90 000 bytes is 63 000, where floating point gives a little less
export const savesEnough = (avifBytes: number, jpegBytes: number): boolean => avifBytes * 10 <= jpegBytes * 7;

/**
 * Writes an image as an AVIF original: the colour profile and the EXIF are kept (the XMP and IPTC are not, but `xmp`, from
 * readViewXmp: what the originals keep is edited by removePrivateAvifMetadata). `format` is the format as uploaded, for the metric. The image
 * must not ask for all its metadata (keepMetadata): sharp adds up what is kept.
 */
export const writeAvifOriginal = async (
  image: Sharp,
  output: string,
  format: string,
  { icc = true, xmp }: { icc?: boolean; xmp?: string | undefined } = {}
): Promise<void> => {
  const end = promOriginalAvifDuration.startTimer({ format });
  try {
    // `icc: false` for an image converted to sRGB: its pixels no longer are in the profile of the file
    let kept = icc ? image.keepExif().keepIccProfile() : image.keepExif();
    if (xmp) {
      kept = kept.withXmp(xmp);
    }
    await encode(kept, '.avif', { avif: ORIGINAL_AVIF_QUALITY }).toFile(output);
  } finally {
    end();
  }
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

// avifenc: the speed of the effort of sharp (about 3 to 5 s for 12 MP, 2 threads), the quality of the gain map
// (c2corg/c2c_images#1264). Of the XMP, only the framing of the photo is kept, as for the other AVIF originals.
/**
 * Encodes a JPEG with a gain map (an HDR photo) as an AVIF with its gain map, by libavif, which sharp cannot: its
 * EXIF (orientation turned into a rotation of the AVIF) and colour profile are copied. Throws when avifenc is missing or
 * fails, and when the AVIF has no gain map.
 */
export const encodeHdrAvif = async (jpeg: string, output: string): Promise<void> => {
  const end = promOriginalAvifDuration.startTimer({ format: 'jpg-hdr' });
  const xmpFile = `${output}.xmp`;
  try {
    const xmp = await readViewXmp(jpeg);
    if (xmp) {
      await fs.promises.writeFile(xmpFile, xmp);
    }
    await runNativeTool(AVIFENC_PATH, [
      '--ignore-xmp',
      ...(xmp ? ['--xmp', xmpFile] : []),
      '-q',
      String(ORIGINAL_AVIF_QUALITY),
      '--qgain-map',
      String(GAIN_MAP_QUALITY),
      '-s',
      String(AVIF_SPEED),
      '-j',
      '2',
      ...AVIFENC_TUNE,
      '--',
      jpeg,
      output
    ]);
    if (!(await avifHasGainMap(output))) {
      throw new Error('avifenc wrote no gain map.');
    }
  } finally {
    await fs.promises.rm(xmpFile, { force: true });
    end();
  }
};

/**
 * A JPEG with a gain map as an AVIF with its gain map (ORIGINAL_AVIF_HDR): by avifenc under the pixel budget, and by the
 * helper over it (sharp reduces the base and the gain map). 'avif': replaced; 'kept': the JPEG is kept as uploaded, the
 * AVIF being not 30 % smaller, or the encoding having failed (no second heavy encoding as an SDR AVIF: the JPEG has its
 * gain map).
 */
const hdrJpegToAvifOriginal = async (
  file: string,
  size: Size | undefined,
  turned: boolean
): Promise<'avif' | 'kept'> => {
  const avifFile = `${file}.avif`;
  try {
    // avifenc turns an EXIF orientation into a rotation of the AVIF (irot), which the gain map of the BI and of the
    // rotation would not follow: the originals are upright, so sharp does it, like the reduction
    if (size || turned) {
      const end = promOriginalAvifDuration.startTimer({ format: 'jpg-hdr-reduced' });
      try {
        let base = openImage(file).autoOrient();
        if (size) {
          base = base.resize(size.width, size.height, { fit: 'fill' });
        }
        await composeHdrAvif({
          source: file,
          base: base.keepExif().keepIccProfile(),
          output: avifFile,
          quality: ORIGINAL_AVIF_QUALITY,
          original: true
        });
      } finally {
        end();
      }
    } else {
      await encodeHdrAvif(file, avifFile);
    }
    const [jpeg, avif] = await Promise.all([fs.promises.stat(file), fs.promises.stat(avifFile)]);
    if (!savesEnough(avif.size, jpeg.size)) {
      promOriginalAvifCounter.inc({ outcome: 'hdr_kept' });
      return 'kept';
    }
    await fs.promises.rename(avifFile, file);
    promOriginalAvifCounter.inc({ outcome: 'hdr_avif' });
    return 'avif';
  } catch (error) {
    log.warn(error);
    promOriginalAvifCounter.inc({ outcome: 'hdr_failed' });
    return 'kept';
  } finally {
    await fs.promises.rm(avifFile, { force: true });
  }
};

/**
 * Replaces an uploaded JPEG by an AVIF, upright and reduced to the pixel budget, when the AVIF is at least
 * 30 % smaller than the JPEG as uploaded. A JPEG with an HDR gain map is kept as it is, unless
 * ORIGINAL_AVIF_HDR (the AVIF encoder of sharp would drop the gain map), and if its HDR encoding fails. Tells whether
 * the file is now an AVIF.
 */
export const jpegToAvifOriginal = async (file: string): Promise<boolean> => {
  if (!ORIGINAL_AVIF) {
    return false;
  }
  const { gainMap, autoOrient, orientation = 1 } = await openImage(file).metadata();
  const size = storedSize(autoOrient);
  if (gainMap) {
    if (!ORIGINAL_AVIF_HDR) {
      promOriginalAvifCounter.inc({ outcome: 'hdr' });
      return false;
    }
    return (await hdrJpegToAvifOriginal(file, size, orientation > 1)) === 'avif';
  }
  let image = openImage(file).autoOrient();
  if (size) {
    image = image.resize(size.width, size.height, { fit: 'fill' });
  }
  const avifFile = `${file}.avif`;
  try {
    await writeAvifOriginal(image, avifFile, 'jpg', { xmp: await readViewXmp(file) });
    const [jpeg, avif] = await Promise.all([fs.promises.stat(file), fs.promises.stat(avifFile)]);
    if (!savesEnough(avif.size, jpeg.size)) {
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
