import { Body, Controller, Get, OnModuleInit, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApprovalsService } from '../approvals/approvals.service';
import { assertDirectAddAllowed } from '../catalog/catalogue-settings';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import {
  type BulkProductsInput,
  bulkProductsSchema,
  listingSchema,
  ListingInput,
  ProductInput,
  type ProductSheetEdit,
  productQuerySchema,
  productSchema,
  updateProductSchema,
} from './products.schemas';
import { ProductsService } from './products.service';

const imagesSchema = z.object({
  images: z.array(z.object({ url: z.url(), alt: z.string().max(200).optional() })).max(20),
});
type UpdateInput = z.infer<typeof updateProductSchema>;

const BULK_LABEL: Record<BulkProductsInput['action'], string> = {
  delete: 'Delete',
  archive: 'Archive',
  activate: 'Activate',
  draft: 'Move to draft',
  trackStock: 'Turn on stock tracking for',
  untrackStock: 'Turn off stock tracking for',
};

@Controller('admin/products')
export class ProductsController implements OnModuleInit {
  constructor(
    private readonly products: ProductsService,
    private readonly approvals: ApprovalsService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    this.approvals.register('product.create', async (p, _id, approver) => {
      // Excel imports hold all their rows in one request.
      const bulk = (p as { bulk?: ProductInput[] }).bulk;
      if (!bulk) return this.products.create(p as ProductInput, approver.id);
      for (const input of bulk) await this.products.create(input);
    });
    this.approvals.register('product.update', async (p, id) => {
      // Bulk update from Excel: every row's changes, applied in order.
      const edits = (p as { sheetEdits?: ProductSheetEdit[] }).sheetEdits;
      if (edits) {
        for (const edit of edits) await this.products.applySheetEdit(edit);
        return;
      }
      const bulk = (p as { bulk?: BulkProductsInput }).bulk;
      return bulk ? this.products.bulk(bulk) : this.products.update(id!, p as UpdateInput);
    });
    this.approvals.register('product.prices', async (p, id) => {
      const edits = (p as { sheetEdits?: ProductSheetEdit[] }).sheetEdits;
      if (edits) {
        for (const edit of edits) await this.products.applySheetEdit(edit);
        return;
      }
      // Prices entered on a purchase bill come without the rest of the listing.
      const priceOnly = (p as { priceOnly?: { storefrontId: string; price: number }[] }).priceOnly;
      return priceOnly ? this.products.setPrices(id!, priceOnly) : this.products.upsertListing(id!, p as ListingInput);
    });
    this.approvals.register('product.delete', (p) => this.products.bulk(p as BulkProductsInput));
  }

  @RequirePermission(PERMISSIONS.productsRead)
  @Get()
  list(@Query(new ZodPipe(productQuerySchema)) q: z.infer<typeof productQuerySchema>) {
    return this.products.list(q);
  }

  @RequirePermission(PERMISSIONS.productsRead)
  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.products.get(id);
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(productSchema)) body: ProductInput) {
    await assertDirectAddAllowed(this.prisma);
    return this.approvals.gate(user, 'product.create', { summary: `New product ${body.name}`, payload: body }, () =>
      this.products.create(body, user.id),
    );
  }

  /** Bulk delete (archives products with history), archive, activate, draft or stock tracking on/off. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('bulk')
  bulk(@CurrentUser() user: AuthUser, @Body(new ZodPipe(bulkProductsSchema)) body: BulkProductsInput) {
    const action = body.action === 'delete' || body.action === 'archive' ? 'product.delete' : 'product.update';
    const summary = `${BULK_LABEL[body.action]} ${body.ids.length} product${body.ids.length === 1 ? '' : 's'}`;
    if (action === 'product.update') {
      // Bulk status and tracking changes follow the product edit rule; applying runs the same bulk action.
      return this.approvals.gate(user, action, { summary, payload: { bulk: body } }, () => this.products.bulk(body));
    }
    return this.approvals.gate(user, action, { summary, payload: body }, () => this.products.bulk(body));
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Patch(':id')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateProductSchema)) body: UpdateInput,
  ) {
    const p = await this.products.get(id);
    const changes: string[] = [];
    if (body.name !== undefined && body.name !== p.name) changes.push(`name → ${body.name}`);
    if (body.status !== undefined && body.status !== p.status) changes.push(`status → ${body.status.toLowerCase()}`);
    if (body.costPrice !== undefined && Number(body.costPrice) !== Number(p.costPrice)) changes.push(`cost → ₹${body.costPrice}`);
    if (body.weightGrams !== undefined && Number(body.weightGrams) !== Number(p.weightGrams))
      changes.push(body.weightGrams === null ? 'weight removed' : `weight → ${body.weightGrams} g`);
    if (body.trackStock !== undefined && body.trackStock !== p.trackStock)
      changes.push(body.trackStock ? 'track stock' : 'stop tracking stock');
    if (body.description !== undefined && body.description !== p.description) changes.push('description');
    const summary = `Edit ${p.name} (${p.sku})${changes.length ? `: ${changes.join(', ')}` : ''}`;
    return this.approvals.gate(user, 'product.update', { targetId: id, summary, payload: body }, () => this.products.update(id, body));
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Put(':id/images')
  setImages(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(imagesSchema)) body: z.infer<typeof imagesSchema>) {
    return this.products.setImages(id, body.images);
  }

  /** Sets the product's price, discount, MOQ and images for one storefront. Can need approval (PRD §29). */
  @RequirePermission(PERMISSIONS.pricesWrite)
  @Put(':id/listings')
  async upsertListing(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(listingSchema)) body: ListingInput,
  ) {
    const p = await this.products.get(id);
    const sf = p.storefronts.find((s) => s.storefrontId === body.storefrontId);
    const before = sf ? `₹${Number(sf.price)}` : 'not listed';
    return this.approvals.gate(
      user,
      'product.prices',
      {
        targetId: id,
        summary: `Price of ${p.name} (${p.sku}) on ${sf?.storefront.name ?? 'a storefront'}: ${before} → ₹${body.price}`,
        payload: body,
      },
      () => this.products.upsertListing(id, body),
    );
  }
}
