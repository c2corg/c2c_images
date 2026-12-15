import os from 'node:os';

process.env['NODE_ENV'] = 'development';
process.env['STORAGE_BACKEND'] = 'local';
process.env['INCOMING_FOLDER'] = `${os.tmpdir()}/images/incoming`;
process.env['ACTIVE_FOLDER'] = `${os.tmpdir()}/images/active`;
process.env['API_SECRET_KEY'] = 'my secret';
process.env['AUTO_ORIENT_ORIGINAL'] = '1';
process.env['ALLOWED_ORIGINS'] = 'http://test.com';
// on in production: the tests of the other formats expect the JPEG as before, the AVIF ones set them (env-vars.avif-original.js)
process.env['ORIGINAL_AVIF'] = '0';
process.env['ORIGINAL_AVIF_HDR'] = '0';
