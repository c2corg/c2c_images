import type * as SharpModule from '../../src/image/sharp.js';

// For vi.mock of src/image/sharp.js: every image the code opens has an HDR gain map, as a JPEG of the tests cannot carry
// one. The gain map is a real (small) JPEG, as the code resizes it before the helper (a stand-in) writes the AVIF.
export const withGainMap = async (importOriginal: () => Promise<unknown>): Promise<typeof SharpModule> => {
  const module = (await importOriginal()) as typeof SharpModule;
  const { default: sharpModule } = await import('sharp');
  const gainMap = await sharpModule({ create: { width: 120, height: 80, channels: 3, background: '#808080' } })
    .greyscale()
    .jpeg()
    .toBuffer();
  return {
    ...module,
    openImage: (
      file: string | Buffer,
      options?: Parameters<typeof module.openImage>[1]
    ): ReturnType<typeof module.openImage> => {
      const image = module.openImage(file, options);
      const metadata = image.metadata.bind(image) as () => Promise<Awaited<ReturnType<typeof image.metadata>>>;
      (image as { metadata: unknown }).metadata = async (): Promise<object> => ({
        ...(await metadata()),
        gainMap: { image: gainMap }
      });
      return image;
    }
  };
};
