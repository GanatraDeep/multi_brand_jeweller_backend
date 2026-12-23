import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  AuthUser,
  CompanyId,
  CompanyScope,
  type CompanyScopeValue,
  CurrentUser,
  Public,
  RequirePermission,
  SuperAdminOnly,
} from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { parseTemplate } from '../integrations/template';
import { PrismaService } from '../prisma/prisma.service';
import { CatalogueBuilder } from './catalogue-builder.service';
import { CATALOGUE_KEY, type CatalogueSettings, catalogueSettingsSchema, readCatalogueSettings } from './catalogue-settings';
import { CataloguesService, type CreateCatalogueInput, createCatalogueSchema, sendCatalogueSchema } from './catalogues.service';

const listSchema = z.object({ saleId: z.uuid().optional() });

/** Photo catalogues of an order's items, to send to the customer. Same company rules as orders. */
@Controller('admin/catalogues')
export class CataloguesController {
  constructor(
    private readonly catalogues: CataloguesService,
    private readonly builder: CatalogueBuilder,
    private readonly prisma: PrismaService,
  ) {}

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('settings')
  settings() {
    return readCatalogueSettings(this.prisma);
  }

  @SuperAdminOnly()
  @Put('settings')
  async saveSettings(@Body(new ZodPipe(catalogueSettingsSchema)) body: CatalogueSettings) {
    try {
      parseTemplate(body.message);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const value = body as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({ where: { key: CATALOGUE_KEY }, create: { key: CATALOGUE_KEY, value }, update: { value } });
    return body;
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('channels')
  channels(@CompanyScope() scope: CompanyScopeValue) {
    return this.catalogues.channels(scope.companyIds);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  list(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(listSchema)) q: z.infer<typeof listSchema>) {
    return this.catalogues.list(scope, q.saleId);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post()
  async create(
    @CompanyId() companyId: string,
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(createCatalogueSchema)) body: CreateCatalogueInput,
  ) {
    const { id } = await this.catalogues.create(this.prisma, companyId, user.id, body);
    void this.builder.tick();
    return this.catalogues.get({ companyIds: [companyId] }, id);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id')
  get(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalogues.get(scope, id);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post(':id/send')
  @HttpCode(200)
  send(
    @CompanyId() companyId: string,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(sendCatalogueSchema)) body: z.infer<typeof sendCatalogueSchema>,
  ) {
    return this.catalogues.send(companyId, user.id, id, body);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post(':id/retry')
  @HttpCode(200)
  async retry(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    const c = await this.catalogues.retry(companyId, id);
    void this.builder.tick();
    return c;
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Delete(':id')
  @HttpCode(204)
  remove(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalogues.remove(companyId, id);
  }
}

const viewSchema = z.object({
  search: z.string().trim().max(100).optional(),
  category: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(120).default(60),
});

/** The page a customer opens from the link they were sent. */
@Public()
@Controller('store/catalogues')
export class PublicCataloguesController {
  constructor(private readonly catalogues: CataloguesService) {}

  @Get(':token')
  view(@Param('token') token: string, @Query(new ZodPipe(viewSchema)) q: z.infer<typeof viewSchema>) {
    return this.catalogues.publicView(token, q);
  }
}
