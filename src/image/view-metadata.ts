import fs from 'node:fs';

import { log } from '../log.js';

import { readXmp } from './mpf.js';
import { openImage } from './sharp.js';

/*
 * How a photo was framed (where the camera pointed, its field of view, the projection of a panorama): what aligns it with
 * the relief or shows it as a panorama. Its EXIF is kept with the image (private-metadata.ts); the AVIF originals do not
 * keep the XMP of the upload, only a new packet of the properties below. A list of what is kept: the XMP of the drones
 * also has their position.
 */

const NAMESPACES = new Map([
  // Photo Sphere: projection, field covered (full and cropped sizes), heading, pitch and roll
  ['GPano', 'http://ns.google.com/photos/1.0/panorama/'],
  ['drone-dji', 'http://www.dji.com/drone-dji/1.0/'],
  // Pix4D, also written by Parrot and others
  ['Camera', 'http://pix4d.com/camera/1.0/'],
  ['exif', 'http://ns.adobe.com/exif/1.0/']
]);
const VIEW_PROPERTIES =
  'GPano:(?:ProjectionType|UsePanoramaViewer|Pose(?:Heading|Pitch|Roll)Degrees|InitialView(?:Heading|Pitch|Roll)Degrees|' +
  'InitialHorizontalFOVDegrees|InitialVerticalFOVDegrees|FullPano(?:Width|Height)Pixels|' +
  'CroppedArea(?:ImageWidth|ImageHeight|Left|Top)(?:Pixels)?)|' +
  'drone-dji:(?:Gimbal|Flight)(?:Yaw|Pitch|Roll)Degree|' +
  'Camera:(?:Yaw|Pitch|Roll)|' +
  'exif:GPSImgDirection(?:Ref)?';
// numbers, rationals and words: nothing to escape
const VALUE = '[\\w.+/-]{1,40}';
const VIEW_PROPERTY = new RegExp(
  `(?:\\s(${VIEW_PROPERTIES})\\s*=\\s*["']\\s*(${VALUE})\\s*["']|<(${VIEW_PROPERTIES})>\\s*(${VALUE})\\s*</)`,
  'g'
);

/** An XMP packet with the framing of a photo only, or undefined when its XMP does not tell it. */
export const viewXmp = (xmp: string): string | undefined => {
  const properties = new Map<string, string>();
  for (const [, attribute, attributeValue, element, elementValue] of xmp.matchAll(VIEW_PROPERTY)) {
    const name = attribute ?? element;
    const value = attributeValue ?? elementValue;
    if (name && value && !properties.has(name)) {
      properties.set(name, value);
    }
  }
  if (!properties.size) {
    return undefined;
  }
  const names = [...properties.keys()];
  const namespaces = [...NAMESPACES]
    .filter(([prefix]) => names.some(name => name.startsWith(`${prefix}:`)))
    .map(([prefix, uri]) => ` xmlns:${prefix}="${uri}"`);
  const attributes = [...properties].map(([name, value]) => ` ${name}="${value}"`);
  return (
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    `<rdf:Description rdf:about=""${namespaces.join('')}${attributes.join('')}/></rdf:RDF></x:xmpmeta>`
  );
};

/** The same, from a file. Never throws: a photo is stored without it rather than refused. */
export const readViewXmp = async (file: string): Promise<string | undefined> => {
  try {
    const { format, xmp } = await openImage(file).metadata();
    if (format === 'jpeg') {
      // libvips does not give the XMP of a JPEG with a gain map
      const jpeg = await fs.promises.readFile(file);
      return viewXmp(readXmp(jpeg, 0, jpeg.length));
    }
    return xmp && viewXmp(xmp.toString('utf8'));
  } catch (error) {
    log.warn(error);
    return undefined;
  }
};
