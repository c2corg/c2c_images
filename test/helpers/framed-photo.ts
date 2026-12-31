import sharp from 'sharp';

// The EXIF of a photo of an iPhone, with what tells how it was framed and what is private, written by hand: sharp writes
// no MakerNote.

type Field = [tag: number, type: number, count: number, value: Buffer];

const ascii = (tag: number, text: string): Field => [tag, 2, text.length + 1, Buffer.from(`${text}\0`, 'latin1')];
const short = (tag: number, value: number): Field => {
  const data = Buffer.alloc(2);
  data.writeUInt16BE(value);
  return [tag, 3, 1, data];
};
const rationals = (tag: number, ...values: [number, number][]): Field => {
  const data = Buffer.alloc(values.length * 8);
  values.forEach(([numerator, denominator], index) => {
    data.writeInt32BE(numerator, index * 8);
    data.writeInt32BE(denominator, index * 8 + 4);
  });
  return [tag, 5, values.length, data];
};
const signed = (tag: number, ...values: [number, number][]): Field => {
  const [, , count, data] = rationals(tag, ...values);
  return [tag, 10, count, data];
};

// an IFD at `at` (the offsets of its values are from the same origin), followed by its values
const ifd = (fields: Field[], at: number): Buffer => {
  const head = Buffer.alloc(2 + fields.length * 12 + 4);
  head.writeUInt16BE(fields.length);
  const values: Buffer[] = [];
  let offset = at + head.length;
  fields.forEach(([tag, type, count, data], index) => {
    const entry = 2 + index * 12;
    head.writeUInt16BE(tag, entry);
    head.writeUInt16BE(type, entry + 2);
    head.writeUInt32BE(count, entry + 4);
    if (data.length <= 4) {
      data.copy(head, entry + 8);
    } else {
      head.writeUInt32BE(offset, entry + 8);
      const padded = data.length % 2 ? Buffer.concat([data, Buffer.alloc(1)]) : data;
      values.push(padded);
      offset += padded.length;
    }
  });
  return Buffer.concat([head, ...values]);
};

export const MAKER_NOTE_SECRET = 'PRIVATE-IDENTIFIER';

const APPLE_HEADER = Buffer.from('Apple iOS\0\0\x01MM', 'latin1');
const makerNote = Buffer.concat([
  APPLE_HEADER,
  ifd(
    [
      signed(0x08, [-1, 100], [-98, 100], [17, 100]),
      ascii(0x11, MAKER_NOTE_SECRET),
      signed(0x21, [101, 100]),
      signed(0x30, [2, 100])
    ],
    APPLE_HEADER.length
  )
]);

const long = (tag: number, value: number): Field => {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(value);
  return [tag, 4, 1, data];
};

const tiff = (orientation: number): Buffer => {
  const ifd0 = (exifAt: number, gpsAt: number): Buffer =>
    ifd([ascii(0x010f, 'Apple'), short(0x0112, orientation), long(0x8769, exifAt), long(0x8825, gpsAt)], 8);
  const exifAt = 8 + ifd0(0, 0).length;
  const exif = ifd(
    [
      rationals(0x920a, [686, 100]), // FocalLength
      [0x927c, 7, makerNote.length, makerNote],
      rationals(0xa404, [15, 10]), // DigitalZoomRatio
      short(0xa405, 24), // FocalLengthIn35mmFilm
      ascii(0xa431, 'SN-12345'),
      ascii(0xa434, 'iPhone 14 Pro back camera 6.86mm') // LensModel
    ],
    exifAt
  );
  const gpsAt = exifAt + exif.length;
  const gps = ifd(
    [
      ascii(0x01, 'N'),
      rationals(0x02, [45, 1], [55, 1], [30, 1]),
      ascii(0x03, 'E'),
      rationals(0x04, [6, 1], [52, 1], [6, 1]),
      rationals(0x06, [4808, 1]),
      ascii(0x10, 'T'),
      rationals(0x11, [27750, 100])
    ],
    gpsAt
  );
  return Buffer.concat([Buffer.from('MM\0\x2a\0\0\0\x08', 'latin1'), ifd0(exifAt, gpsAt), exif, gps]);
};

const segment = (data: Buffer): Buffer => {
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
};

/** A JPEG without metadata, with the EXIF of an iPhone (and an XMP packet). */
export const framedPhoto = async (
  image: Buffer,
  { orientation = 1, xmp }: { orientation?: number; xmp?: string } = {}
): Promise<Buffer> => {
  const jpeg = await sharp(image).jpeg({ quality: 97 }).toBuffer();
  return Buffer.concat([
    jpeg.subarray(0, 2),
    segment(Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff(orientation)])),
    ...(xmp ? [segment(Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xmp}`))] : []),
    jpeg.subarray(2)
  ]);
};

/** The fields of that EXIF in a stored image, those of the MakerNote read as libavif does. */
export const readFraming = async (file: string | Buffer): Promise<Record<string, unknown>> => {
  const { exif } = await sharp(file).metadata();
  if (!exif) {
    return {};
  }
  const start = Math.max(exif.indexOf('MM\0*', 0, 'latin1'), exif.indexOf('II*\0', 0, 'latin1'));
  const data = exif.subarray(start);
  const { default: exifr } = await import('exifr');
  const tags = (await exifr.parse(data, {
    gps: true,
    makerNote: true,
    translateKeys: true,
    translateValues: false,
    reviveValues: false
  })) as Record<string, unknown>;
  const raw = tags['makerNote'] ?? tags['MakerNote'];
  const note = raw ? Buffer.from(raw as Uint8Array) : Buffer.alloc(0);
  const apple: Record<number, number[]> = {};
  if (note.subarray(0, APPLE_HEADER.length).equals(APPLE_HEADER)) {
    const at = APPLE_HEADER.length;
    for (let index = 0; index < note.readUInt16BE(at); index++) {
      const entry = at + 2 + index * 12;
      const offset = note.readUInt32BE(entry + 8);
      apple[note.readUInt16BE(entry)] = Array.from(
        { length: note.readUInt32BE(entry + 4) },
        (_, value) => note.readInt32BE(offset + value * 8) / note.readInt32BE(offset + value * 8 + 4)
      );
    }
  }
  return { ...tags, apple };
};
