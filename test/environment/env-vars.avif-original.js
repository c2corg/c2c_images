import path from 'node:path';

import './env-vars.js';

process.env['ORIGINAL_AVIF'] = '1';
process.env['ORIGINAL_AVIF_HDR'] = '1';
// a stand-in: the tests do not need libavif (test/helpers/fake-avifenc.sh)
process.env['AVIFENC_PATH'] = path.resolve('test/helpers/fake-avifenc.sh');
