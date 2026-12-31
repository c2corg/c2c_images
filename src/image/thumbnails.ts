import path from 'node:path';

import {
  AVIF_QUALITY_DRAWING,
  GENERATE_AVIF,
  GENERATE_WEBP,
  ORIGINAL_AVIF_HDR,
  RESIZING_CONFIG,
  type ResizeConfig
} from '../config.js';
import { log } from '../log.js';
import { imageGenerationsHistogram } from '../metrics/prometheus.js';

import { composeHdrAvif, hasGainMap } from './gainmap.js';
import { avifCicp, encodeHdrRendition, isHdrCicp } from './pq-avif.js';
import { encode, openImage } from './sharp.js';
import { isDrawing } from './svg.js';

// the thumbnails of an SVG or of an AVIF original (a photo) are JPEG, the others keep the format of the image unless asked
export const thumbnailKey = (key: string, suffix: string, format?: string): string => {
  const { ext, name } = path.parse(key);
  return `${name}${suffix}${format ?? (ext === '.svg' || ext === '.avif' ? '.jpg' : ext)}`;
};

const modernFormats = (): string[] => [...(GENERATE_AVIF ? ['.avif'] : []), ...(GENERATE_WEBP ? ['.webp'] : [])];

export const baseThumbnailKeys = (key: string): string[] =>
  RESIZING_CONFIG.map(config => thumbnailKey(key, config.suffix));

export const modernThumbnailKeys = (key: string): string[] =>
  RESIZING_CONFIG.flatMap(config => modernFormats().map(format => thumbnailKey(key, config.suffix, format)));

export const allThumbnailKeys = (key: string): string[] => [...baseThumbnailKeys(key), ...modernThumbnailKeys(key)];

export const createThumbnail = async (
  dir: string,
  originalKey: string,
  config: ResizeConfig,
  format?: string,
  { truncated = false }: { truncated?: boolean } = {}
): Promise<void> => {
  const { ext } = path.parse(originalKey);
  const originalPath = path.join(dir, originalKey);
  const resizedPath = path.join(dir, thumbnailKey(originalKey, config.suffix, format));
  const resizedExt = path.extname(resizedPath);
  const { width, height, fit } = config;

  log.info(`Creating resized image ${resizedPath}, ${fit} ${width}x${height}`);
  const end = imageGenerationsHistogram.startTimer({ format: resizedExt.slice(1), size: config.suffix });

  // animated GIF stay animated in GIF and WebP (AVIF has no animation in libvips)
  let image = openImage(originalPath, {
    svg: ext === '.svg',
    animated: ext === '.gif' && (resizedExt === '.gif' || resizedExt === '.webp'),
    truncated
  }).autoOrient();
  if (ext === '.svg') {
    image = image.flatten({ background: 'white' });
  }
  image = image.resize({
    width,
    height,
    fit,
    // inside: smaller images are kept as they are; cover: cropped around the center to fill the size
    withoutEnlargement: fit === 'inside'
  });
  // the AVIF of an SVG drawing keeps its lines and text sharp (#1198)
  const avif =
    ext === '.svg' && resizedExt === '.avif' && (await isDrawing(originalPath)) ? AVIF_QUALITY_DRAWING : undefined;
  // the viewer shows the HDR photos as AVIF with their gain map (c2corg/c2c_images#1264); the SDR thumbnail if that fails
  // (only when the base is not cropped: the gain map is scaled, not cropped)
  if (
    ORIGINAL_AVIF_HDR &&
    resizedExt === '.avif' &&
    config.suffix === 'BI' &&
    fit === 'inside' &&
    (ext === '.jpg' || ext === '.avif')
  ) {
    try {
      if (await hasGainMap(originalPath)) {
        await composeHdrAvif({ source: originalPath, base: image.clone().keepIccProfile(), output: resizedPath });
        end();
        return;
      }
    } catch (error) {
      log.warn(error);
    }
  }
  // an HDR AVIF without a gain map (PQ, HLG) keeps its colour space in the AVIF renditions: sharp writes them as sRGB
  if (ORIGINAL_AVIF_HDR && resizedExt === '.avif' && ext === '.avif') {
    try {
      const cicp = await avifCicp(originalPath);
      if (isHdrCicp(cicp)) {
        await encodeHdrRendition(image, cicp, resizedPath);
        end();
        return;
      }
    } catch (error) {
      log.warn(error);
    }
  }
  if (ext !== '.svg' && (await hasWideGamutProfile(originalPath, truncated))) {
    image = image.keepIccProfile();
  }
  await encode(image, resizedExt, avif ? { avif } : {}).toFile(resizedPath);
  end();
};

// the description of an ICC profile (its 'desc' tag, ASCII in v2 profiles, UTF-16 in v4), undefined if unreadable
const iccDescription = (icc: Buffer): string | undefined => {
  const count = icc.length >= 132 ? icc.readUInt32BE(128) : 0;
  for (let index = 0; index < Math.min(count, 100); index++) {
    const entry = 132 + index * 12;
    if (entry + 12 > icc.length) {
      return undefined;
    }
    if (icc.toString('latin1', entry, entry + 4) === 'desc') {
      const offset = icc.readUInt32BE(entry + 4);
      const size = icc.readUInt32BE(entry + 8);
      return icc.toString('latin1', offset, offset + size).replaceAll('\0', '');
    }
  }
  return undefined;
};

// sharp does not convert the pixels: without the profile, a Display P3 photo is shown as sRGB (washed out colours).
// The sRGB ones are not kept, they would double the size of the small thumbnails; when in doubt, the profile is kept.
const hasWideGamutProfile = async (file: string, truncated: boolean): Promise<boolean> => {
  const { icc } = await openImage(file, { truncated }).metadata();
  return Boolean(icc) && !iccDescription(icc!)?.includes('sRGB');
};

/**
 * Creates thumbnails for an image.
 * The promise is fullfilled once the "basic" thumbnails are created.
 * An additional promise (allRendered) can be used to be notified
 * when modern images are available.
 */
// all the promises settled (no rendering still writing its file, no transfer still going on), rejected with the first
// error if any: Promise.all would reject at once, and the shutdown would not wait for the others
export const allSettled = async (promises: Promise<void>[]): Promise<void[]> => {
  const results = await Promise.allSettled(promises);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) {
    throw failure.reason;
  }
  return results.map(() => undefined);
};

export const createThumbnails = async (file: string): Promise<{ allRendered: Promise<void[]> }> => {
  const { base: key, dir } = path.parse(file);

  // generate thumbnails with default format
  await allSettled(RESIZING_CONFIG.map(async config => createThumbnail(dir, key, config)));

  // "modern" thumbnail formats, asynchronously
  const allRendered = allSettled(
    RESIZING_CONFIG.flatMap(config => modernFormats().map(async format => createThumbnail(dir, key, config, format)))
  );

  return { allRendered };
};
