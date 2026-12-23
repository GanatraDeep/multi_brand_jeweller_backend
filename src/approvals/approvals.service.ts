import { ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../common/decorators';
import type { ApprovalRequest, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** Actions an owner can put behind approval. Keys are stable; labels are what people see. */
export const APPROVAL_ACTIONS = {
  'category.create': 'Create a category',
  'category.update': 'Edit a category',
  'category.delete': 'Delete categories',
  'product.create': 'Create a product',
  'product.update': 'Edit a product (name, cost, status, stock tracking)',
  'product.prices': 'Change selling prices on a storefront',
  'product.delete': 'Delete or archive products',
  'purchase.create': 'Record a purchase',
} as const;
export type ApprovalAction = keyof typeof APPROVAL_ACTIONS;

type Executor = (payload: unknown, targetId: string | null, approver: AuthUser) => Promise<unknown>;

/** Thrown when a change was held for approval: the client gets 202 with the request. */
export class ApprovalRequiredException extends HttpException {
  constructor(request: ApprovalRequest) {
    super({ approvalRequired: true, message: 'Sent to the owner for approval', request }, HttpStatus.ACCEPTED);
  }
}

@Injectable()
export class ApprovalsService {
  private readonly executors = new Map<string, Executor>();

  constructor(private readonly prisma: PrismaService) {}

  /** Modules register how to apply each action once it is approved. */
  register(action: ApprovalAction, executor: Executor) {
    this.executors.set(action, executor);
  }

  async needsApproval(user: AuthUser, action: ApprovalAction) {
    if (user.isSuperAdmin) return false;
    const rule = await this.prisma.approvalRule.findUnique({ where: { action } });
    if (!rule?.isActive) return false;
    if (rule.appliesTo === 'ALL_STAFF') return true;
    if (rule.appliesTo === 'USERS') return rule.userIds.includes(user.id);
    return user.memberships.some((m) => m.roleId && rule.roleIds.includes(m.roleId));
  }

  /**
   * Runs `apply` now, or holds the change for approval when a rule covers this person and action.
   * The payload must be everything the registered executor needs to apply it later.
   */
  async gate<T>(
    user: AuthUser,
    action: ApprovalAction,
    req: { targetId?: string; summary: string; payload: unknown },
    apply: () => Promise<T>,
  ): Promise<T> {
    if (!(await this.needsApproval(user, action))) return apply();
    const request = await this.prisma.approvalRequest.create({
      data: {
        action,
        targetId: req.targetId ?? null,
        summary: req.summary,
        payload: (req.payload ?? {}) as Prisma.InputJsonValue,
        requestedById: user.id,
      },
    });
    throw new ApprovalRequiredException(request);
  }

  rules() {
    return this.prisma.approvalRule.findMany({ orderBy: { action: 'asc' } });
  }

  /** Replaces all rules. Actions left out need no approval. */
  async setRules(
    rules: {
      action: ApprovalAction;
      appliesTo: 'ALL_STAFF' | 'ROLES' | 'USERS';
      roleIds: string[];
      userIds: string[];
      isActive: boolean;
    }[],
  ) {
    await this.prisma.$transaction([
      this.prisma.approvalRule.deleteMany({ where: { action: { notIn: rules.map((r) => r.action) } } }),
      ...rules.map((r) => this.prisma.approvalRule.upsert({ where: { action: r.action }, create: r, update: r })),
    ]);
    return this.rules();
  }

  list(user: AuthUser, status?: string) {
    return this.prisma.approvalRequest.findMany({
      where: {
        ...(status ? { status: status as ApprovalRequest['status'] } : {}),
        ...(user.isSuperAdmin ? {} : { requestedById: user.id }),
      },
      include: { requestedBy: { select: { id: true, name: true } }, decidedBy: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async pendingCount(user: AuthUser) {
    return {
      pending: await this.prisma.approvalRequest.count({
        where: { status: 'PENDING', ...(user.isSuperAdmin ? {} : { requestedById: user.id }) },
      }),
    };
  }

  private async pending(id: string) {
    const r = await this.prisma.approvalRequest.findUnique({ where: { id } });
    if (!r) throw new NotFoundException();
    if (r.status !== 'PENDING') throw new ConflictException(`This request is already ${r.status.toLowerCase()}`);
    return r;
  }

  /** Applies the held change as the approver. If applying fails (e.g. the item changed meanwhile) it is marked FAILED. */
  async approve(id: string, approver: AuthUser, note?: string) {
    const r = await this.pending(id);
    // Claim it first so two clicks cannot apply it twice.
    const claimed = await this.prisma.approvalRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'APPROVED', decidedById: approver.id, decidedAt: new Date(), decisionNote: note },
    });
    if (!claimed.count) throw new ConflictException('This request was just decided');
    const exec = this.executors.get(r.action);
    try {
      if (!exec) throw new Error(`No handler for ${r.action}`);
      await exec(r.payload, r.targetId, approver);
    } catch (e) {
      const message =
        e instanceof HttpException ? String((e.getResponse() as { message?: string }).message ?? e.message) : (e as Error).message;
      await this.prisma.approvalRequest.update({ where: { id }, data: { status: 'FAILED', error: message } });
      throw new ConflictException(`Approved, but the change could not be applied: ${message}`);
    }
    return this.prisma.approvalRequest.findUniqueOrThrow({ where: { id } });
  }

  async reject(id: string, approver: AuthUser, note?: string) {
    await this.pending(id);
    return this.prisma.approvalRequest.update({
      where: { id },
      data: { status: 'REJECTED', decidedById: approver.id, decidedAt: new Date(), decisionNote: note },
    });
  }

  async cancel(id: string, user: AuthUser) {
    const r = await this.pending(id);
    if (r.requestedById !== user.id) throw new ForbiddenException('Only the person who asked can withdraw it');
    return this.prisma.approvalRequest.update({ where: { id }, data: { status: 'CANCELLED' } });
  }
}
