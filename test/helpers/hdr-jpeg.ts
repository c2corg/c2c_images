import sharp from 'sharp';

import { readMpf, type MpfEntry } from '../../src/image/mpf.js';

const xmpSegment = (description: string): Buffer => {
  const data = Buffer.from(
    'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
      `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${description}</rdf:RDF></x:xmpmeta>`
  );
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
};

const afterStart = (jpeg: Buffer, segment: Buffer): Buffer =>
  Buffer.concat([jpeg.subarray(0, 2), segment, jpeg.subarray(2)]);

const HDRGM = 'xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"';

// a grey level by quadrant (top left, top right, bottom left, bottom right): every rotation and mirror shows
export const QUADRANTS = [40, 100, 160, 220] as const;

const quadrantImage = (width: number, height: number, channels: 1 | 3): ReturnType<typeof sharp> => {
  const pixels = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const level = QUADRANTS.at((y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)) ?? 0;
      pixels.fill(level, (y * width + x) * channels, (y * width + x + 1) * channels);
    }
  }
  return sharp(pixels, { raw: { width, height, channels } });
};

export interface HdrJpegOptions {
  width?: number;
  height?: number;
  orientation?: number;
  /** of the gain map */
  channels?: 1 | 3;
  /** more properties of the XMP of the photo, as attributes */
  xmp?: string;
}

/**
 * An Ultra HDR JPEG as libvips and libavif read it: a photo and its gain map of half its size, both with the same level
 * in each quadrant (as stored, before the EXIF orientation), the XMP of the gain map metadata.
 */
export const hdrJpeg = async ({
  width = 320,
  height = 240,
  orientation = 1,
  channels = 1,
  xmp = ''
}: HdrJpegOptions = {}): Promise<Buffer> => {
  let gainImage = quadrantImage(width / 2, height / 2, channels);
  if (channels === 1) {
    gainImage = gainImage.toColourspace('b-w');
  }
  const gain = afterStart(
    await gainImage.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer(),
    xmpSegment(
      `<rdf:Description ${HDRGM} hdrgm:GainMapMin="0" hdrgm:GainMapMax="2" hdrgm:Gamma="1" ` +
        'hdrgm:OffsetSDR="0.015625" hdrgm:OffsetHDR="0.015625" hdrgm:HDRCapacityMin="0" hdrgm:HDRCapacityMax="2" ' +
        'hdrgm:BaseRenditionIsHDR="False"/>'
    )
  );
  const photo = await quadrantImage(width, height, 3).withMetadata({ orientation }).jpeg({ quality: 95 }).toBuffer();
  const item = (semantic: string, more = ''): string =>
    `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="${semantic}" Item:Mime="image/jpeg"${more}/></rdf:li>`;
  const directory =
    `<rdf:Description ${HDRGM} xmlns:Container="http://ns.google.com/photos/1.0/container/" ` +
    `xmlns:Item="http://ns.google.com/photos/1.0/container/item/" ${xmp}><Container:Directory><rdf:Seq>` +
    `${item('Primary')}${item('GainMap', ` Item:Length="${gain.length}"`)}</rdf:Seq></Container:Directory>` +
    '</rdf:Description>';
  // the MPF index first, then the XMP: a change of the size of the XMP moves the gain map
  return ultraHdrJpeg(afterStart(photo, xmpSegment(directory)), gain);
};

// A JPEG with an HDR gain map (the phones' Ultra HDR) made of three JPEG images: the photo, an image that is not a gain
// map (a thumbnail, a depth map...) and the gain map, which is the third. Other cameras put other images in the MPF
// index: the gain map is not always the second one.

const MPF_ENTRY_SIZE = 16;
const TAG_NUMBER_OF_IMAGES = 0xb001;
const TAG_MP_ENTRY = 0xb002;

/**
 * The same photo with a decoy JPEG between the photo and its gain map: the MPF index lists three images, the gain map is
 * the third and the last of the file. `jpeg` is an Ultra HDR photo as the phones write it (the photo, then its gain map:
 * two images in the MPF index, its MP entries at the end of the segment); `decoy` is any JPEG. The XMP is kept as it is:
 * it does not depend on the position of the images.
 */
export const withImageBeforeGainMap = (jpeg: Buffer, decoy: Buffer): Buffer => {
  const mpf = readMpf(jpeg);
  const [photo, gain] = mpf?.entries ?? [];
  if (!mpf || mpf.entries.length !== 2 || !photo || !gain) {
    throw new Error(`Expected 2 images in the MPF index, found ${mpf?.entries.length ?? 0}.`);
  }
  const entriesEnd = mpf.entriesAt + 2 * MPF_ENTRY_SIZE;
  const segmentEnd = mpf.segment + 2 + jpeg.readUInt16BE(mpf.segment + 2);
  if (entriesEnd !== segmentEnd) {
    throw new Error('The MP entries are not the end of the MPF segment.');
  }
  const gainStart = mpf.header + gain.offset;
  const gainMap = jpeg.subarray(gainStart, gainStart + gain.size);

  // the segment grows by one MP entry: the photo, which ends where its gain map starts, is longer by as much
  const photoBytes = Buffer.concat([
    jpeg.subarray(0, entriesEnd),
    Buffer.alloc(MPF_ENTRY_SIZE),
    jpeg.subarray(entriesEnd, gainStart)
  ]);
  const write = {
    u16: (value: number, position: number): void =>
      mpf.little ? void photoBytes.writeUInt16LE(value, position) : void photoBytes.writeUInt16BE(value, position),
    u32: (value: number, position: number): void =>
      mpf.little ? void photoBytes.writeUInt32LE(value, position) : void photoBytes.writeUInt32BE(value, position)
  };
  photoBytes.writeUInt16BE(photoBytes.readUInt16BE(mpf.segment + 2) + MPF_ENTRY_SIZE, mpf.segment + 2);
  const ifd =
    mpf.header + (mpf.little ? photoBytes.readUInt32LE(mpf.header + 4) : photoBytes.readUInt32BE(mpf.header + 4));
  for (let tag = 0; tag < (mpf.little ? photoBytes.readUInt16LE(ifd) : photoBytes.readUInt16BE(ifd)); tag++) {
    const field = ifd + 2 + tag * 12;
    const id = mpf.little ? photoBytes.readUInt16LE(field) : photoBytes.readUInt16BE(field);
    if (id === TAG_NUMBER_OF_IMAGES) {
      write.u32(3, field + 8);
    } else if (id === TAG_MP_ENTRY) {
      write.u32(3 * MPF_ENTRY_SIZE, field + 4);
    }
  }
  const entries: MpfEntry[] = [
    { ...photo, size: photoBytes.length, offset: 0 },
    { attributes: 0, size: decoy.length, offset: photoBytes.length - mpf.header, dependent1: 0, dependent2: 0 },
    { ...gain, offset: photoBytes.length + decoy.length - mpf.header }
  ];
  entries.forEach((entry, index) => {
    const position = mpf.entriesAt + index * MPF_ENTRY_SIZE;
    write.u32(entry.attributes, position);
    write.u32(entry.size, position + 4);
    write.u32(entry.offset, position + 8);
    write.u16(entry.dependent1, position + 12);
    write.u16(entry.dependent2, position + 14);
  });
  return Buffer.concat([photoBytes, decoy, gainMap]);
};

/**
 * A JPEG in the form of an Ultra HDR photo: `photo`, then `gain` (its gain map), listed by an MPF index (two images, its
 * MP entries at the end of the segment) put after the start of the photo. A decoder takes it for an HDR one only with the
 * gain map metadata in `gain` (hdrJpeg); else only the structure, to test what reads and rewrites it.
 */
export const ultraHdrJpeg = (photo: Buffer, gain: Buffer): Buffer => {
  const tiff = Buffer.alloc(8 + 2 + 3 * 12 + 4 + 2 * MPF_ENTRY_SIZE);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(0x2a, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(3, 8);
  const field = (index: number, id: number, type: number, count: number, value: number | string): void => {
    const at = 10 + index * 12;
    tiff.writeUInt16BE(id, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    if (typeof value === 'string') {
      tiff.write(value, at + 8, 'latin1');
    } else {
      tiff.writeUInt32BE(value, at + 8);
    }
  };
  // version "0100", number of images, MP entries right after the index
  field(0, 0xb000, 7, 4, '0100');
  field(1, TAG_NUMBER_OF_IMAGES, 4, 1, 2);
  field(2, TAG_MP_ENTRY, 7, 2 * MPF_ENTRY_SIZE, 10 + 3 * 12 + 4);
  const segment = Buffer.concat([Buffer.from([0xff, 0xe2, 0, 0]), Buffer.from('MPF\0', 'latin1'), tiff]);
  segment.writeUInt16BE(segment.length - 2, 2);
  const header = 2 + 2 + 2 + 4;
  const photoSize = photo.length + segment.length;
  const entries = 10 + 3 * 12 + 4;
  tiff.writeUInt32BE(0x030000, entries);
  tiff.writeUInt32BE(photoSize, entries + 4);
  tiff.writeUInt32BE(0, entries + 8);
  tiff.writeUInt32BE(0, entries + 16);
  tiff.writeUInt32BE(gain.length, entries + 20);
  tiff.writeUInt32BE(photoSize - header, entries + 24);
  segment.set(tiff, 8);
  return Buffer.concat([photo.subarray(0, 2), segment, photo.subarray(2), gain]);
};

/** The same photo with another EXIF orientation, its tag edited in place. The phones write it, also when upright. */
export const withOrientation = (jpeg: Buffer, orientation: number): Buffer => {
  const copy = Buffer.from(jpeg);
  const tiff = copy.indexOf('Exif\0\0', 0, 'latin1') + 6;
  const little = copy.toString('latin1', tiff, tiff + 2) === 'II';
  const u16 = (at: number): number => (little ? copy.readUInt16LE(at) : copy.readUInt16BE(at));
  const ifd = tiff + (little ? copy.readUInt32LE(tiff + 4) : copy.readUInt32BE(tiff + 4));
  for (let tag = 0; tiff >= 6 && tag < u16(ifd); tag++) {
    const entry = ifd + 2 + tag * 12;
    if (u16(entry) === 0x0112) {
      if (little) {
        copy.writeUInt16LE(orientation, entry + 8);
      } else {
        copy.writeUInt16BE(orientation, entry + 8);
      }
      return copy;
    }
  }
  throw new Error('No EXIF orientation in the photo.');
};
