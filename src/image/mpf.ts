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
const readXmp = (jpeg: Buffer, from: number, end: number): string => {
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
