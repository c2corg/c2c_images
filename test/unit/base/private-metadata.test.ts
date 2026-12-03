import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, describe, expect, test } from 'vitest';

import { removePrivateMetadata, removePrivateXmp } from '../../../src/image/private-metadata.js';
import { readTags } from '../../helpers/image.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-metadata-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
 xmlns:dc="http://purl.org/dc/elements/1.1/" exif:GPSLatitude="45,55.5N" aux:SerialNumber="SN-12345">
<exif:GPSLongitude>6,52.1E</exif:GPSLongitude>
<dc:creator><rdf:Seq><rdf:li>A photographer</rdf:li></rdf:Seq></dc:creator>
</rdf:Description></rdf:RDF></x:xmpmeta>`;

// a photo with the metadata of a camera: position, serial number, owner, and what photographers keep
const photo = async (name: string, format: 'jpeg' | 'png'): Promise<string> => {
  const file = path.join(dir, name);
  const image = sharp({ create: { width: 64, height: 48, channels: 3, background: '#c86432' } })
    .withExif({
      IFD0: { Make: 'Camera maker', Model: 'Camera X', Artist: 'A photographer', Copyright: 'CC-by-sa' },
      IFD2: { DateTimeOriginal: '2026:07:14 10:20:30', BodySerialNumber: 'SN-12345', CameraOwnerName: 'An owner' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '45/1 55/1 30/1',
        GPSLongitudeRef: 'E',
        GPSLongitude: '6/1 52/1 6/1'
      }
    })
    .withXmp(XMP);
  await (format === 'jpeg' ? image.jpeg() : image.png()).toFile(file);
  return file;
};

// the bytes of the image data of a JPEG: from its first SOS marker
const jpegImageData = (file: string): Buffer => {
  const content = fs.readFileSync(file);
  return content.subarray(content.indexOf(Buffer.from([0xff, 0xda])));
};

describe('removePrivateMetadata', () => {
  test.each(['jpeg', 'png'] as const)('keeps no position, serial number nor owner in a %s', async format => {
    const file = await photo(`photo.${format}`, format);
    const before = await readTags(fs.readFileSync(file));
    expect(before.latitude).toBeCloseTo(45.925);
    expect(before.SerialNumber).toBe('SN-12345');
    expect(before.OwnerName).toBe('An owner');

    expect(await removePrivateMetadata(file, format === 'jpeg' ? 'jpg' : 'png')).toBe(true);

    const after = await readTags(fs.readFileSync(file));
    expect(after.latitude).toBeUndefined();
    expect(after.longitude).toBeUndefined();
    expect(after.GPSLatitude).toBeUndefined();
    expect(after.SerialNumber ?? '').toBe('');
    expect(after.OwnerName ?? '').toBe('');
    expect(fs.readFileSync(file).includes('SN-12345')).toBe(false);
    expect(fs.readFileSync(file).includes('An owner')).toBe(false);
    expect(fs.readFileSync(file).includes('GPSLongitude')).toBe(false);
    // what photographers keep
    expect(after).toMatchObject({ Make: 'Camera maker', Model: 'Camera X', Artist: 'A photographer' });
    expect(after.Copyright).toBe('CC-by-sa');
    expect(after.DateTimeOriginal).toEqual(before.DateTimeOriginal);
    expect(fs.readFileSync(file).includes('A photographer')).toBe(true);
    // still an image, the same
    expect(await sharp(file).metadata()).toMatchObject({ width: 64, height: 48 });
  });

  test('does not re-encode a JPEG', async () => {
    const file = await photo('pixels.jpg', 'jpeg');
    const imageData = jpegImageData(file);

    await removePrivateMetadata(file, 'jpg');

    expect(jpegImageData(file).equals(imageData)).toBe(true);
  });

  test('leaves a file without private metadata as it is', async () => {
    const file = path.join(dir, 'plain.jpg');
    await sharp({ create: { width: 8, height: 8, channels: 3, background: '#ffffff' } })
      .withExif({ IFD0: { Artist: 'A photographer' } })
      .jpeg()
      .toFile(file);
    const content = fs.readFileSync(file);

    expect(await removePrivateMetadata(file, 'jpg')).toBe(false);
    expect(fs.readFileSync(file).equals(content)).toBe(true);
  });

  test('leaves the SVG alone', async () => {
    expect(await removePrivateMetadata(path.join(dir, 'none.svg'), 'svg')).toBe(false);
  });
});

describe('removePrivateXmp', () => {
  test('removes the GPS properties and serial numbers, as attributes or elements', () => {
    const kept = removePrivateXmp(XMP);

    expect(kept).not.toMatch(/GPS|SerialNumber|SN-12345/);
    expect(kept).toContain('<dc:creator><rdf:Seq><rdf:li>A photographer</rdf:li></rdf:Seq></dc:creator>');
    expect(kept).toContain('rdf:about=""');
  });
});
