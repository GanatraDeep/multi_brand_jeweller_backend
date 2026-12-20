import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { SuperAdminOnly } from '../common/decorators';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { type CheckoutSettingsInput, checkoutSettingsSchema, readCheckoutSettings, writeCheckoutSettings } from './checkout-settings';
import { defaultHomeSections, defaultPages, designSchema, pageSchema, readDesign, type StoreDesign, type StorePageInput } from './design';

/** Makes sure a brand has a home page and the starter pages. Safe to call on every read. */
export async function ensurePages(prisma: PrismaService, storefrontId: string) {
  if ((await prisma.storePage.count({ where: { storefrontId } })) > 0) return;
  const sf = await prisma.storefront.findUniqueOrThrow({ where: { id: storefrontId } });
  const design = readDesign(sf.theme);
  const pages: StorePageInput[] = [
    {
      title: 'Home',
      slug: 'home',
      sections: defaultHomeSections({ ...sf, tagline: design.tagline }),
      seo: {},
      isPublished: true,
    },
    ...defaultPages(sf),
  ];
  await prisma.storePage.createMany({
    data: pages.map((p) => ({
      storefrontId,
      slug: p.slug,
      title: p.title,
      sections: p.sections as Prisma.InputJsonValue,
      seo: p.seo as Prisma.InputJsonValue,
      isPublished: p.isPublished,
    })),
    skipDuplicates: true,
  });
}

/**
 * A brand's design as the website shows it: when the owner has not set any menus yet, starter menus
 * that point at the shop, the categories, the starter pages and (once there are posts) the blog.
 */
export async function liveDesign(prisma: PrismaService, sf: { id: string; theme: unknown }): Promise<StoreDesign> {
  const design = readDesign(sf.theme);
  if (design.header.menu.length || design.footer.columns.length) return design;
  const [categories, posts] = await Promise.all([
    prisma.category.findMany({
      where: { isActive: true, products: { some: { status: 'ACTIVE', storefronts: { some: { storefrontId: sf.id, isVisible: true } } } } },
      select: { name: true, slug: true },
      orderBy: { name: 'asc' },
    }),
    prisma.blogPost.count({ where: { storefrontId: sf.id, isPublished: true, publishedAt: { lte: new Date() } } }),
  ]);
  return starterMenus(design, categories, posts > 0);
}

/** Starter menus pointing at the shop, the categories and the starter pages. */
export function starterMenus(design: StoreDesign, categories: { name: string; slug: string }[], blog = false): StoreDesign {
  if (design.header.menu.length || design.footer.columns.length) return design;
  return {
    ...design,
    header: {
      ...design.header,
      menu: [
        { label: 'Shop all', url: '/shop', newTab: false, children: [] },
        ...categories.slice(0, 5).map((c) => ({ label: c.name, url: `/shop/${c.slug}`, newTab: false, children: [] })),
        ...(blog ? [{ label: 'Journal', url: '/blog', newTab: false, children: [] }] : []),
        { label: 'About', url: '/pages/about', newTab: false, children: [] },
      ],
    },
    footer: {
      ...design.footer,
      columns: [
        { title: 'Shop', links: categories.slice(0, 6).map((c) => ({ label: c.name, url: `/shop/${c.slug}`, newTab: false })) },
        {
          title: 'Help',
          links: [
            { label: 'Contact us', url: '/pages/contact', newTab: false },
            { label: 'Shipping policy', url: '/pages/shipping-policy', newTab: false },
            { label: 'Returns & refunds', url: '/pages/returns', newTab: false },
          ],
        },
        {
          title: 'Company',
          links: [
            { label: 'About us', url: '/pages/about', newTab: false },
            ...(blog ? [{ label: 'Journal', url: '/blog', newTab: false }] : []),
            { label: 'Privacy policy', url: '/pages/privacy-policy', newTab: false },
            { label: 'Terms & conditions', url: '/pages/terms', newTab: false },
          ],
        },
      ],
    },
  };
}

const pageView = (p: { sections: unknown; seo: unknown } & Record<string, unknown>) => p;

/** The website studio: design (theme, menus, filters, SEO) and pages of one brand. */
@Controller('admin/storefronts/:storefrontId')
export class StudioController {
  constructor(private readonly prisma: PrismaService) {}

  private async storefront(id: string) {
    const sf = await this.prisma.storefront.findUnique({ where: { id } });
    if (!sf) throw new NotFoundException();
    return sf;
  }

  @Get('design')
  async design(@Param('storefrontId', ParseUUIDPipe) id: string) {
    // The menus the website shows today, so editing starts from them instead of from nothing.
    return liveDesign(this.prisma, await this.storefront(id));
  }

  @SuperAdminOnly()
  @Put('design')
  async saveDesign(@Param('storefrontId', ParseUUIDPipe) id: string, @Body(new ZodPipe(designSchema)) body: StoreDesign) {
    await this.storefront(id);
    const sf = await this.prisma.storefront.update({ where: { id }, data: { theme: body as Prisma.InputJsonValue } });
    return readDesign(sf.theme);
  }

  @Get('checkout')
  async checkoutSettings(@Param('storefrontId', ParseUUIDPipe) id: string) {
    return readCheckoutSettings((await this.storefront(id)).settings);
  }

  @SuperAdminOnly()
  @Put('checkout')
  async saveCheckoutSettings(
    @Param('storefrontId', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(checkoutSettingsSchema)) body: CheckoutSettingsInput,
  ) {
    const sf = await this.storefront(id);
    if (body.razorpay.enabled && !body.razorpay.keyId) throw new BadRequestException('Enter the Razorpay key id');
    const settings = writeCheckoutSettings(sf.settings, body);
    if (readCheckoutSettings(settings).razorpay.enabled && !readCheckoutSettings(settings).razorpay.keySecretSet)
      throw new BadRequestException('Enter the Razorpay key secret');
    const saved = await this.prisma.storefront.update({ where: { id }, data: { settings: settings as Prisma.InputJsonValue } });
    return readCheckoutSettings(saved.settings);
  }

  @Get('pages')
  async pages(@Param('storefrontId', ParseUUIDPipe) id: string) {
    await this.storefront(id);
    await ensurePages(this.prisma, id);
    const pages = await this.prisma.storePage.findMany({ where: { storefrontId: id }, orderBy: { createdAt: 'asc' } });
    // Home first, then the rest in the order they were made.
    return pages.sort((a, b) => Number(b.slug === 'home') - Number(a.slug === 'home')).map(pageView);
  }

  @SuperAdminOnly()
  @Post('pages')
  async createPage(@Param('storefrontId', ParseUUIDPipe) id: string, @Body(new ZodPipe(pageSchema)) body: StorePageInput) {
    await this.storefront(id);
    if (await this.prisma.storePage.findUnique({ where: { storefrontId_slug: { storefrontId: id, slug: body.slug } } })) {
      throw new ConflictException(`A page with the address /pages/${body.slug} already exists`);
    }
    return this.prisma.storePage.create({
      data: {
        storefrontId: id,
        slug: body.slug,
        title: body.title,
        sections: body.sections as Prisma.InputJsonValue,
        seo: body.seo as Prisma.InputJsonValue,
        isPublished: body.isPublished,
      },
    });
  }

  @SuperAdminOnly()
  @Patch('pages/:pageId')
  async updatePage(
    @Param('storefrontId', ParseUUIDPipe) id: string,
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @Body(new ZodPipe(patchSchema(pageSchema))) body: Partial<StorePageInput>,
  ) {
    const page = await this.prisma.storePage.findFirst({ where: { id: pageId, storefrontId: id } });
    if (!page) throw new NotFoundException();
    if (page.slug === 'home' && body.slug && body.slug !== 'home') throw new BadRequestException('The home page keeps its address');
    if (page.slug === 'home' && body.isPublished === false) throw new BadRequestException('The home page cannot be hidden');
    if (body.slug && body.slug !== page.slug) {
      if (await this.prisma.storePage.findUnique({ where: { storefrontId_slug: { storefrontId: id, slug: body.slug } } })) {
        throw new ConflictException(`A page with the address /pages/${body.slug} already exists`);
      }
    }
    return this.prisma.storePage.update({
      where: { id: pageId },
      data: {
        slug: body.slug,
        title: body.title,
        sections: body.sections as Prisma.InputJsonValue | undefined,
        seo: body.seo as Prisma.InputJsonValue | undefined,
        isPublished: body.isPublished,
      },
    });
  }

  @SuperAdminOnly()
  @Delete('pages/:pageId')
  @HttpCode(204)
  async deletePage(@Param('storefrontId', ParseUUIDPipe) id: string, @Param('pageId', ParseUUIDPipe) pageId: string) {
    const page = await this.prisma.storePage.findFirst({ where: { id: pageId, storefrontId: id } });
    if (!page) throw new NotFoundException();
    if (page.slug === 'home') throw new BadRequestException('The home page cannot be deleted');
    await this.prisma.storePage.delete({ where: { id: pageId } });
  }
}
