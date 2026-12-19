import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { listingSchema, ListingInput, ProductInput, productQuerySchema, productSchema, updateProductSchema } from './products.schemas';
import { ProductsService } from './products.service';

@Controller('admin/products')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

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
  create(@Body(new ZodPipe(productSchema)) body: ProductInput) {
    return this.products.create(body);
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateProductSchema)) body: z.infer<typeof updateProductSchema>) {
    return this.products.update(id, body);
  }

  /**
   * Sets the product's price, discount, MOQ and images for one storefront.
   * TODO(phase 2): route price changes by non-admins through the approval workflow (PRD §29).
   */
  @RequirePermission(PERMISSIONS.pricesWrite)
  @Put(':id/listings')
  upsertListing(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(listingSchema)) body: ListingInput) {
    return this.products.upsertListing(id, body);
  }
}
