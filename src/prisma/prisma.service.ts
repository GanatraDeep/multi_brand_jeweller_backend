import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor() {
    super({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
      // Orders run to 2,000 and more lines, each with its own stock movement; the default limit is 5 seconds.
      transactionOptions: { maxWait: 10_000, timeout: 120_000 },
    });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
