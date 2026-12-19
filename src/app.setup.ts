import type { INestApplication } from '@nestjs/common';
import helmet from 'helmet';

/** Shared app configuration for main.ts and the e2e tests. */
export function setupApp(app: INestApplication) {
  app.use(helmet());
  const origins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  app.enableCors({ origin: origins.length ? origins : false, credentials: true });
  app.enableShutdownHooks();
}
