import { describe, expect, test } from 'vitest';

import { parseEnv, weakSecret } from '../../../src/config.js';

const local = { STORAGE_BACKEND: 'local', INCOMING_FOLDER: '/in', ACTIVE_FOLDER: '/act', API_SECRET_KEY: 'secret' };

describe('configuration', () => {
  test('defaults', () => {
    const config = parseEnv(local);
    expect(config).toMatchObject({
      SERVICE_PORT: 8080,
      METRICS_PORT: 8081,
      METRICS_PATH: '/metrics',
      DISABLE_PROMETHEUS_METRICS: false,
      MAX_UPLOAD_SIZE: 20 * 1024 * 1024,
      MAX_IMAGE_PIXELS: 100_000_000,
      MAX_HEIC_PIXELS: 50_000_000,
      IMAGE_TIMEOUT: 40,
      UPLOAD_RATE_LIMIT: 100,
      AUTH_FAILURE_RATE_LIMIT: 10,
      TRUST_PROXY: 'loopback, uniquelocal',
      CACHE_CONTROL: 'public, max-age=3600',
      GENERATE_WEBP: false,
      ORIGINAL_AVIF: true,
      ORIGINAL_AVIF_HDR: true,
      ALLOWED_ORIGINS: ['*'],
      THUMBNAILS_PUBLISH_DELAY: 20000,
      JPEG_QUALITY: 82,
      AVIF_QUALITY: 55,
      ORIGINAL_AVIF_QUALITY: 75,
      ORIGINAL_AVIF_HDR_QUALITY: 80,
      WEBP_QUALITY: 80,
      AVIF_EFFORT: 3,
      INCOMING_CLEANUP: 'auto',
      INCOMING_MAX_AGE_HOURS: 24,
      INCOMING_CLEANUP_INTERVAL_MINUTES: 60,
      INCOMING_CLEANUP_DRY_RUN: false,
      STORAGE: { STORAGE_BACKEND: 'local', INCOMING_FOLDER: '/in', ACTIVE_FOLDER: '/act' }
    });
    expect(config.RESIZING_CONFIG.map(({ suffix }) => suffix)).toEqual(['BI', 'MI', 'SI']);
  });

  test('the AVIF originals are on unless a deployment turns them off', () => {
    expect(parseEnv({ ...local, ORIGINAL_AVIF: '', ORIGINAL_AVIF_HDR: '' })).toMatchObject({
      ORIGINAL_AVIF: true,
      ORIGINAL_AVIF_HDR: true
    });
    expect(parseEnv({ ...local, ORIGINAL_AVIF: '0', ORIGINAL_AVIF_HDR: '0' })).toMatchObject({
      ORIGINAL_AVIF: false,
      ORIGINAL_AVIF_HDR: false
    });
  });

  test('an empty variable is an unset one', () => {
    expect(parseEnv({ ...local, SERVICE_PORT: '', GENERATE_WEBP: '' })).toMatchObject({
      SERVICE_PORT: 8080,
      GENERATE_WEBP: false
    });
  });

  test('values', () => {
    const config = parseEnv({
      ...local,
      SERVICE_PORT: '9000',
      GENERATE_WEBP: 'yes',
      AUTO_ORIENT_ORIGINAL: '1',
      ALLOWED_ORIGINS: 'https://www.camptocamp.org, https://www.demov6.camptocamp.org',
      TRUST_PROXY: '1',
      THUMBNAILS_PUBLISH_DELAY: '0',
      RESIZING_CONFIG: '[{"suffix":"XS","width":50,"height":40,"fit":"cover"}]'
    });
    expect(config).toMatchObject({
      SERVICE_PORT: 9000,
      GENERATE_WEBP: true,
      AUTO_ORIENT_ORIGINAL: true,
      ALLOWED_ORIGINS: ['https://www.camptocamp.org', 'https://www.demov6.camptocamp.org'],
      TRUST_PROXY: 1,
      THUMBNAILS_PUBLISH_DELAY: 0,
      // a quality of an older configuration is ignored
      RESIZING_CONFIG: [{ suffix: 'XS', width: 50, height: 40, fit: 'cover' }]
    });
  });

  test('s3 storage', () => {
    const s3 = {
      STORAGE_BACKEND: 's3',
      INCOMING_BUCKET: 'incoming',
      INCOMING_PREFIX: 'EXO',
      ACTIVE_BUCKET: 'active',
      ACTIVE_PREFIX: 'EXO',
      API_SECRET_KEY: 'secret'
    };
    expect(parseEnv(s3).STORAGE).toEqual({ ...s3, API_SECRET_KEY: undefined });
  });

  test.each([
    [{ ...local, API_SECRET_KEY: undefined }, 'API_SECRET_KEY'],
    [{ ...local, STORAGE_BACKEND: 'ftp' }, 'STORAGE_BACKEND'],
    [{ ...local, ACTIVE_FOLDER: undefined }, 'ACTIVE_FOLDER'],
    [{ ...local, STORAGE_BACKEND: 's3' }, 'INCOMING_BUCKET'],
    [{ ...local, SERVICE_PORT: '80a' }, 'SERVICE_PORT'],
    [{ ...local, GENERATE_AVIF: 'maybe' }, 'GENERATE_AVIF'],
    [{ ...local, MAX_UPLOAD_SIZE: '-1' }, 'MAX_UPLOAD_SIZE'],
    [{ ...local, INCOMING_CLEANUP: 'sometimes' }, 'INCOMING_CLEANUP'],
    [{ ...local, AVIF_QUALITY: '0' }, 'AVIF_QUALITY'],
    [{ ...local, ORIGINAL_AVIF_QUALITY: '101' }, 'ORIGINAL_AVIF_QUALITY'],
    [{ ...local, AVIF_EFFORT: '10' }, 'AVIF_EFFORT'],
    [{ ...local, METRICS_PATH: 'metrics' }, 'METRICS_PATH'],
    [{ ...local, RESIZING_CONFIG: '[{' }, 'Invalid JSON'],
    [{ ...local, RESIZING_CONFIG: '[]' }, 'RESIZING_CONFIG'],
    [{ ...local, RESIZING_CONFIG: '[{"suffix":"XS","width":50,"height":40,"fit":"fill"}]' }, 'RESIZING_CONFIG']
  ])('refuses invalid values (%#: %s)', (env, message) => {
    expect(() => parseEnv(env)).toThrow(message);
  });

  test('a short secret is reported, a long one is not', () => {
    expect(weakSecret('secret')).toBe('API_SECRET_KEY is shorter than 32 bytes: use a longer random key');
    expect(weakSecret('x'.repeat(32))).toBeUndefined();
  });
});
