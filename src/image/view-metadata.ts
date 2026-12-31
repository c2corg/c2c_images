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

const named = (prefix: string, names: string[], suffix = ''): string[] =>
  names.map(name => `${prefix}${name}${suffix}`);
const ANGLES = ['Yaw', 'Pitch', 'Roll'];

// by namespace (without its last slash, which some writers leave out): its usual prefix, and the properties kept
const NAMESPACES = new Map([
  // Photo Sphere: projection, field covered (full and cropped sizes), heading, pitch and roll
  [
    'http://ns.google.com/photos/1.0/panorama',
    {
      prefix: 'GPano',
      properties: new Set([
        'ProjectionType',
        'UsePanoramaViewer',
        ...named('Pose', ['Heading', 'Pitch', 'Roll'], 'Degrees'),
        ...named('InitialView', ['Heading', 'Pitch', 'Roll'], 'Degrees'),
        ...named('Initial', ['Horizontal', 'Vertical'], 'FOVDegrees'),
        ...named('FullPano', ['Width', 'Height'], 'Pixels'),
        ...named('CroppedArea', ['ImageWidth', 'ImageHeight', 'Left', 'Top'], 'Pixels')
      ])
    }
  ],
  [
    'http://www.dji.com/drone-dji/1.0',
    {
      prefix: 'drone-dji',
      properties: new Set([...named('Gimbal', ANGLES, 'Degree'), ...named('Flight', ANGLES, 'Degree')])
    }
  ],
  // Pix4D, also written by Parrot and others
  ['http://pix4d.com/camera/1.0', { prefix: 'Camera', properties: new Set(ANGLES) }],
  ['http://ns.adobe.com/exif/1.0', { prefix: 'exif', properties: new Set(['GPSImgDirection', 'GPSImgDirectionRef']) }]
]);
const NAMESPACE = /\sxmlns:([\w.-]{1,40})\s*=\s*["']([^"']{1,200})["']/g;
// a property, as an attribute or an element. Its value: numbers, rationals and words, nothing to escape
const PROPERTY =
  /(?:\s([\w.-]{1,40}):(\w{1,40})\s*=\s*["']\s*([\w.+/-]{1,40})\s*["']|<([\w.-]{1,40}):(\w{1,40})>\s*([\w.+/-]{1,40})\s*<\/)/g;

/** An XMP packet with the framing of a photo only, or undefined when its XMP does not tell it. */
export const viewXmp = (xmp: string): string | undefined => {
  // the files choose their prefixes
  const bound = new Map<string, string>();
  for (const [, prefix = '', uri = ''] of xmp.matchAll(NAMESPACE)) {
    bound.set(prefix, uri.replace(/\/$/, ''));
  }
  const properties = new Map<string, string>();
  const namespaces = new Map<string, string>();
  for (const match of xmp.matchAll(PROPERTY)) {
    const [prefix = '', name = '', value = ''] = match[1] ? match.slice(1, 4) : match.slice(4, 7);
    const uri = bound.get(prefix) ?? '';
    const namespace = NAMESPACES.get(uri);
    if (namespace?.properties.has(name) && !properties.has(`${namespace.prefix}:${name}`)) {
      properties.set(`${namespace.prefix}:${name}`, value);
      namespaces.set(namespace.prefix, `${uri}/`);
    }
  }
  if (!properties.size) {
    return undefined;
  }
  const attributes = [
    ...[...namespaces].map(([prefix, uri]) => ` xmlns:${prefix}="${uri}"`),
    ...[...properties].map(([name, value]) => ` ${name}="${value}"`)
  ];
  return (
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    `<rdf:Description rdf:about=""${attributes.join('')}/></rdf:RDF></x:xmpmeta>`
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
