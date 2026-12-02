import { describe, expect, test, vi } from 'vitest';

import type * as config from '../../../src/config.js';
import { openImage, sharp } from '../../../src/image/sharp.js';

vi.mock('../../../src/config.js', async original => ({ ...(await original<typeof config>()), IMAGE_TIMEOUT: 1 }));

describe('openImage', () => {
  test('stops an operation longer than IMAGE_TIMEOUT', async () => {
    // a plain image, quick to decode, slow to blur that much
    const png = await sharp({ create: { width: 4000, height: 4000, channels: 3, background: '#888' } })
      .png()
      .toBuffer();
    const start = Date.now();
    await expect(openImage(png).blur(200).jpeg().toBuffer()).rejects.toThrow(/timeout/);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
