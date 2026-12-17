import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import type { Sharp } from 'sharp';

import { AVIF_EFFORT, AVIF_GAINMAP_PATH, AVIF_QUALITY, AVIF_TOOL_CONCURRENCY, AVIF_TOOL_TIMEOUT } from '../config.js';

import { openImage } from './sharp.js';

const execFileAsync = promisify(execFile);

// quality of the gain map (c2corg/c2c_images#1264: 40 keeps OPPO's large gain maps to +5-12 % of the AVIF)
export const GAIN_MAP_QUALITY = 40;
// libaom speed matching the effort of sharp
export const AVIF_SPEED = 9 - AVIF_EFFORT;

// a gain map is at most half the size of its image on the phones; refused when much bigger than a budget-sized photo
const MAX_GAIN_MAP_PIXELS = 24_000_000;

let running = 0;
const waiting: (() => void)[] = [];

const execTool = async (command: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync(command, args, {
    timeout: AVIF_TOOL_TIMEOUT * 1000,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024
  });
  return stdout;
};

/**
 * Runs avifenc or the helper of libavif: at most AVIF_TOOL_CONCURRENCY at the same time (each uses 2 threads and the
 * memory of the image), killed after AVIF_TOOL_TIMEOUT seconds. No shell: the arguments are not interpreted. `queued:
 * false` for a command that only reads a header, which would otherwise wait behind the encoders.
 */
export const runAvifTool = async (command: string, args: string[], { queued = true } = {}): Promise<string> => {
  if (!queued) {
    return execTool(command, args);
  }
  if (running >= AVIF_TOOL_CONCURRENCY) {
    // the slot of the process that ends is handed over, `running` does not change
    await new Promise<void>(resolve => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    return await execTool(command, args);
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      running--;
    }
  }
};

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
  /** quality of the base, AVIF_QUALITY by default */
  quality?: number;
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
  quality = AVIF_QUALITY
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
      const stdout = await runAvifTool(AVIF_GAINMAP_PATH, ['extract', source, extractedPng]);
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
    const gainMapSize = await openImage(gainMapInput).metadata();
    const gainMapPixels = (gainMapSize.width ?? 0) * (gainMapSize.height ?? 0);
    if (!gainMapPixels || gainMapPixels > MAX_GAIN_MAP_PIXELS) {
      throw new Error('Unsupported size of gain map.');
    }

    // the base first: its size gives the scale of the gain map
    const turned = angle % 180 !== 0;
    const upright = turned ? { width: autoOrient.height, height: autoOrient.width } : autoOrient;
    const { width } = await base.png({ compressionLevel: 1 }).toFile(basePng);
    const scale = width / upright.width;
    const quarter = exifOrientation >= 5;
    const gainMapWidth = turned !== quarter ? gainMapSize.height : gainMapSize.width;
    const gainMapHeight = turned !== quarter ? gainMapSize.width : gainMapSize.height;

    let gain = openImage(await orientAsExif(gainMapInput, exifOrientation));
    if (angle % 360 !== 0) {
      gain = gain.rotate(angle);
    }
    gain = gain
      .removeAlpha()
      .resize(
        Math.max(1, Math.round((gainMapWidth ?? 1) * scale)),
        Math.max(1, Math.round((gainMapHeight ?? 1) * scale)),
        {
          fit: 'fill'
        }
      );
    if (channels === 1) {
      gain = gain.toColourspace('b-w');
    }
    await gain.png({ compressionLevel: 1 }).toFile(gainMapPng);

    await runAvifTool(AVIF_GAINMAP_PATH, [
      'compose',
      source,
      basePng,
      gainMapPng,
      output,
      String(quality),
      String(GAIN_MAP_QUALITY),
      String(AVIF_SPEED)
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
