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
} from '@nestjs/common';
import { SuperAdminOnly } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import type { Discount } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { type DiscountInput, describe, discountSchema, toRule } from './discounts';

/** What the admin sees for a discount: numbers, a summary and where it stands today. */
export function presentDiscount(d: Discount, categoryNames?: Map<string, string>, now = new Date()) {
  const rule = toRule(d);
  const status = !d.isActive
    ? 'paused'
    : d.startsAt && d.startsAt > now
      ? 'scheduled'
      : d.endsAt && d.endsAt <= now
        ? 'ended'
        : d.usageLimit !== null && d.usedCount >= d.usageLimit
          ? 'used_up'
          : 'active';
  return {
    ...d,
    value: rule.value,
    maxDiscount: rule.maxDiscount,
    minOrder: rule.minOrder,
    summary: describe(rule, categoryNames),
    status,
  };
}

/** Coupons and automatic sales of one brand's website. */
@Controller('admin/storefronts/:storefrontId/discounts')
export class DiscountsController {
  constructor(private readonly prisma: PrismaService) {}

  private async ensureStorefront(id: string) {
    if (!(await this.prisma.storefront.count({ where: { id } }))) throw new NotFoundException();
  }

  private async ensureFreeCode(storefrontId: string, code: string | null | undefined, exceptId?: string) {
    if (!code) return;
    const clash = await this.prisma.discount.findUnique({ where: { storefrontId_code: { storefrontId, code } } });
    if (clash && clash.id !== exceptId) throw new ConflictException(`The code ${code} is already in use`);
  }

  private async names() {
    const cats = await this.prisma.category.findMany({ select: { slug: true, name: true } });
    return new Map(cats.map((c) => [c.slug, c.name]));
  }

  private data(body: DiscountInput) {
    return { ...body, code: body.kind === 'COUPON' ? body.code : null };
  }

  /** Affiliates' own coupons are listed with the affiliate. */
  @Get()
  async list(@Param('storefrontId', ParseUUIDPipe) id: string) {
    await this.ensureStorefront(id);
    const rows = await this.prisma.discount.findMany({
      where: { storefrontId: id, affiliateId: null },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    });
    const names = await this.names();
    return rows.map((d) => presentDiscount(d, names));
  }

  @SuperAdminOnly()
  @Post()
  async create(@Param('storefrontId', ParseUUIDPipe) id: string, @Body(new ZodPipe(discountSchema)) body: DiscountInput) {
    await this.ensureStorefront(id);
    const data = this.data(body);
    await this.ensureFreeCode(id, data.code);
    return presentDiscount(await this.prisma.discount.create({ data: { ...data, storefrontId: id } }), await this.names());
  }

  /** Accepts any subset of fields; the result is checked as a whole. */
  @SuperAdminOnly()
  @Patch(':discountId')
  async update(
    @Param('storefrontId', ParseUUIDPipe) id: string,
    @Param('discountId', ParseUUIDPipe) discountId: string,
    @Body() patch: Record<string, unknown>,
  ) {
    const current = await this.prisma.discount.findFirst({ where: { id: discountId, storefrontId: id } });
    if (!current) throw new NotFoundException();
    const { id: _id, storefrontId: _sf, usedCount: _u, createdAt: _c, updatedAt: _up, ...rest } = presentDiscount(current);
    const merged = discountSchema.safeParse({ ...rest, ...(patch && typeof patch === 'object' ? patch : {}) });
    if (!merged.success) {
      throw new BadRequestException({
        message: 'Validation failed',
        issues: merged.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const data = this.data(merged.data);
    await this.ensureFreeCode(id, data.code, discountId);
    return presentDiscount(await this.prisma.discount.update({ where: { id: discountId }, data }), await this.names());
  }

  @SuperAdminOnly()
  @Delete(':discountId')
  @HttpCode(204)
  async remove(@Param('storefrontId', ParseUUIDPipe) id: string, @Param('discountId', ParseUUIDPipe) discountId: string) {
    const { count } = await this.prisma.discount.deleteMany({ where: { id: discountId, storefrontId: id } });
    if (!count) throw new NotFoundException();
  }
}
