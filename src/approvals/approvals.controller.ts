import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, SuperAdminOnly } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { APPROVAL_ACTIONS, type ApprovalAction, ApprovalsService } from './approvals.service';

const actionKeys = Object.keys(APPROVAL_ACTIONS) as [ApprovalAction, ...ApprovalAction[]];
const rulesSchema = z.array(
  z.object({
    action: z.enum(actionKeys),
    appliesTo: z.enum(['ALL_STAFF', 'ROLES', 'USERS']).default('ALL_STAFF'),
    roleIds: z.array(z.uuid()).default([]),
    userIds: z.array(z.uuid()).default([]),
    isActive: z.boolean().default(true),
  }),
);
const decisionSchema = z.object({ note: z.string().max(500).optional() });
const listSchema = z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'FAILED']).optional() });

/** Owner-set approval rules and the queue of held changes (PRD §29 and beyond). */
@Controller('admin/approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get('actions')
  actions() {
    return Object.entries(APPROVAL_ACTIONS).map(([key, label]) => ({ key, label }));
  }

  @SuperAdminOnly()
  @Get('rules')
  rules() {
    return this.approvals.rules();
  }

  @SuperAdminOnly()
  @Put('rules')
  setRules(@Body(new ZodPipe(rulesSchema)) body: z.infer<typeof rulesSchema>) {
    return this.approvals.setRules(body);
  }

  /** Super admins see every request; others see their own. */
  @Get()
  list(@CurrentUser() user: AuthUser, @Query(new ZodPipe(listSchema)) q: z.infer<typeof listSchema>) {
    return this.approvals.list(user, q.status);
  }

  @Get('count')
  count(@CurrentUser() user: AuthUser) {
    return this.approvals.pendingCount(user);
  }

  @SuperAdminOnly()
  @Post(':id/approve')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(decisionSchema)) body: z.infer<typeof decisionSchema>,
  ) {
    return this.approvals.approve(id, user, body.note);
  }

  @SuperAdminOnly()
  @Post(':id/reject')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(decisionSchema)) body: z.infer<typeof decisionSchema>,
  ) {
    return this.approvals.reject(id, user, body.note);
  }

  @Post(':id/cancel')
  cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.approvals.cancel(id, user);
  }
}
