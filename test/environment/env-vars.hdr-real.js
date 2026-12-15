import './env-vars.js';

process.env['ORIGINAL_AVIF'] = '1';
process.env['ORIGINAL_AVIF_HDR'] = '1';
// the real avifenc and helper, from the environment (AVIFENC_PATH, AVIF_GAINMAP_PATH)
process.env['GENERATE_AVIF'] = '1';
