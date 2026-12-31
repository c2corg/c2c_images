import fs from 'node:fs';

import { log } from '../log.js';

import { turnedGainMap } from './gainmap.js';
import {
  isIsoGainMapSegment,
  isMpfSegment,
  isXmpSegment,
  joinGainMap,
  readSegments,
  withGainMapLength
} from './mpf.js';
import { openImage } from './sharp.js';

// quality of the gain map of a JPEG encoded again, as the one of its photo (ORIGINAL_JPEG_QUALITY)
const JPEG_GAIN_MAP_QUALITY = 90;

/*
 * A JPEG with a gain map (an HDR photo) that sharp turns or reduces: sharp writes the photo (mozjpeg, as any other), and
 * the gain map is added to it here, turned and scaled the same way, with the metadata of the source. Not sharp's
 * keepGainMap(): its libultrahdr writes the metadata of ISO 21496-1 only, not the XMP of the phones, which libavif (the
 * BI thumbnail) does not read and the older browsers neither, and it does not use mozjpeg.
 */
const addGainMap = async (source: string, output: string, angle: number): Promise<void> => {
  const { gainMap, orientation = 1, width, height } = await openImage(source).metadata();
  if (!gainMap) {
    return;
  }
  const photo = await openImage(output).metadata();
  // the output keeps the EXIF orientation (reduction): the gain map stays as stored too; else the pixels are turned
  const applied = (photo.orientation ?? 1) > 1 ? 1 : orientation;
  const quarter = applied >= 5 !== (angle % 180 !== 0);
  const { channels } = await openImage(gainMap.image).metadata();
  const turned = await turnedGainMap(gainMap.image, {
    orientation: applied,
    angle,
    scale: photo.width / (quarter ? height : width),
    channels
  });
  // keepIccProfile: without it, sharp converts the values of a gain map with a profile to sRGB
  const pixels = await turned
    .keepIccProfile()
    .jpeg({ quality: JPEG_GAIN_MAP_QUALITY, chromaSubsampling: '4:4:4' })
    .toBuffer();

  // the gain map metadata of the source: XMP (Ultra HDR of Adobe and Google, Apple) and ISO 21496-1
  const sourceGain = readSegments(gainMap.image).segments.filter(
    segment => isXmpSegment(segment) || isIsoGainMapSegment(segment)
  );
  if (!sourceGain.length) {
    throw new Error('No metadata in the gain map.');
  }
  const written = readSegments(pixels);
  const gain = Buffer.concat([
    pixels.subarray(0, 2),
    ...[...written.segments, ...sourceGain].map(({ bytes }) => bytes),
    pixels.subarray(written.end)
  ]);

  // the photo, with the XMP and the ISO segment of the source: libvips does not read the XMP of an Ultra HDR photo
  const original = readSegments(await fs.promises.readFile(source)).segments;
  const encoded = await fs.promises.readFile(output);
  const { segments, end } = readSegments(encoded);
  const xmp = original.filter(isXmpSegment);
  const kept = segments.filter(
    segment => !isMpfSegment(segment) && !isIsoGainMapSegment(segment) && !(xmp.length && isXmpSegment(segment))
  );
  const content = joinGainMap(
    [...kept, ...xmp.map(segment => withGainMapLength(segment, gain.length)), ...original.filter(isIsoGainMapSegment)],
    encoded.subarray(end),
    gain
  );

  const joined = `${output}.gainmap`;
  try {
    await fs.promises.writeFile(joined, content);
    if (!(await openImage(joined).metadata()).gainMap) {
      throw new Error('The JPEG written has no gain map.');
    }
    await fs.promises.rename(joined, output);
  } finally {
    await fs.promises.rm(joined, { force: true });
  }
};

/**
 * Gives `output`, a JPEG written by sharp from `source` (upright, reduced, rotated by `angle` degrees), the gain map of
 * `source`. Does nothing when `source` has none. If it cannot be done, `output` is left as it is: an SDR photo.
 */
export const keepGainMap = async (source: string, output: string, angle = 0): Promise<void> => {
  try {
    await addGainMap(source, output, angle);
  } catch (error) {
    log.warn(error);
  }
};
