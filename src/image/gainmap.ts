import fs from 'node:fs';
import path from 'node:path';

import type { Sharp } from 'sharp';

import { AVIF_EFFORT, AVIF_GAINMAP_PATH, AVIF_QUALITY, ORIGINAL_AVIF_HDR_QUALITY } from '../config.js';

import { runNativeTool } from './native-tool.js';
import { openImage } from './sharp.js';
import { readViewXmp } from './view-metadata.js';

// quality of the gain map: at 40, its blocks show in the smooth areas on an HDR screen
export const GAIN_MAP_QUALITY = 60;
// libaom speed matching the effort of sharp
export const AVIF_SPEED = 9 - AVIF_EFFORT;
// The originals are encoded on the upload path, while the user waits: 3 to 4 times faster than at 6
export const HDR_ORIGINAL_SPEED = 8;
// The tuning of sharp, for avifenc (the helper sets it too): libavif only uses it by default from libaom 3.13 (Debian 13
// has 3.12), and its other default, ssim, leaves blocks in the smooth areas. Needs libaom 3.12.
export const AVIFENC_TUNE = ['-a', 'color:tune=iq'];

// a gain map is at most half the size of its image on the phones; refused when much bigger than a budget-sized photo
const MAX_GAIN_MAP_PIXELS = 24_000_000;

/**
 * The AVIF is checked in its first boxes: libavif writes a gain map as an item of type `tmap` of the `meta` box. A
 * successful avifenc does not prove it kept the gain map: without libxml2, or on a gain map it does not read, it writes
 * an SDR AVIF.
 */
export const avifHasGainMap = async (file: string): Promise<boolean> => {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    let offset = 0;
    while (offset + 8 <= bytesRead) {
      let size = buffer.readUInt32BE(offset);
      const type = buffer.toString('latin1', offset + 4, offset + 8);
      if (size === 1 && offset + 16 <= bytesRead) {
        size = Number(buffer.readBigUInt64BE(offset + 8));
      }
      if (type === 'meta') {
        return buffer.subarray(offset, Math.min(bytesRead, offset + size)).includes('tmap');
      }
      if (size < 8) {
        return false;
      }
      offset += size;
    }
    return false;
  } finally {
    await handle.close();
  }
};

/** Whether an original (JPEG or AVIF) carries an HDR gain map. */
export const hasGainMap = async (file: string): Promise<boolean> =>
  path.extname(file) === '.avif' ? avifHasGainMap(file) : Boolean((await openImage(file).metadata()).gainMap);

/**
 * An image without EXIF put upright as the EXIF orientation of another says: the gain map of a JPEG is stored as the
 * image is, before its orientation. Applied as sharp's autoOrient does.
 */
export const orientAsExif = async (gainMap: Buffer | string, orientation: number): Promise<Buffer | string> => {
  if (orientation <= 1) {
    return gainMap;
  }
  let image = openImage(gainMap);
  switch (orientation) {
    case 2:
      image = image.flop();
      break;
    case 3:
      image = image.rotate(180);
      break;
    case 4:
      image = image.flip();
      break;
    case 5:
      image = image.rotate(270).flop();
      break;
    case 6:
      image = image.rotate(90);
      break;
    case 7:
      image = image.rotate(90).flop();
      break;
    default:
      image = image.rotate(270);
  }
  return image.png({ compressionLevel: 0 }).toBuffer();
};

export interface GainMapTransform {
  /** EXIF orientation to apply, the one of the photo of the gain map (1: kept as stored) */
  orientation: number;
  /** rotation (degrees) applied after it */
  angle: number;
  /** scale of the photo */
  scale: number;
  /** 1 (grey) or 3 */
  channels: number;
}

/**
 * A gain map that follows its photo: turned as its EXIF orientation says, rotated, then scaled. Throws when it is too
 * big to be decoded. The encoder is left to the caller.
 */
export const turnedGainMap = async (
  input: Buffer | string,
  { orientation, angle, scale, channels }: GainMapTransform
): Promise<Sharp> => {
  const { width = 0, height = 0 } = await openImage(input).metadata();
  if (!width || !height || width * height > MAX_GAIN_MAP_PIXELS) {
    throw new Error('Unsupported size of gain map.');
  }
  const quarter = orientation >= 5 !== (angle % 180 !== 0);
  let gain = openImage(await orientAsExif(input, orientation));
  if (angle % 360 !== 0) {
    gain = gain.rotate(angle);
  }
  gain = gain
    .removeAlpha()
    .resize(
      Math.max(1, Math.round((quarter ? height : width) * scale)),
      Math.max(1, Math.round((quarter ? width : height) * scale)),
      { fit: 'fill' }
    );
  return channels === 1 ? gain.toColourspace('b-w') : gain;
};

export interface ComposeOptions {
  /** the file whose gain map is kept: a JPEG, or an AVIF without rotation or mirror */
  source: string;
  /**
   * The base image as it must be stored: upright, reduced, turned, with the EXIF and colour profile to keep. Made from
   * `source` with the same orientation, so that the gain map follows it.
   */
  base: Sharp;
  output: string;
  /** rotation (degrees) applied to the base, applied to the gain map too */
  angle?: number;
  /**
   * an original, not a thumbnail: the framing of the photo is kept (readViewXmp), and it has its own quality and speed
   * (ORIGINAL_AVIF_HDR_QUALITY, HDR_ORIGINAL_SPEED)
   */
  original?: boolean;
}

/**
 * Writes an AVIF with the gain map of `source`: sharp resizes the base and the gain map to the same scale (Lanczos), the
 * helper of libavif encodes them with the metadata of the gain map (tools/avif-gainmap.c). Throws when the helper fails
 * or when its output has no gain map: the caller stores the photo as an SDR one.
 */
export const composeHdrAvif = async ({
  source,
  base,
  output,
  angle = 0,
  original = false
}: ComposeOptions): Promise<void> => {
  const basePng = `${output}.base.png`;
  const gainMapPng = `${output}.gainmap.png`;
  const extractedPng = `${output}.extracted.png`;
  try {
    const { gainMap, orientation = 1, autoOrient } = await openImage(source).metadata();
    let gainMapInput: Buffer | string;
    let channels: number;
    let exifOrientation = orientation;
    if (path.extname(source) === '.avif') {
      const stdout = await runNativeTool(AVIF_GAINMAP_PATH, ['extract', source, extractedPng]);
      channels = stdout.includes('channels 1') ? 1 : 3;
      gainMapInput = extractedPng;
      // libvips has applied the transforms of the AVIF; the helper refuses the ones the gain map would not follow
      exifOrientation = 1;
    } else if (gainMap) {
      gainMapInput = gainMap.image;
      channels = (await openImage(gainMap.image).metadata()).channels;
    } else {
      throw new Error('No gain map.');
    }
    // the base first: its size gives the scale of the gain map
    const turned = angle % 180 !== 0;
    const upright = turned ? { width: autoOrient.height, height: autoOrient.width } : autoOrient;
    // the helper takes it from the PNG, as the EXIF and colour profile
    const xmp = original ? await readViewXmp(source) : undefined;
    const { width } = await (xmp ? base.withXmp(xmp) : base).png({ compressionLevel: 1 }).toFile(basePng);
    const gain = await turnedGainMap(gainMapInput, {
      orientation: exifOrientation,
      angle,
      scale: width / upright.width,
      channels
    });
    await gain.png({ compressionLevel: 1 }).toFile(gainMapPng);

    await runNativeTool(AVIF_GAINMAP_PATH, [
      'compose',
      source,
      basePng,
      gainMapPng,
      output,
      String(original ? ORIGINAL_AVIF_HDR_QUALITY : AVIF_QUALITY),
      String(GAIN_MAP_QUALITY),
      String(original ? HDR_ORIGINAL_SPEED : AVIF_SPEED)
    ]);
    if (!(await avifHasGainMap(output))) {
      throw new Error('The AVIF written has no gain map.');
    }
  } catch (error) {
    await fs.promises.rm(output, { force: true });
    throw error;
  } finally {
    await Promise.all([basePng, gainMapPng, extractedPng].map(async file => fs.promises.rm(file, { force: true })));
  }
};
