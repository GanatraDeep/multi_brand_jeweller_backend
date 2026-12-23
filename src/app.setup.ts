import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import helmet from 'helmet';
import { uploadDir } from './media/media.service';

/** Shared app configuration for main.ts and the e2e tests. */
export function setupApp(app: INestApplication) {
  // Wholesale orders run to thousands of lines, well past Express's 100 kB default.
  (app as NestExpressApplication).useBodyParser('json', { limit: '5mb' });
  // Images are shown by the admin and storefronts on other origins.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  // Uploaded files get unique names, so they can be cached forever.
  app.use('/media', express.static(uploadDir(), { immutable: true, maxAge: '365d', index: false, fallthrough: false }));
  const origins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  app.enableCors({ origin: origins.length ? origins : false, credentials: true });
  app.enableShutdownHooks();
}
