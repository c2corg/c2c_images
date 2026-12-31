import fs from 'node:fs';

import { ORIGINAL_AVIF } from '../config.js';
import { promReducedOriginalsCounter } from '../metrics/prometheus.js';

import { writeAvifOriginal } from './avif-original.js';
import { storedSizeAsStored } from './original.js';
import { encode, openImage, ORIGINAL_JPEG_QUALITY } from './sharp.js';
import { readViewXmp } from './view-metadata.js';

// The formats accepted at the upload but not stored as they are: converted to JPEG, or PNG when they have transparency.
// GIF are drawings and screenshots: always PNG, lossless. The animated images (and multi-page TIFF) are refused.
export const CONVERTED_FORMATS: ReadonlySet<string> = new Set(['webp', 'avif', 'tiff', 'gif']);

// An image sequence (animated AVIF): its file type box (ftyp) names the brand avis. libvips reads only its first image.
export const isImageSequence = async (file: string): Promise<boolean> => {
  const handle = await fs.promises.open(file);
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead < 16 || header.toString('latin1', 4, 8) !== 'ftyp') {
      return false;
    }
    // major brand, minor version, then the compatible brands, 4 bytes each
    const end = Math.min(header.readUInt32BE(0), bytesRead);
    for (let offset = 8; offset + 4 <= end; offset += offset === 8 ? 8 : 4) {
      if (header.toString('latin1', offset, offset + 4) === 'avis') {
        return true;
      }
    }
    return false;
  } finally {
    await handle.close();
  }
};

/**
 * Converts an uploaded WebP, AVIF, TIFF or GIF to the format it is stored in, reduced to the limits of the originals,
 * keeping its metadata (EXIF, colour profile; CMYK converted to sRGB). Gives the extension of the stored file.
 */
export const convertImage = async (file: string, format: string, output: string): Promise<'jpg' | 'png' | 'avif'> => {
  const { width = 0, height = 0, space, orientation = 1 } = await openImage(file).metadata();
  // PNG for the drawings and the images with transparency; with ORIGINAL_AVIF, the photos are AVIF (c2corg/c2c_images#1264)
  const opaquePhoto = format !== 'gif' && (await openImage(file).stats()).isOpaque;
  const ext = !opaquePhoto ? '.png' : ORIGINAL_AVIF ? '.avif' : '.jpg';

  // AVIF: libvips applies its rotation (irot); the others keep their EXIF orientation, as the uploaded JPEG
  const cmyk = space === 'cmyk';
  // an AVIF keeps its EXIF and colour profile only (writeAvifOriginal)
  let image = cmyk
    ? openImage(file).keepExif().toColourspace('srgb')
    : ext === '.avif'
      ? openImage(file)
      : openImage(file).keepMetadata();
  // the EXIF orientation is kept (but for AVIF, which libvips rotates): the budget is the one of the image as displayed
  const size = storedSizeAsStored({ width, height }, format !== 'avif' && orientation >= 5);
  if (size) {
    image = image.resize(size.width, size.height, { fit: 'fill' });
    promReducedOriginalsCounter.inc({ format: ext.slice(1) });
  }
  if (ext === '.jpg') {
    // an alpha channel without transparency
    image = image.removeAlpha();
  }
  if (ext === '.avif') {
    await writeAvifOriginal(image, output, format, { icc: !cmyk, xmp: await readViewXmp(file) });
    return 'avif';
  }
  await encode(image, ext, { jpeg: ORIGINAL_JPEG_QUALITY }).toFile(output);
  return ext === '.png' ? 'png' : 'jpg';
};

// the long side of the previews, for the UI: its cards show the images at about 300 px
const PREVIEW_SIZE = 480;
const PREVIEW_QUALITY = 70;

/**
 * A small JPEG of a stored original, upright, as a data URL: the preview of the UI when the browser cannot decode the
 * uploaded file (HEIC and TIFF but in Safari).
 */
export const previewDataUrl = async (file: string): Promise<string> => {
  const jpeg = await openImage(file)
    .autoOrient()
    .resize(PREVIEW_SIZE, PREVIEW_SIZE, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: PREVIEW_QUALITY, mozjpeg: true })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
};
