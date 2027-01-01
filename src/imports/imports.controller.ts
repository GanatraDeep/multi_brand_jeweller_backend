import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AllowCentral, type AuthUser, CurrentUser, RequirePermission, SuperAdminOnly } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { assertDirectAddAllowed } from '../catalog/catalogue-settings';
import { PrismaService } from '../prisma/prisma.service';
import { baseUrl } from '../media/media.controller';
import { ImportsService } from './imports.service';
import { MAX_IMPORT_BYTES, MAX_PRODUCT_IMPORT_BYTES } from './sheet';

type Upload = { buffer: Buffer; originalname?: string } | undefined;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const fileInterceptor = FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES } });
const productFileInterceptor = FileInterceptor('file', { limits: { fileSize: MAX_PRODUCT_IMPORT_BYTES } });
const importQuery = z.object({ downloadImages: z.enum(['true', 'false']).default('true') });
const exportQuery = z.object({
  categoryId: z.uuid().optional(),
  status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
});
const priceRulesSchema = z.object({
  categoryId: z.uuid().optional(),
  addToBrands: z.boolean().default(false),
  changeCost: z.boolean().default(false),
});
const productImportQuery = importQuery.extend({ skipExisting: z.enum(['true', 'false']).default('true') });

function need(file: Upload) {
  if (!file) throw new BadRequestException('Attach an .xlsx or .csv file in the "file" field');
  return file;
}

/** Bulk import from Excel (.xlsx) or CSV: download a template, preview with row-by-row errors, then import. */
@Controller('admin/import')
export class ImportsController {
  constructor(
    private readonly imports: ImportsService,
    private readonly prisma: PrismaService,
  ) {}

  @RequirePermission(PERMISSIONS.productsRead)
  @Get('products/template')
  @Header('Content-Type', XLSX)
  @Header('Content-Disposition', 'attachment; filename="ratnakosh-products-template.xlsx"')
  async productTemplate() {
    return new StreamableFile(await this.imports.productTemplate());
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('products/preview')
  @UseInterceptors(productFileInterceptor)
  async previewProducts(@UploadedFile() file: Upload) {
    await assertDirectAddAllowed(this.prisma);
    const f = need(file);
    const { inputs: _inputs, ...preview } = await this.imports.previewProducts(f.buffer, f.originalname);
    return preview;
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('products')
  @UseInterceptors(productFileInterceptor)
  async importProducts(
    @UploadedFile() file: Upload,
    @Query(new ZodPipe(productImportQuery)) q: z.infer<typeof productImportQuery>,
    @Req() req: Request,
    @CurrentUser() user: AuthUser,
  ) {
    await assertDirectAddAllowed(this.prisma);
    const f = need(file);
    return this.imports.startProductImport(f.buffer, f.originalname, {
      downloadImages: q.downloadImages === 'true',
      skipExisting: q.skipExisting === 'true',
      baseUrl: baseUrl(req),
      user,
    });
  }

  /** Current products as Excel, to edit and upload to products/update. */
  @RequirePermission(PERMISSIONS.productsRead)
  @Get('products/export')
  async exportProducts(@Query(new ZodPipe(exportQuery)) q: z.infer<typeof exportQuery>, @Res({ passthrough: true }) res: Response) {
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', XLSX);
    res.setHeader('Content-Disposition', `attachment; filename="ratnakosh-products-${date}.xlsx"`);
    return new StreamableFile(await this.imports.productExport(q));
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('products/update/preview')
  @UseInterceptors(productFileInterceptor)
  async previewProductUpdates(@UploadedFile() file: Upload) {
    const f = need(file);
    const p = await this.imports.previewProductUpdates(f.buffer, f.originalname);
    return { ...p, rows: p.rows.map(({ edit: _e, ...r }) => r) };
  }

  /** Applies the edited sheet in the background; follow it at jobs/:id. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('products/update')
  @UseInterceptors(productFileInterceptor)
  updateProducts(
    @UploadedFile() file: Upload,
    @Query(new ZodPipe(importQuery)) q: z.infer<typeof importQuery>,
    @Req() req: Request,
    @CurrentUser() user: AuthUser,
  ) {
    const f = need(file);
    return this.imports.startProductUpdate(f.buffer, f.originalname, {
      downloadImages: q.downloadImages === 'true',
      baseUrl: baseUrl(req),
      user,
    });
  }

  /** What the saved price rules would change on existing products. */
  @SuperAdminOnly()
  @HttpCode(200)
  @Post('products/price-rules/preview')
  async previewPriceRules(@Body(new ZodPipe(priceRulesSchema)) body: z.infer<typeof priceRulesSchema>) {
    const p = await this.imports.previewPriceRules(body);
    return { ...p, rows: p.rows.map(({ edit: _e, ...r }) => r) };
  }

  /** Applies them in the background; follow it at jobs/:id. */
  @SuperAdminOnly()
  @Post('products/price-rules')
  applyPriceRules(@Body(new ZodPipe(priceRulesSchema)) body: z.infer<typeof priceRulesSchema>, @CurrentUser() user: AuthUser) {
    return this.imports.startPriceRules(body, user);
  }

  /** Imports this user started in the last few hours, so the page can pick a running one up again. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Get('jobs')
  jobs(@CurrentUser() user: AuthUser) {
    return this.imports.recentJobs(user);
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Get('jobs/:id')
  job(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.imports.job(id, user);
  }

  @RequirePermission(PERMISSIONS.productsRead)
  @Get('categories/template')
  @Header('Content-Type', XLSX)
  @Header('Content-Disposition', 'attachment; filename="ratnakosh-categories-template.xlsx"')
  async categoryTemplate() {
    return new StreamableFile(await this.imports.categoryTemplate());
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('categories/preview')
  @UseInterceptors(fileInterceptor)
  async previewCategories(@UploadedFile() file: Upload) {
    const f = need(file);
    const p = await this.imports.previewCategories(f.buffer, f.originalname);
    return { ...p, rows: p.rows.map(({ write: _w, ...r }) => r) };
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('categories')
  @UseInterceptors(fileInterceptor)
  importCategories(
    @UploadedFile() file: Upload,
    @Query(new ZodPipe(importQuery)) q: z.infer<typeof importQuery>,
    @Req() req: Request,
    @CurrentUser() user: AuthUser,
  ) {
    const f = need(file);
    return this.imports.importCategories(f.buffer, f.originalname, {
      downloadImages: q.downloadImages === 'true',
      baseUrl: baseUrl(req),
      user,
    });
  }

  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get('purchase-lines/template')
  @Header('Content-Type', XLSX)
  @Header('Content-Disposition', 'attachment; filename="ratnakosh-purchase-lines-template.xlsx"')
  async purchaseTemplate() {
    return new StreamableFile(await this.imports.purchaseTemplate());
  }

  /** Checks the lines and returns them for the purchase form; nothing is saved here. */
  @RequirePermission(PERMISSIONS.purchasesWrite)
  @AllowCentral()
  @Post('purchase-lines/preview')
  @UseInterceptors(fileInterceptor)
  previewPurchaseLines(@UploadedFile() file: Upload) {
    const f = need(file);
    return this.imports.previewPurchaseLines(f.buffer, f.originalname);
  }
}
