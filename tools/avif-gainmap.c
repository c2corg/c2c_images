// Helper of c2c_images for the HDR photos (c2corg/c2c_images#1264), on libavif's API and its apps/shared readers.
//
//   avif-gainmap compose SOURCE BASE.png GAINMAP.png OUTPUT.avif QUALITY GAINMAP_QUALITY SPEED
//     Writes an AVIF with a gain map. The gain-map metadata (headrooms, min, max, gamma, offsets) comes from SOURCE, an
//     AVIF or a JPEG with a gain map. The images come from sharp, resized and oriented as needed: BASE.png (with its
//     EXIF, XMP and ICC profile, kept as they are) and GAINMAP.png (grey or RGB).
//   avif-gainmap extract SOURCE.avif GAINMAP.png
//     Writes the gain map of an AVIF as a PNG, and reports its channel count and matrix on the standard output.
//     Exit code 3: the AVIF has a rotation or a mirror, which the gain map would not follow.
//   avif-gainmap cicp SOURCE.avif
//     Prints the colour primaries, transfer characteristics, matrix coefficients and "1" if full range, of an AVIF.
//
// Exit code 1: failure; 2: usage.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "avif/avif.h"
#include "avifjpeg.h"
#include "avifpng.h"

#define SIZE_LIMIT (1u << 26)
#define THREADS 2

static int isAvif(const char * path)
{
    const char * dot = strrchr(path, '.');
    return dot && strcmp(dot, ".avif") == 0;
}

// PNG colour type of the IHDR chunk: 0 grey, 2 RGB, 3 palette, 4 grey + alpha, 6 RGBA; -1 if not a PNG
static int pngColorType(const char * path)
{
    unsigned char header[26];
    FILE * f = fopen(path, "rb");
    if (!f) {
        return -1;
    }
    size_t n = fread(header, 1, sizeof(header), f);
    fclose(f);
    return n == sizeof(header) && memcmp(header + 1, "PNG", 3) == 0 ? header[25] : -1;
}

// The image of SOURCE with its gain map metadata (the gain map image is not needed)
static avifImage * readSource(const char * path)
{
    avifImage * image = avifImageCreateEmpty();
    if (!image) {
        return NULL;
    }
    if (isAvif(path)) {
        avifDecoder * decoder = avifDecoderCreate();
        if (!decoder) {
            avifImageDestroy(image);
            return NULL;
        }
        decoder->imageSizeLimit = SIZE_LIMIT;
        decoder->imageContentToDecode = AVIF_IMAGE_CONTENT_NONE;
        avifBool ok = avifDecoderSetIOFile(decoder, path) == AVIF_RESULT_OK && avifDecoderParse(decoder) == AVIF_RESULT_OK &&
                      avifImageCopy(image, decoder->image, AVIF_PLANES_ALL) == AVIF_RESULT_OK;
        avifDecoderDestroy(decoder);
        if (!ok) {
            avifImageDestroy(image);
            return NULL;
        }
    } else {
        // Match avifenc: the JPEG reader derives the alternate matrix and ICC from the base.
        image->matrixCoefficients = AVIF_MATRIX_COEFFICIENTS_BT601;
        // The EXIF is read: the headroom of the gain map of an iPhone is in its MakerNote, without it libavif drops the gain
        // map. It is not written: only the gain map of this image is used (compose).
        if (!avifJPEGRead(path, image, AVIF_PIXEL_FORMAT_YUV420, 8, AVIF_CHROMA_DOWNSAMPLING_AUTOMATIC, AVIF_FALSE, AVIF_FALSE,
                         AVIF_TRUE, AVIF_FALSE, SIZE_LIMIT)) {
            avifImageDestroy(image);
            return NULL;
        }
    }
    return image;
}

static int compose(char ** argv)
{
    int quality = atoi(argv[4]), gainMapQuality = atoi(argv[5]), speed = atoi(argv[6]);
    int status = 1;
    avifImage * source = readSource(argv[0]);
    avifImage * base = avifImageCreateEmpty();
    avifImage * gainMapImage = avifImageCreateEmpty();
    avifEncoder * encoder = NULL;
    avifRWData output = AVIF_DATA_EMPTY;
    if (!source || !base || !gainMapImage || !source->gainMap) {
        goto end;
    }
    // EXIF, XMP and ICC profile of the PNG written by sharp: upright, as stored
    base->colorPrimaries = source->colorPrimaries;
    base->transferCharacteristics = source->transferCharacteristics;
    base->matrixCoefficients = AVIF_MATRIX_COEFFICIENTS_BT601;
    if (!avifPNGRead(argv[1], base, AVIF_PIXEL_FORMAT_YUV420, 8, AVIF_CHROMA_DOWNSAMPLING_AUTOMATIC, AVIF_FALSE, AVIF_FALSE,
                     AVIF_FALSE, SIZE_LIMIT, NULL)) {
        goto end;
    }
    int colorType = pngColorType(argv[2]);
    if (colorType == 0 || colorType == 4) {
        gainMapImage->yuvFormat = AVIF_PIXEL_FORMAT_YUV400;
    } else if (colorType == 2 || colorType == 6) {
        gainMapImage->yuvFormat = AVIF_PIXEL_FORMAT_YUV444;
    } else {
        goto end;
    }
    // Match avifenc's JPEG gain maps: Apple's HDR decoder can interpret identity-coded GBR planes as BT.601 YUV.
    gainMapImage->matrixCoefficients = AVIF_MATRIX_COEFFICIENTS_BT601;
    gainMapImage->yuvRange = AVIF_RANGE_FULL;
    if (!avifPNGRead(argv[2], gainMapImage, gainMapImage->yuvFormat, 8, AVIF_CHROMA_DOWNSAMPLING_AUTOMATIC, AVIF_TRUE, AVIF_TRUE,
                     AVIF_TRUE, SIZE_LIMIT, NULL)) {
        goto end;
    }
    // the metadata of the source, the gain map pixels of sharp
    base->gainMap = source->gainMap;
    source->gainMap = NULL;
    if (base->gainMap->image) {
        avifImageDestroy(base->gainMap->image);
    }
    base->gainMap->image = gainMapImage;
    gainMapImage = NULL;

    encoder = avifEncoderCreate();
    if (!encoder) {
        goto end;
    }
    encoder->quality = quality;
    encoder->qualityGainMap = gainMapQuality;
    encoder->speed = speed;
    encoder->maxThreads = THREADS;
    // As sharp, for the base and the gain map: libavif defaults to ssim before libaom 3.13, which leaves blocks in the
    // smooth areas. Needs libaom 3.12.
    if (avifEncoderSetCodecSpecificOption(encoder, "color:tune", "iq") != AVIF_RESULT_OK) {
        goto end;
    }
    if (avifEncoderWrite(encoder, base, &output) != AVIF_RESULT_OK) {
        goto end;
    }
    FILE * f = fopen(argv[3], "wb");
    if (!f) {
        goto end;
    }
    status = fwrite(output.data, 1, output.size, f) == output.size ? 0 : 1;
    status |= fclose(f) != 0;
end:
    avifRWDataFree(&output);
    if (encoder) {
        avifEncoderDestroy(encoder);
    }
    if (gainMapImage) {
        avifImageDestroy(gainMapImage);
    }
    if (base) {
        avifImageDestroy(base);
    }
    if (source) {
        avifImageDestroy(source);
    }
    return status;
}

static int extract(char ** argv)
{
    int status = 1;
    avifDecoder * decoder = avifDecoderCreate();
    if (!decoder) {
        return 1;
    }
    decoder->imageSizeLimit = SIZE_LIMIT;
    decoder->imageContentToDecode = AVIF_IMAGE_CONTENT_ALL;
    decoder->maxThreads = THREADS;
    if (avifDecoderSetIOFile(decoder, argv[0]) != AVIF_RESULT_OK || avifDecoderParse(decoder) != AVIF_RESULT_OK ||
        avifDecoderNextImage(decoder) != AVIF_RESULT_OK) {
        goto end;
    }
    const avifImage * image = decoder->image;
    if (!image->gainMap || !image->gainMap->image) {
        goto end;
    }
    if (image->transformFlags != AVIF_TRANSFORM_NONE) {
        status = 3;
        goto end;
    }
    const avifImage * gainMapImage = image->gainMap->image;
    if (!avifPNGWrite(argv[1], gainMapImage, 8, AVIF_CHROMA_UPSAMPLING_AUTOMATIC, 1)) {
        goto end;
    }
    printf("channels %d matrix %u\n", gainMapImage->yuvFormat == AVIF_PIXEL_FORMAT_YUV400 ? 1 : 3,
           (unsigned)gainMapImage->matrixCoefficients);
    status = 0;
end:
    avifDecoderDestroy(decoder);
    return status;
}

static int cicp(char ** argv)
{
    int status = 1;
    avifDecoder * decoder = avifDecoderCreate();
    if (!decoder) {
        return 1;
    }
    decoder->imageSizeLimit = SIZE_LIMIT;
    decoder->imageContentToDecode = AVIF_IMAGE_CONTENT_NONE;
    if (avifDecoderSetIOFile(decoder, argv[0]) == AVIF_RESULT_OK && avifDecoderParse(decoder) == AVIF_RESULT_OK) {
        const avifImage * image = decoder->image;
        printf("%u %u %u %u\n", (unsigned)image->colorPrimaries, (unsigned)image->transferCharacteristics,
               (unsigned)image->matrixCoefficients, (unsigned)(image->yuvRange == AVIF_RANGE_FULL));
        status = 0;
    }
    avifDecoderDestroy(decoder);
    return status;
}

int main(int argc, char ** argv)
{
    if (argc == 9 && strcmp(argv[1], "compose") == 0) {
        return compose(argv + 2);
    }
    if (argc == 4 && strcmp(argv[1], "extract") == 0) {
        return extract(argv + 2);
    }
    if (argc == 3 && strcmp(argv[1], "cicp") == 0) {
        return cicp(argv + 2);
    }
    fprintf(stderr, "usage: avif-gainmap compose SOURCE BASE.png GAINMAP.png OUTPUT.avif QUALITY GAINMAP_QUALITY SPEED\n"
                    "       avif-gainmap extract SOURCE.avif GAINMAP.png\n"
                    "       avif-gainmap cicp SOURCE.avif\n");
    return 2;
}
