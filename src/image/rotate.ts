import path from 'node:path';

import { runInBackground } from '../background.js';
import { ORIGINAL_AVIF_HDR, ORIGINAL_AVIF_QUALITY } from '../config.js';
import { log } from '../log.js';
import { imageRotationsHistogram } from '../metrics/prometheus.js';
import { activeStorage, tempStorage } from '../storage/storage.js';

import { writeAvifOriginal } from './avif-original.js';
import { keepGainMap } from './gainmap-jpeg.js';
import { avifHasGainMap, composeHdrAvif } from './gainmap.js';
import { encode, openImage, ORIGINAL_JPEG_QUALITY, sharp } from './sharp.js';
import { removeFromTemp } from './temp.js';
import { allSettled, baseThumbnailKeys, createThumbnails, modernThumbnailKeys } from './thumbnails.js';
import { readViewXmp } from './view-metadata.js';

const uploadImage = async (key: string): Promise<void> => tempStorage.move(key, activeStorage);
const uploadOriginalAndBaseThumbnails = async (key: string): Promise<void[]> =>
  Promise.all([tempStorage.copy(key, activeStorage), ...baseThumbnailKeys(key).map(uploadImage)]);
const uploadModernThumbnails = async (key: string): Promise<void[]> =>
  allSettled(modernThumbnailKeys(key).map(uploadImage));

// libvips rotates no multi-page image: the frames of an animated GIF are rotated one by one, then joined again
const rotateAnimatedGif = async (file: string, rotatedFile: string, angle: number): Promise<void> => {
  const { pages = 1, delay, loop } = await openImage(file).metadata();
  const frames = await Promise.all(
    Array.from({ length: pages }, async (_, page) => sharp(file, { page }).rotate(angle).png().toBuffer())
  );
  await sharp(frames, { join: { animated: true } })
    .gif({ ...(delay ? { delay } : {}), ...(loop === undefined ? {} : { loop }) })
    .toFile(rotatedFile);
};

// upright first (EXIF orientation), then the rotation asked; the other metadata and the HDR gain map kept
const rotateImage = async (file: string, rotatedFile: string, angle: number): Promise<void> => {
  const ext = path.extname(file);
  const { pages = 1 } = await openImage(file).metadata();
  if (pages > 1) {
    await rotateAnimatedGif(file, rotatedFile, angle);
    return;
  }
  if (ext === '.avif') {
    // a second lossy pass: an AVIF has no lossless rotation here
    if (ORIGINAL_AVIF_HDR && (await avifHasGainMap(file))) {
      try {
        // the base and the gain map turned together
        await composeHdrAvif({
          source: file,
          base: openImage(file).autoOrient().rotate(angle).keepExif().keepIccProfile(),
          output: rotatedFile,
          angle,
          quality: ORIGINAL_AVIF_QUALITY,
          original: true
        });
        return;
      } catch (error) {
        // the gain map is lost, as for any file the helper cannot read
        log.warn(error);
      }
    }
    await writeAvifOriginal(openImage(file).autoOrient().rotate(angle), rotatedFile, 'rotate', {
      xmp: await readViewXmp(file)
    });
    return;
  }
  await encode(openImage(file).autoOrient().rotate(angle).keepMetadata(), ext, { jpeg: ORIGINAL_JPEG_QUALITY }).toFile(
    rotatedFile
  );
  if (ext === '.jpg') {
    await keepGainMap(file, rotatedFile, angle);
  }
};

export const rotateImages = async (originalKey: string, newKey: string, rotation: string): Promise<void> => {
  let allRendered: Promise<void[]>;
  try {
    await activeStorage.copy(originalKey, tempStorage);
    const end = imageRotationsHistogram.startTimer();
    await rotateImage(tempStorage.path(originalKey), tempStorage.path(newKey), Number.parseInt(rotation, 10));
    end();
    await removeFromTemp(originalKey);

    // generate new thumbnails from rotated image
    ({ allRendered } = await createThumbnails(tempStorage.path(newKey)));
    // handled below, also when the upload fails in the meantime
    allRendered.catch(() => undefined);

    // upload image and thumbnails to active storage once rendered
    await uploadOriginalAndBaseThumbnails(newKey);
  } catch (error) {
    await removeFromTemp(originalKey, newKey);
    throw error;
  }

  // the old image and its thumbnails stay: the old versions of the image document still show them, and the api
  // deletes them with the document

  runInBackground(
    allRendered
      .then(async () => allSettled([tempStorage.delete(newKey), uploadModernThumbnails(newKey).then(() => undefined)]))
      .catch(async () => {
        log.error(`Uploading some modern thumbnails for ${newKey} failed`);
        await removeFromTemp(newKey);
      })
  );
};
