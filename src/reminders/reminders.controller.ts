import { Body, Controller, Get, HttpCode, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { AllowCentral, type AuthUser, CompanyScope, type CompanyScopeValue, CurrentUser, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { CHANNELS, type ReminderSettings, reminderSettingsSchema } from './reminder-settings';
import { RemindersService } from './reminders.service';

const sendSchema = z.object({
  customerIds: z.array(z.uuid()).min(1).max(1000),
  channels: z.array(z.enum(CHANNELS)).min(1),
  /** Replaces the saved words for this send only. */
  message: z.string().trim().max(1000).optional(),
});

/** Payment reminders for customers who owe money (PRD §20). */
@Controller('admin/reminders')
export class RemindersController {
  constructor(private readonly reminders: RemindersService) {}

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('settings')
  settings() {
    return this.reminders.settings();
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @AllowCentral()
  @Put('settings')
  save(@Body(new ZodPipe(reminderSettingsSchema)) body: ReminderSettings) {
    return this.reminders.saveSettings(body);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @AllowCentral()
  @Post('send')
  @HttpCode(200)
  send(
    @CompanyScope() scope: CompanyScopeValue,
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(sendSchema)) body: z.infer<typeof sendSchema>,
  ) {
    return this.reminders.send(scope, { ...body, userId: user.id });
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  log(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(z.object({ customerId: z.uuid().optional() }))) q: { customerId?: string },
  ) {
    return this.reminders.log(scope, q.customerId);
  }
}
