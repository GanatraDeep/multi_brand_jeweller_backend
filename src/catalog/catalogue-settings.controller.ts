import { Body, Controller, ForbiddenException, Get, Put } from '@nestjs/common';
import { type AuthUser, CurrentUser, SuperAdminOnly } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CATALOGUE_SETTINGS_KEY, type CatalogueSettings, catalogueSettingsSchema, readCatalogueSettings } from './catalogue-settings';

/** The forms that need these settings; the rules show margins, so nobody else reads them. */
const READERS: string[] = [PERMISSIONS.productsRead, PERMISSIONS.purchasesRead, PERMISSIONS.purchasesWrite];

/** Price rules, pieces per label and whether products can be added without a purchase. */
@Controller('admin/catalogue-settings')
export class CatalogueSettingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  get(@CurrentUser() user: AuthUser) {
    const allowed = user.isSuperAdmin || user.memberships.some((m) => m.isCompanyAdmin || m.permissions.some((p) => READERS.includes(p)));
    if (!allowed) throw new ForbiddenException();
    return readCatalogueSettings(this.prisma);
  }

  /** Replaces the settings. New prices apply to what is entered from now on; saved prices stay. */
  @SuperAdminOnly()
  @Put()
  async set(@Body(new ZodPipe(catalogueSettingsSchema)) body: CatalogueSettings) {
    const value = body as unknown as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({
      where: { key: CATALOGUE_SETTINGS_KEY },
      create: { key: CATALOGUE_SETTINGS_KEY, value },
      update: { value },
    });
    return readCatalogueSettings(this.prisma);
  }
}
