import fs from 'node:fs';

// The JPEG of an HDR photo (Ultra HDR) is several images in a row, listed by an MPF index (APP2 "MPF" segment, CIPA
// DC-007): the photo, then its gain map. Other cameras add images (a thumbnail, a depth map): the gain map is then
// not always the second one, and libvips and libavif, which look at the second image, see no gain map.

const MPF_ENTRY_SIZE = 16;
const TAG_NUMBER_OF_IMAGES = 0xb001;
const TAG_MP_ENTRY = 0xb002;
// the MPF segment is among the first of the file, before the image data
const HEAD_SIZE = 256 * 1024;
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
// the gain map metadata of ISO 21496-1 (its version only in the photo, the values in the gain map)
const ISO_GAIN_MAP_HEADER = 'urn:iso:std:iso:ts:21496:-1\0';
const GAIN_MAP_NAMESPACE = 'http://ns.adobe.com/hdr-gain-map/1.0/';

export interface MpfEntry {
  attributes: number;
  size: number;
  /** from the TIFF header of the MPF segment; 0 for the first image */
  offset: number;
  dependent1: number;
  dependent2: number;
}

export interface Mpf {
  /** position of the segment marker, and of its TIFF header (the offsets of the images are relative to it) */
  segment: number;
  header: number;
  little: boolean;
  /** position of the MP entries, one per image */
  entriesAt: number;
  entries: MpfEntry[];
}

/** The MPF index of a JPEG (its beginning is enough), or undefined when it has none. */
export const readMpf = (jpeg: Buffer): Mpf | undefined => {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return undefined;
  }
  let at = 2;
  while (at + 4 <= jpeg.length && jpeg[at] === 0xff && jpeg[at + 1] !== 0xda) {
    const length = jpeg.readUInt16BE(at + 2);
    if (jpeg[at + 1] === 0xe2 && jpeg.toString('latin1', at + 4, at + 8) === 'MPF\0') {
      return parseMpf(jpeg, at);
    }
    at += 2 + length;
  }
  return undefined;
};

const parseMpf = (jpeg: Buffer, segment: number): Mpf | undefined => {
  const header = segment + 8;
  const little = jpeg.toString('latin1', header, header + 2) === 'II';
  const u16 = (position: number): number => (little ? jpeg.readUInt16LE(position) : jpeg.readUInt16BE(position));
  const u32 = (position: number): number => (little ? jpeg.readUInt32LE(position) : jpeg.readUInt32BE(position));
  try {
    const ifd = header + u32(header + 4);
    let entriesAt = -1;
    let count = 0;
    for (let tag = 0; tag < u16(ifd); tag++) {
      const field = ifd + 2 + tag * 12;
      if (u16(field) === TAG_NUMBER_OF_IMAGES) {
        count = u32(field + 8);
      } else if (u16(field) === TAG_MP_ENTRY) {
        entriesAt = header + u32(field + 8);
      }
    }
    if (entriesAt < 0 || count < 1 || entriesAt + count * MPF_ENTRY_SIZE > jpeg.length) {
      return undefined;
    }
    const entries = Array.from({ length: count }, (_, index): MpfEntry => {
      const position = entriesAt + index * MPF_ENTRY_SIZE;
      return {
        attributes: u32(position),
        size: u32(position + 4),
        offset: u32(position + 8),
        dependent1: u16(position + 12),
        dependent2: u16(position + 14)
      };
    });
    return { segment, header, little, entriesAt, entries };
  } catch {
    // a segment cut short
    return undefined;
  }
};

// The XMP of an image (its APP1 segments of XMP, before the image data): the namespace of the gain map in the EXIF or in a
// comment of another image is not the gain map metadata. Empty when the segments cannot be read.
export const readXmp = (jpeg: Buffer, from: number, end: number): string => {
  let xmp = '';
  let at = from + 2;
  while (at + 4 <= end && jpeg[at] === 0xff && jpeg[at + 1] !== 0xda) {
    const length = jpeg.readUInt16BE(at + 2);
    if (jpeg[at + 1] === 0xe1 && jpeg.toString('latin1', at + 4, at + 4 + XMP_HEADER.length) === XMP_HEADER) {
      xmp += jpeg.toString('utf8', at + 4 + XMP_HEADER.length, Math.min(end, at + 2 + length));
    }
    at += 2 + length;
  }
  return xmp;
};

// the items (Container:Directory) the XMP of a photo lists: the photo and its gain map when it is written for two images
const countItems = (xmp: string): number => (xmp.match(/[<\s]\w+:Semantic\b/g) ?? []).length;

/**
 * Puts the JPEG of an HDR photo with more than two images in its MPF index in the form the decoders expect: the photo,
 * then its gain map, which is the image after the first one whose XMP has the gain map namespace (the other images are
 * dropped). Done in place, without decoding. Tells whether it changed the file: false for a file without MPF index, with
 * two images or less, without gain map or with an index it cannot rewrite.
 */
export const normalizeGainMapJpeg = async (file: string): Promise<boolean> => {
  const handle = await fs.promises.open(file, 'r');
  let head: Buffer;
  try {
    head = Buffer.alloc(HEAD_SIZE);
    const { bytesRead } = await handle.read(head, 0, HEAD_SIZE, 0);
    head = head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  const mpf = readMpf(head);
  if (!mpf || mpf.entries.length < 3) {
    return false;
  }

  const jpeg = await fs.promises.readFile(file);
  const count = mpf.entries.length;
  const segmentEnd = mpf.segment + 2 + jpeg.readUInt16BE(mpf.segment + 2);
  const start = (entry: MpfEntry): number => mpf.header + entry.offset;
  const [photo, second] = mpf.entries as [MpfEntry, MpfEntry];
  const gain = mpf.entries.slice(1).find(entry => {
    const at = start(entry);
    return (
      at + entry.size <= jpeg.length &&
      jpeg[at] === 0xff &&
      jpeg[at + 1] === 0xd8 &&
      readXmp(jpeg, at, at + entry.size).includes(GAIN_MAP_NAMESPACE)
    );
  });
  // Not rewritten, to leave the file as it is (the others are dropped, the upload would lose data):
  // - the entries are not the end of the segment, or the second image starts inside the photo or after the file;
  // - the XMP of the photo lists more than its gain map and itself (Container:Directory): it would point at images that
  //   are gone, for the readers that follow it.
  if (
    !gain ||
    mpf.entriesAt + count * MPF_ENTRY_SIZE !== segmentEnd ||
    start(second) < Math.max(photo.size, segmentEnd) ||
    start(second) > jpeg.length ||
    countItems(readXmp(jpeg, 0, start(second))) > 2
  ) {
    return false;
  }

  // the photo, without the MP entries of the other images
  const kept = mpf.entriesAt + 2 * MPF_ENTRY_SIZE;
  const rewritten = Buffer.concat([jpeg.subarray(0, kept), jpeg.subarray(segmentEnd, start(second))]);
  const write16 = (value: number, position: number): void =>
    mpf.little ? void rewritten.writeUInt16LE(value, position) : void rewritten.writeUInt16BE(value, position);
  const write32 = (value: number, position: number): void =>
    mpf.little ? void rewritten.writeUInt32LE(value, position) : void rewritten.writeUInt32BE(value, position);
  rewritten.writeUInt16BE(rewritten.readUInt16BE(mpf.segment + 2) - (count - 2) * MPF_ENTRY_SIZE, mpf.segment + 2);
  const ifd =
    mpf.header + (mpf.little ? rewritten.readUInt32LE(mpf.header + 4) : rewritten.readUInt32BE(mpf.header + 4));
  for (let tag = 0; tag < (mpf.little ? rewritten.readUInt16LE(ifd) : rewritten.readUInt16BE(ifd)); tag++) {
    const field = ifd + 2 + tag * 12;
    const id = mpf.little ? rewritten.readUInt16LE(field) : rewritten.readUInt16BE(field);
    if (id === TAG_NUMBER_OF_IMAGES) {
      write32(2, field + 8);
    } else if (id === TAG_MP_ENTRY) {
      write32(2 * MPF_ENTRY_SIZE, field + 4);
    }
  }
  const entries: MpfEntry[] = [
    { ...photo, size: rewritten.length, offset: 0 },
    { ...gain, offset: rewritten.length - mpf.header }
  ];
  entries.forEach((entry, index) => {
    const position = mpf.entriesAt + index * MPF_ENTRY_SIZE;
    write32(entry.attributes, position);
    write32(entry.size, position + 4);
    write32(entry.offset, position + 8);
    write16(entry.dependent1, position + 12);
    write16(entry.dependent2, position + 14);
  });

  const normalized = `${file}.mpf`;
  try {
    await fs.promises.writeFile(
      normalized,
      Buffer.concat([rewritten, jpeg.subarray(start(gain), start(gain) + gain.size)])
    );
    await fs.promises.rename(normalized, file);
  } finally {
    await fs.promises.rm(normalized, { force: true });
  }
  return true;
};

// --- writing a JPEG with a gain map

/** A segment of a JPEG before its image data: its marker, and the whole of it (marker and length included). */
export interface JpegSegment {
  marker: number;
  bytes: Buffer;
}

/** The segments of a JPEG before its image data, and where they end. */
export const readSegments = (jpeg: Buffer): { segments: JpegSegment[]; end: number } => {
  const segments: JpegSegment[] = [];
  let at = 2;
  // APPn (0xe0 to 0xef) and the comments: the metadata, before the tables of the image
  while (at + 4 <= jpeg.length && jpeg.readUInt8(at) === 0xff) {
    const marker = jpeg.readUInt8(at + 1);
    const end = at + 2 + jpeg.readUInt16BE(at + 2);
    if ((marker < 0xe0 || marker > 0xef) && marker !== 0xfe) {
      break;
    }
    if (end > jpeg.length) {
      throw new Error('JPEG segment cut short.');
    }
    segments.push({ marker, bytes: jpeg.subarray(at, end) });
    at = end;
  }
  return { segments, end: at };
};

const hasHeader = ({ marker, bytes }: JpegSegment, expected: number, header: string): boolean =>
  marker === expected && bytes.toString('latin1', 4, 4 + header.length) === header;

export const isXmpSegment = (segment: JpegSegment): boolean => hasHeader(segment, 0xe1, XMP_HEADER);
export const isIsoGainMapSegment = (segment: JpegSegment): boolean => hasHeader(segment, 0xe2, ISO_GAIN_MAP_HEADER);
export const isMpfSegment = (segment: JpegSegment): boolean => hasHeader(segment, 0xe2, 'MPF\0');

// The XMP of a photo tells the length of its gain map (Container:Directory, attributes of the item of the gain map)
export const withGainMapLength = (segment: JpegSegment, length: number): JpegSegment => {
  const xmp = segment.bytes.toString('utf8', 4);
  const updated = xmp.replace(/<[^<>]*:Semantic\s*=\s*["']GainMap["'][^<>]*>/g, item =>
    item.replace(/(:Length\s*=\s*["'])\d+/, `$1${length}`)
  );
  if (updated === xmp) {
    return segment;
  }
  const data = Buffer.from(updated, 'utf8');
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return { marker: segment.marker, bytes: Buffer.concat([header, data]) };
};

/**
 * The JPEG of an HDR photo: `segments` and the image data of the photo (from `end`), an MPF index of two images, then
 * the gain map (a whole JPEG). The index is the last segment: the ones before it can change size without breaking it.
 */
export const joinGainMap = (segments: JpegSegment[], imageData: Buffer, gain: Buffer): Buffer => {
  // big endian TIFF: an IFD of 3 entries (version, number of images, MP entries), no next one, then the 2 MP entries
  const entriesAt = 8 + 2 + 3 * 12 + 4;
  const tiff = Buffer.alloc(entriesAt + 2 * MPF_ENTRY_SIZE);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(0x2a, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(3, 8);
  const field = (index: number, id: number, type: number, count: number, value: number): void => {
    const at = 10 + index * 12;
    tiff.writeUInt16BE(id, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(value, at + 8);
  };
  field(0, 0xb000, 7, 4, Buffer.from('0100', 'latin1').readUInt32BE(0));
  field(1, TAG_NUMBER_OF_IMAGES, 4, 1, 2);
  field(2, TAG_MP_ENTRY, 7, 2 * MPF_ENTRY_SIZE, entriesAt);

  const before = Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments.map(({ bytes }) => bytes)]);
  const mpfHeader = Buffer.from([0xff, 0xe2, 0, 0, ...Buffer.from('MPF\0', 'latin1')]);
  mpfHeader.writeUInt16BE(mpfHeader.length - 2 + tiff.length, 2);
  const photoSize = before.length + mpfHeader.length + tiff.length + imageData.length;
  // the attributes: the primary image, then an image of no special type; the offsets are from the TIFF header
  tiff.writeUInt32BE(0x030000, entriesAt);
  tiff.writeUInt32BE(photoSize, entriesAt + 4);
  tiff.writeUInt32BE(gain.length, entriesAt + MPF_ENTRY_SIZE + 4);
  tiff.writeUInt32BE(photoSize - before.length - mpfHeader.length, entriesAt + MPF_ENTRY_SIZE + 8);
  return Buffer.concat([before, mpfHeader, tiff, imageData, gain]);
};
