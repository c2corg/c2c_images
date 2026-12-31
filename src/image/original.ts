import fs from 'node:fs';

import { log } from '../log.js';
import { promReducedOriginalsCounter, promUploadedMegapixelsHistogram } from '../metrics/prometheus.js';

import { keepGainMap } from './gainmap-jpeg.js';
import { encode, openImage, ORIGINAL_JPEG_QUALITY } from './sharp.js';

// Limits of the stored originals (c2corg/c2c_images#1264, formerly #1205 with a long side of 3072 px and a rule for the
// panoramas), as the UI reduces them before the upload. The site shows 1500 px at most (BI thumbnail): a height of 3072
// px allows a 2x thumbnail. Landscapes keep that height, with at least the 12 megapixels of the phones' main cameras
// (4096x3072: a photo of 4080x3072 is never reduced, nor its portrait) and at most 20 megapixels (panoramas).
const REFERENCE_SIDE = 3072;
const MIN_PIXELS = 4096 * 3072;
const MAX_PIXELS = 20_000_000;

export interface Size {
  width: number;
  height: number;
}

/**
 * The number of pixels of an image of that shape that is kept: its height is REFERENCE_SIDE (so the width is
 * REFERENCE_SIDE x width / height), between MIN_PIXELS and MAX_PIXELS. Portraits get MIN_PIXELS.
 */
export const pixelBudget = ({ width, height }: Size): number =>
  Math.min(MAX_PIXELS, Math.max(MIN_PIXELS, (REFERENCE_SIDE * REFERENCE_SIDE * width) / height));

/**
 * The size to store an image at, or undefined when it is under the budget. The size is the one as displayed (after the
 * EXIF orientation): the budget differs for a landscape and its portrait.
 */
export const storedSize = ({ width, height }: Size): Size | undefined => {
  const budget = pixelBudget({ width, height });
  if (width * height <= budget) {
    return undefined;
  }
  const scale = Math.sqrt(budget / (width * height));
  // rounded down, to stay under the budget (the epsilon against the errors of floating point)
  const reduce = (side: number): number => Math.max(1, Math.floor(side * scale + 1e-6));
  const reduced = { width: reduce(width), height: reduce(height) };
  // a side cannot go under one pixel: the other one then takes the whole budget
  if (reduced.width === 1) {
    reduced.height = Math.min(reduced.height, Math.floor(budget));
  } else if (reduced.height === 1) {
    reduced.width = Math.min(reduced.width, Math.floor(budget));
  }
  return reduced;
};

/**
 * The same size for an image as stored, that is turned by its EXIF orientation when `turned`: given the size as
 * stored, gives the size to store it at (also as stored).
 */
export const storedSizeAsStored = ({ width, height }: Size, turned: boolean): Size | undefined => {
  const size = turned ? storedSize({ width: height, height: width }) : storedSize({ width, height });
  return size && turned ? { width: size.height, height: size.width } : size;
};

/**
 * Reduces a JPEG or PNG original over the budget, in place, keeping its metadata (EXIF orientation, colour profile) and
 * the HDR gain map of a JPEG.
 * The converted formats are reduced when converted (heic.ts, convert.ts); SVG are drawings. The UI reduces the images
 * itself: this is for the other clients.
 */
export const reduceOriginal = async (file: string, ext: string): Promise<void> => {
  if (ext !== '.jpg' && ext !== '.png') {
    return;
  }
  // as stored, before the EXIF orientation; the budget is the one of the image as displayed
  const { width = 0, height = 0, orientation = 1 } = await openImage(file).metadata();
  const size = storedSizeAsStored({ width, height }, orientation >= 5);
  if (!size) {
    return;
  }
  log.info(`Reduce original ${file} from ${width}x${height} to ${size.width}x${size.height}`);
  const reduced = `${file}.reduced`;
  try {
    await encode(openImage(file).resize(size.width, size.height, { fit: 'fill' }).keepMetadata(), ext, {
      jpeg: ORIGINAL_JPEG_QUALITY
    }).toFile(reduced);
    if (ext === '.jpg') {
      await keepGainMap(file, reduced);
    }
    await fs.promises.rename(reduced, file);
  } finally {
    await fs.promises.rm(reduced, { force: true });
  }
  promReducedOriginalsCounter.inc({ format: ext.slice(1) });
};

/**
 * The size of an image as displayed (after its EXIF orientation) and of its file, for the image document.
 */
export const describeOriginal = async (file: string): Promise<Size & { size: number }> => {
  const { autoOrient } = await openImage(file).metadata();
  const { size } = await fs.promises.stat(file);
  return { ...autoOrient, size };
};

/**
 * Counts an uploaded image as received, by its megapixels and whether it carries an HDR gain map (metrics only: never
 * throws).
 */
export const measureUpload = async (file: string, format: string): Promise<void> => {
  try {
    const { width = 0, height = 0, gainMap } = await openImage(file).metadata();
    if (width && height) {
      promUploadedMegapixelsHistogram.observe({ format, hdr: String(!!gainMap) }, (width * height) / 1e6);
    }
  } catch (error) {
    log.debug(error);
  }
};
