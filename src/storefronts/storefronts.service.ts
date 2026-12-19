import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { StorefrontInput } from './storefronts.schemas';

@Injectable()
export class StorefrontsService {
  constructor(private readonly prisma: PrismaService) {}

  list() {
    return this.prisma.storefront.findMany({
      include: { domains: true, company: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
    });
  }

  async get(id: string) {
    const sf = await this.prisma.storefront.findUnique({ where: { id }, include: { domains: true } });
    if (!sf) throw new NotFoundException();
    return sf;
  }

  create(input: StorefrontInput) {
    const { domains, theme, settings, ...rest } = input;
    return this.prisma.storefront.create({
      data: {
        ...rest,
        theme: (theme ?? {}) as Prisma.InputJsonValue,
        settings: (settings ?? {}) as Prisma.InputJsonValue,
        domains: domains ? { create: domains } : undefined,
      },
      include: { domains: true },
    });
  }

  async update(id: string, input: Partial<StorefrontInput>) {
    await this.get(id);
    const { domains, theme, settings, ...rest } = input;
    return this.prisma.$transaction(async (tx) => {
      if (domains) {
        await tx.storefrontDomain.deleteMany({ where: { storefrontId: id } });
        await tx.storefrontDomain.createMany({ data: domains.map((d) => ({ ...d, storefrontId: id })) });
      }
      return tx.storefront.update({
        where: { id },
        data: {
          ...rest,
          theme: theme as Prisma.InputJsonValue | undefined,
          settings: settings as Prisma.InputJsonValue | undefined,
        },
        include: { domains: true },
      });
    });
  }

  /** Finds the active storefront serving a hostname (port ignored if no exact match). */
  async resolveByHost(host: string) {
    const hostname = host.toLowerCase();
    const bare = hostname.split(':')[0];
    const domain = await this.prisma.storefrontDomain.findFirst({
      where: { hostname: { in: [hostname, bare] }, storefront: { isActive: true } },
      include: { storefront: true },
    });
    return domain?.storefront ?? null;
  }

  resolveBySlug(slug: string) {
    return this.prisma.storefront.findFirst({ where: { slug, isActive: true } });
  }
}
