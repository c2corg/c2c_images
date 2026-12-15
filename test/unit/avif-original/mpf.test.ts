import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, describe, expect, test } from 'vitest';

import { normalizeGainMapJpeg, readMpf } from '../../../src/image/mpf.js';
import { ultraHdrJpeg, withImageBeforeGainMap } from '../../helpers/hdr-jpeg.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpf-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const GAIN_MAP_NAMESPACE = 'http://ns.adobe.com/hdr-gain-map/1.0/';
const GAIN_MAP_XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  '<rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" hdrgm:GainMapMax="2"/>' +
  '</rdf:RDF></x:xmpmeta>';

const jpeg = async (width: number, height: number, xmp?: string): Promise<Buffer> => {
  const image = sharp({ create: { width, height, channels: 3, background: '#808080' } });
  return (xmp ? image.withXmp(xmp) : image).jpeg().toBuffer();
};

const write = (name: string, content: Buffer): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
};

describe('normalizeGainMapJpeg', () => {
  test('puts the gain map, third image of the MPF index, second again, and drops the others', async () => {
    const photo = await jpeg(64, 48);
    const gain = await jpeg(16, 12, GAIN_MAP_XMP);
    const decoy = await jpeg(3, 2);
    const canonical = ultraHdrJpeg(photo, gain);
    const file = write('third.jpg', withImageBeforeGainMap(canonical, decoy));
    expect(readMpf(fs.readFileSync(file))?.entries).toHaveLength(3);

    expect(await normalizeGainMapJpeg(file)).toBe(true);

    // as a phone writes it: the photo, then the gain map
    const result = fs.readFileSync(file);
    expect(result.equals(canonical)).toBe(true);
    const mpf = readMpf(result);
    expect(mpf?.entries).toHaveLength(2);
    const [, second] = mpf?.entries ?? [];
    const start = (mpf?.header ?? 0) + (second?.offset ?? 0);
    expect(result.subarray(start).equals(gain)).toBe(true);
    expect((await sharp(result).metadata()).width).toBe(64);
    expect(fs.existsSync(`${file}.mpf`)).toBe(false);
  });

  test('finds the gain map by its XMP, not by its position: a decoy after the photo that has the namespace is not the one', async () => {
    const photo = await jpeg(64, 48);
    const gain = await jpeg(16, 12, GAIN_MAP_XMP);
    const decoy = await jpeg(3, 2, '<x:xmpmeta xmlns:x="adobe:ns:meta/"/>');
    const file = write('xmp.jpg', withImageBeforeGainMap(ultraHdrJpeg(photo, gain), decoy));
    expect(await normalizeGainMapJpeg(file)).toBe(true);
    const mpf = readMpf(fs.readFileSync(file));
    expect(mpf?.entries).toHaveLength(2);
    expect(mpf?.entries[1]?.size).toBe(gain.length);
  });

  test('does not take for the gain map an image that has its namespace outside the XMP', async () => {
    const photo = await jpeg(64, 48);
    const gain = await jpeg(16, 12, GAIN_MAP_XMP);
    // the URI in a comment, where it is not the metadata of a gain map
    const decoy = await jpeg(3, 2);
    const comment = Buffer.from(`hdr: ${GAIN_MAP_NAMESPACE}`, 'latin1');
    const commented = Buffer.concat([
      decoy.subarray(0, 2),
      Buffer.from([0xff, 0xfe, (comment.length + 2) >> 8, (comment.length + 2) & 0xff]),
      comment,
      decoy.subarray(2)
    ]);
    const canonical = ultraHdrJpeg(photo, gain);
    const file = write('comment.jpg', withImageBeforeGainMap(canonical, commented));

    expect(await normalizeGainMapJpeg(file)).toBe(true);
    expect(fs.readFileSync(file).equals(canonical)).toBe(true);
  });

  test('puts in the usual form a photo whose XMP lists itself and its gain map, not one that lists other images', async () => {
    const gain = await jpeg(16, 12, GAIN_MAP_XMP);
    const decoy = await jpeg(3, 2);
    const directory = (...semantics: string[]): string =>
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      '<rdf:Description xmlns:i="http://ns.google.com/photos/1.0/container/item/" xmlns:c="http://ns.google.com/photos/1.0/container/">' +
      `<c:Directory><rdf:Seq>${semantics.map(semantic => `<rdf:li><c:Item i:Semantic="${semantic}"/></rdf:li>`).join('')}</rdf:Seq></c:Directory>` +
      '</rdf:Description></rdf:RDF></x:xmpmeta>';

    const listed = write(
      'listed.jpg',
      withImageBeforeGainMap(ultraHdrJpeg(await jpeg(64, 48, directory('Primary', 'GainMap')), gain), decoy)
    );
    expect(await normalizeGainMapJpeg(listed)).toBe(true);

    const stale = withImageBeforeGainMap(
      ultraHdrJpeg(await jpeg(64, 48, directory('Primary', 'Thumbnail', 'GainMap')), gain),
      decoy
    );
    const file = write('stale.jpg', stale);
    expect(await normalizeGainMapJpeg(file)).toBe(false);
    expect(fs.readFileSync(file).equals(stale)).toBe(true);
  });

  test('does not rewrite an index whose second image starts inside the photo: the photo would be cut', async () => {
    const photo = await jpeg(64, 48);
    const gain = await jpeg(16, 12, GAIN_MAP_XMP);
    const decoy = await jpeg(3, 2);
    const three = withImageBeforeGainMap(ultraHdrJpeg(photo, gain), decoy);
    const mpf = readMpf(three);
    // the offset of the second image, now 100 bytes into the photo
    three.writeUInt32BE(100, (mpf?.entriesAt ?? 0) + 16 + 8);
    const file = write('malformed.jpg', three);

    expect(await normalizeGainMapJpeg(file)).toBe(false);
    expect(fs.readFileSync(file).equals(three)).toBe(true);
  });

  test('leaves a file as it is when it has nothing to normalize', async () => {
    const photo = await jpeg(64, 48);
    const gain = await jpeg(16, 12, GAIN_MAP_XMP);
    const decoy = await jpeg(3, 2);
    const cases: [string, Buffer][] = [
      ['two images', ultraHdrJpeg(photo, gain)],
      ['no MPF index', photo],
      // three images, none of them with the namespace of a gain map
      ['no gain map', withImageBeforeGainMap(ultraHdrJpeg(photo, decoy), decoy)],
      ['not a JPEG', Buffer.from('not an image'.repeat(10))]
    ];
    for (const [name, content] of cases) {
      const file = write(`${name.replace(' ', '-')}.jpg`, content);
      expect(await normalizeGainMapJpeg(file)).toBe(false);
      expect(fs.readFileSync(file).equals(content)).toBe(true);
    }
  });
});
