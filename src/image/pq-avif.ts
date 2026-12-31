import fs from 'node:fs';

import type { Sharp } from 'sharp';

import { AVIF_GAINMAP_PATH, AVIF_QUALITY, AVIFENC_PATH } from '../config.js';

import { AVIF_SPEED, AVIFENC_TUNE } from './gainmap.js';
import { runNativeTool } from './native-tool.js';

export interface Cicp {
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
}

// transfer characteristics of the HDR AVIF without a gain map: PQ (SMPTE ST 2084) and HLG (ARIB STD-B67)
const HDR_TRANSFERS = new Set([16, 18]);

/** The colour primaries, transfer characteristics and matrix of an AVIF, as its file declares them (libvips ignores them). */
export const avifCicp = async (file: string): Promise<Cicp> => {
  const [primaries, transfer, matrix, fullRange] = (
    await runNativeTool(AVIF_GAINMAP_PATH, ['cicp', file], { queued: false })
  )
    .trim()
    .split(' ')
    .map(Number);
  if ([primaries, transfer, matrix, fullRange].some(value => value === undefined || Number.isNaN(value))) {
    throw new Error('CICP of the AVIF not found.');
  }
  return { primaries: primaries ?? 2, transfer: transfer ?? 2, matrix: matrix ?? 2, fullRange: fullRange === 1 };
};

export const isHdrCicp = ({ transfer }: Cicp): boolean => HDR_TRANSFERS.has(transfer);

/**
 * Writes an image of an HDR AVIF (PQ or HLG, without a gain map) as an AVIF with the same CICP: sharp decodes it as it is
 * (16 bits, the values of the file) but always writes its AVIF as sRGB, which shows the PQ or HLG values as an SDR image.
 * The resized image goes to avifenc as a 16-bit PNG, which reads it as the colour space it is told.
 */
export const encodeHdrRendition = async (image: Sharp, cicp: Cicp, output: string): Promise<void> => {
  const png = `${output}.hdr.png`;
  try {
    await image.toColourspace('rgb16').png({ compressionLevel: 0 }).toFile(png);
    await runNativeTool(AVIFENC_PATH, [
      '--ignore-icc',
      '--ignore-exif',
      '--ignore-xmp',
      '--cicp',
      `${cicp.primaries}/${cicp.transfer}/${cicp.matrix}`,
      '--range',
      cicp.fullRange ? 'full' : 'limited',
      '-d',
      '10',
      '-y',
      // libavif turns the identity matrix into BT.601 unless the planes are not subsampled
      cicp.matrix === 0 ? '444' : '420',
      '-q',
      String(AVIF_QUALITY),
      '-s',
      String(AVIF_SPEED),
      '-j',
      '2',
      // made for YCbCr: libavif does not use it with the identity matrix either
      ...(cicp.matrix === 0 ? [] : AVIFENC_TUNE),
      png,
      output
    ]);
  } finally {
    await fs.promises.rm(png, { force: true });
  }
};
