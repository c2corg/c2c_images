import fs from 'node:fs';
import zlib from 'node:zlib';

/*
 * The originals are public: their metadata keeps what photographers want (date, camera, Artist, Copyright), not what
 * tells where they were nor who owns the camera. The position of an image is the one of its document, which its author
 * chooses (the UI reads it from the file before the upload). How the photo was framed is kept, to align it with the
 * relief: focal length and sensor, direction of the camera, its tilt on iPhones. The metadata is edited, the pixels are
 * not re-encoded.
 */

// --- EXIF (TIFF structure)

const GPS_IFD = 0x8825;
const EXIF_IFD = 0x8769;
// tags of the first IFD, of the Exif IFD
const PRIVATE_IFD0_TAGS = new Set([0xc62f]); // CameraSerialNumber (DNG)
const PRIVATE_EXIF_TAGS = new Set([
  0xa430, // CameraOwnerName
  0xa431, // BodySerialNumber
  0xa435, // LensSerialNumber
  0x927c // MakerNote: the serial numbers of the brands, among others (but APPLE_TAGS)
]);
const MAKER_NOTE = 0x927c;

// The entries kept of an IFD whose others are blanked: their tag, type and number of values (another one is not kept)
type KeptTags = ReadonlyMap<number, { type: number; count: number }>;
// the direction of the camera, without its position
const GPS_TAGS: KeptTags = new Map([
  [0x10, { type: 2, count: 2 }], // GPSImgDirectionRef: true or magnetic north
  [0x11, { type: 5, count: 1 }] // GPSImgDirection
]);
// the MakerNote of the iPhones: this header, then a big endian IFD with offsets from the start of the MakerNote
const APPLE_HEADER = Buffer.from('Apple iOS\0\0\x01MM', 'latin1');
const APPLE_TAGS: KeptTags = new Map([
  [0x08, { type: 10, count: 3 }], // AccelerationVector: the pitch and roll of the camera
  // HDRHeadroom and HDRGain: the strength of the HDR gain map, which the decoders ignore without them
  [0x21, { type: 10, count: 1 }],
  [0x30, { type: 10, count: 1 }]
]);

// the size of a value of each TIFF type
const TYPE_SIZES = new Map([
  [1, 1],
  [2, 1],
  [3, 2],
  [4, 4],
  [5, 8],
  [6, 1],
  [7, 1],
  [8, 2],
  [9, 4],
  [10, 8],
  [11, 4],
  [12, 8],
  [13, 4]
]);

// Blanks the GPS IFD of a TIFF structure and its values, but the entries of GPS_TAGS, put first in it
const keepGpsTags = (tiff: Buffer, ifd: number, littleEndian: boolean): void => {
  const uint16 = (offset: number): number => (littleEndian ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const uint32 = (offset: number): number => (littleEndian ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (ifd + 2 > tiff.length) {
    return;
  }
  const count = Math.min(uint16(ifd), Math.floor((tiff.length - ifd - 2) / 12));
  const end = ifd + 2 + count * 12;
  const blanked: [number, number][] = [[ifd, end]];
  // one of each tag: a file can repeat them
  const entries = new Map<number, Buffer>();
  const values: [number, Buffer][] = [];
  for (let entry = ifd + 2; entry < end; entry += 12) {
    const type = uint16(entry + 2);
    const size = (TYPE_SIZES.get(type) ?? 1) * uint32(entry + 4);
    const start = uint32(entry + 8);
    const inEntry = size <= 4;
    if (!inEntry) {
      if (start + size > tiff.length) {
        continue;
      }
      blanked.push([start, start + size]);
    }
    const tag = uint16(entry);
    const expected = GPS_TAGS.get(tag);
    // a value over the IFD would be broken by the entries that move
    if (
      expected?.type === type &&
      expected.count === uint32(entry + 4) &&
      !entries.has(tag) &&
      (inEntry || start >= end || start + size <= ifd)
    ) {
      entries.set(tag, Buffer.from(tiff.subarray(entry, entry + 12)));
      if (!inEntry) {
        values.push([start, Buffer.from(tiff.subarray(start, start + size))]);
      }
    }
  }
  for (const [from, to] of blanked) {
    tiff.fill(0, from, to);
  }
  // an empty IFD is valid
  if (littleEndian) {
    tiff.writeUInt16LE(entries.size, ifd);
  } else {
    tiff.writeUInt16BE(entries.size, ifd);
  }
  [...entries.values()].forEach((entry, index) => tiff.set(entry, ifd + 2 + index * 12));
  for (const [start, value] of values) {
    tiff.set(value, start);
  }
};

// The MakerNote of an iPhone with APPLE_TAGS only, the same size: everything else is blanked, known or not
const keepAppleTags = (note: Buffer): Buffer => {
  const kept = Buffer.alloc(note.length);
  if (note.length < APPLE_HEADER.length + 2 || !note.subarray(0, APPLE_HEADER.length).equals(APPLE_HEADER)) {
    return kept;
  }
  const ifd = APPLE_HEADER.length;
  const count = Math.min(note.readUInt16BE(ifd), Math.floor((note.length - ifd - 2) / 12));
  let entries = 0;
  for (let entry = ifd + 2; entry < ifd + 2 + count * 12; entry += 12) {
    const expected = APPLE_TAGS.get(note.readUInt16BE(entry));
    const start = note.readUInt32BE(entry + 8);
    const size = 8 * (expected?.count ?? 0);
    if (
      expected?.type === note.readUInt16BE(entry + 2) &&
      expected.count === note.readUInt32BE(entry + 4) &&
      start >= ifd + 2 + count * 12 &&
      start + size <= note.length
    ) {
      note.copy(kept, ifd + 2 + entries * 12, entry, entry + 12);
      note.copy(kept, start, start, start + size);
      entries++;
    }
  }
  if (entries) {
    APPLE_HEADER.copy(kept);
    kept.writeUInt16BE(entries, ifd);
  }
  return kept;
};

/**
 * Empties the GPS IFD (but the direction of the camera) and blanks the serial numbers and owner of a TIFF structure (the
 * EXIF of a JPEG or PNG), in place: its size does not change. Tells whether it changed.
 */
export const removePrivateExif = (tiff: Buffer): boolean => {
  if (tiff.length < 8) {
    return false;
  }
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') {
    return false;
  }
  const littleEndian = order === 'II';
  const inside = (start: number, size: number): boolean => start >= 0 && size >= 0 && start + size <= tiff.length;
  const uint16 = (offset: number): number => (littleEndian ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const uint32 = (offset: number): number => (littleEndian ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  const before = Buffer.from(tiff);

  const zero = (start: number, size: number): void => {
    if (inside(start, size)) {
      tiff.fill(0, start, start + size);
    }
  };

  // the entries of an IFD: [offset of the entry, tag]
  const entries = (ifd: number): [number, number][] => {
    if (!inside(ifd, 2)) {
      return [];
    }
    const found: [number, number][] = [];
    const count = uint16(ifd);
    for (let index = 0; index < count && inside(ifd + 2 + index * 12, 12); index++) {
      const entry = ifd + 2 + index * 12;
      found.push([entry, uint16(entry)]);
    }
    return found;
  };

  // the value of an entry, in the entry when it fits in 4 bytes, else at its offset
  const blankValue = (entry: number): void => {
    const size = (TYPE_SIZES.get(uint16(entry + 2)) ?? 1) * uint32(entry + 4);
    if (size <= 4) {
      zero(entry + 8, 4);
    } else {
      zero(uint32(entry + 8), size);
    }
  };

  // each IFD once: a file can point at the same one from thousands of entries
  const seen = new Set<number>();
  const isNew = (offset: number): boolean => !seen.has(offset) && !!seen.add(offset);

  // a photo has one MakerNote: any other is blanked as a whole
  let noteFiltered = false;

  const ifd0 = uint32(4);
  for (const [entry, tag] of entries(ifd0)) {
    if (tag === GPS_IFD) {
      if (isNew(uint32(entry + 8))) {
        keepGpsTags(tiff, uint32(entry + 8), littleEndian);
      }
    } else if (tag === EXIF_IFD && isNew(uint32(entry + 8))) {
      for (const [exifEntry, exifTag] of entries(uint32(entry + 8))) {
        const noteSize = uint32(exifEntry + 4);
        const note = uint32(exifEntry + 8);
        // the count is the size for the types of one byte only (UNDEFINED in the photos): the others are blanked
        const bytes = TYPE_SIZES.get(uint16(exifEntry + 2)) === 1;
        if (exifTag === MAKER_NOTE && !noteFiltered && bytes && noteSize > 4 && inside(note, noteSize)) {
          noteFiltered = true;
          tiff.set(keepAppleTags(tiff.subarray(note, note + noteSize)), note);
        } else if (PRIVATE_EXIF_TAGS.has(exifTag)) {
          blankValue(exifEntry);
        }
      }
    } else if (PRIVATE_IFD0_TAGS.has(tag)) {
      blankValue(entry);
    }
  }
  return !tiff.equals(before);
};

// --- XMP

// the GPS properties of the Exif namespace (but the direction of the camera), the serial numbers and owners of the others, as attributes or elements
const PRIVATE_XMP_PROPERTIES =
  '(?:exif:GPS(?!ImgDirection(?:Ref)?\\b)\\w*|aux:SerialNumber|aux:LensSerialNumber|aux:OwnerName|exifEX:BodySerialNumber|exifEX:LensSerialNumber|exifEX:CameraOwnerName)';
const PRIVATE_XMP_ATTRIBUTE = new RegExp(`\\s${PRIVATE_XMP_PROPERTIES}\\s*=\\s*("[^"]*"|'[^']*')`, 'g');
const PRIVATE_XMP_ELEMENT = new RegExp(`<(${PRIVATE_XMP_PROPERTIES})\\b[^>]*?(?:/>|>[\\s\\S]*?</\\1\\s*>)`, 'g');

/** An XMP packet without the private properties. */
export const removePrivateXmp = (xmp: string): string =>
  xmp.replace(PRIVATE_XMP_ELEMENT, '').replace(PRIVATE_XMP_ATTRIBUTE, '');

// --- JPEG

const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');
const XMP_HEADER = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');

const jpegSegment = (marker: number, data: Buffer): Buffer => {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xff00 | marker);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
};

/** A JPEG without its private metadata, or undefined when it has none. */
export const removePrivateMetadataFromJpeg = (jpeg: Buffer): Buffer | undefined => {
  if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8) {
    return undefined;
  }
  const parts: Buffer[] = [jpeg.subarray(0, 2)];
  let changed = false;
  let offset = 2;
  // the segments before the image data (SOS): the metadata are there
  while (offset + 4 <= jpeg.length && jpeg.readUInt8(offset) === 0xff) {
    const marker = jpeg.readUInt8(offset + 1);
    if (marker === 0xda || marker === 0xd9) {
      break;
    }
    const length = jpeg.readUInt16BE(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > jpeg.length) {
      return undefined;
    }
    const data = jpeg.subarray(offset + 4, end);
    if (marker === 0xe1 && data.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)) {
      const tiff = Buffer.from(data.subarray(EXIF_HEADER.length));
      if (removePrivateExif(tiff)) {
        changed = true;
        parts.push(jpegSegment(marker, Buffer.concat([EXIF_HEADER, tiff])));
        offset = end;
        continue;
      }
    } else if (marker === 0xe1 && data.subarray(0, XMP_HEADER.length).equals(XMP_HEADER)) {
      const xmp = data.toString('utf8', XMP_HEADER.length);
      const kept = removePrivateXmp(xmp);
      if (kept !== xmp) {
        changed = true;
        // padded with spaces to keep its size: the MPF index of an HDR photo gives the position of its gain map
        const bytes = Buffer.from(kept, 'utf8');
        const padding = Buffer.alloc(Math.max(0, data.length - XMP_HEADER.length - bytes.length), 0x20);
        parts.push(jpegSegment(marker, Buffer.concat([XMP_HEADER, bytes, padding])));
        offset = end;
        continue;
      }
    }
    parts.push(jpeg.subarray(offset, end));
    offset = end;
  }
  return changed ? Buffer.concat([...parts, jpeg.subarray(offset)]) : undefined;
};

// --- PNG

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const XMP_KEYWORD = 'XML:com.adobe.xmp';

const pngChunk = (type: string, data: Buffer): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
};

// the XMP of an iTXt chunk: keyword, null, compression flag and method, language tag, null, translated keyword, null
const editXmpChunk = (data: Buffer): Buffer | undefined => {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd < 0 || data.toString('latin1', 0, keywordEnd) !== XMP_KEYWORD) {
    return undefined;
  }
  const compressed = data.readUInt8(keywordEnd + 1) === 1;
  const languageEnd = data.indexOf(0, keywordEnd + 3);
  const translatedEnd = languageEnd < 0 ? -1 : data.indexOf(0, languageEnd + 1);
  if (translatedEnd < 0) {
    return undefined;
  }
  const text = data.subarray(translatedEnd + 1);
  const xmp = (compressed ? zlib.inflateSync(text) : text).toString('utf8');
  const kept = removePrivateXmp(xmp);
  if (kept === xmp) {
    return undefined;
  }
  const keptBytes = Buffer.from(kept, 'utf8');
  return Buffer.concat([data.subarray(0, translatedEnd + 1), compressed ? zlib.deflateSync(keptBytes) : keptBytes]);
};

/** A PNG without its private metadata, or undefined when it has none. */
export const removePrivateMetadataFromPng = (png: Buffer): Buffer | undefined => {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return undefined;
  }
  const parts: Buffer[] = [png.subarray(0, 8)];
  let changed = false;
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > png.length) {
      return undefined;
    }
    const type = png.toString('latin1', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    let edited: Buffer | undefined;
    if (type === 'eXIf') {
      const tiff = Buffer.from(data);
      edited = removePrivateExif(tiff) ? tiff : undefined;
    } else if (type === 'iTXt') {
      edited = editXmpChunk(data);
    }
    if (edited) {
      changed = true;
      parts.push(pngChunk(type, edited));
    } else {
      parts.push(png.subarray(offset, end));
    }
    offset = end;
    if (type === 'IEND') {
      break;
    }
  }
  return changed ? Buffer.concat([...parts, png.subarray(offset)]) : undefined;
};

/** Removes the private metadata of a stored original (JPEG or PNG), in place. Tells whether it changed. */
export const removePrivateMetadata = async (file: string, format: string): Promise<boolean> => {
  if (format !== 'jpg' && format !== 'png') {
    return false;
  }
  const content = await fs.promises.readFile(file);
  const kept = format === 'jpg' ? removePrivateMetadataFromJpeg(content) : removePrivateMetadataFromPng(content);
  if (!kept) {
    return false;
  }
  await fs.promises.writeFile(file, kept);
  return true;
};
