import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { CompanyScopeValue, companyOrCentralWhere } from '../common/decorators';
import { round2 } from '../common/money';
import type { Prisma } from '../generated/prisma/client';
import { paginate } from '../common/pagination';
import { type PaymentInput, paymentMethodSchema, paymentStatusFor } from '../common/payments';
import { InventoryService } from '../inventory/inventory.service';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';

export const purchaseSchema = z.object({
  /** Optional: the company whose books the bill belongs in. Omitted = central purchase. */
  companyId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  /** Creates the supplier on the fly when no supplierId is given. */
  supplierName: z.string().min(1).optional(),
  purchaseDate: z.coerce.date().optional(),
  items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().min(1), unitCost: z.number().min(0) })).min(1),
  amountPaid: z.number().min(0).default(0),
  paymentMethod: paymentMethodSchema.optional(),
  notes: z.string().optional(),
});
export type PurchaseInput = z.infer<typeof purchaseSchema>;

@Injectable()
export class PurchasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

  /**
   * Records a purchase and adds its quantities to the shared stock, all in one transaction.
   * Without a company it is a central purchase, numbered CPUR-xxxxx.
   */
  create(companyId: string | undefined, userId: string, input: PurchaseInput) {
    const central = !companyId;
    return this.prisma.$transaction(async (tx) => {
      const variants = await this.inventory.variantsBySku(
        tx,
        input.items.map((i) => i.sku),
      );
      let supplierId = input.supplierId;
      if (!supplierId && input.supplierName) {
        supplierId = (await tx.supplier.create({ data: { companyId: companyId ?? null, name: input.supplierName } })).id;
      }
      const lines = input.items.map((i) => ({
        variantId: variants.get(i.sku)!.id,
        quantity: i.quantity,
        unitCost: i.unitCost,
        lineTotal: round2(i.quantity * i.unitCost),
      }));
      const total = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const seq = await nextCounter(tx, central ? 'purchase:central' : `purchase:${companyId}`);

      const purchase = await tx.purchase.create({
        data: {
          companyId: companyId ?? null,
          number: `${central ? 'CPUR' : 'PUR'}-${String(seq).padStart(5, '0')}`,
          supplierId,
          purchaseDate: input.purchaseDate,
          subtotal: total,
          total,
          amountPaid: input.amountPaid,
          paymentStatus: paymentStatusFor(total, input.amountPaid),
          paymentMethod: input.paymentMethod,
          notes: input.notes,
          createdById: userId,
          items: { create: lines },
        },
      });
      if (input.amountPaid > 0 && input.paymentMethod) {
        await tx.payment.create({
          data: { companyId: companyId ?? null, purchaseId: purchase.id, amount: input.amountPaid, method: input.paymentMethod },
        });
      }
      for (const l of lines) {
        await this.inventory.stockIn(tx, {
          variantId: l.variantId,
          quantity: l.quantity,
          type: 'PURCHASE',
          unitCost: l.unitCost,
          purchaseId: purchase.id,
          createdById: userId,
        });
      }
      return tx.purchase.findUniqueOrThrow({ where: { id: purchase.id }, include: purchaseInclude });
    });
  }

  async list(scope: CompanyScopeValue, page: number, pageSize: number, search?: string) {
    const where: Prisma.PurchaseWhereInput = {
      ...companyOrCentralWhere(withCentral(scope)),
      ...(search
        ? {
            AND: [
              {
                OR: [
                  { number: { contains: search, mode: 'insensitive' } },
                  { supplier: { name: { contains: search, mode: 'insensitive' } } },
                ],
              },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.purchase.findMany({
        where,
        include: {
          company: { select: { id: true, name: true } },
          supplier: { select: { name: true } },
          createdBy: { select: { name: true } },
          _count: { select: { items: true } },
        },
        orderBy: { purchaseDate: 'desc' },
        ...paginate(page, pageSize),
      }),
      this.prisma.purchase.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  /** Records a payment made to the supplier against this bill; refuses more than is due. Central bills take no company. */
  recordPayment(companyId: string | undefined, id: string, p: PaymentInput) {
    return this.prisma.$transaction(async (tx) => {
      const bill = await tx.purchase.findFirst({ where: { id, companyId: companyId ?? null } });
      if (!bill) throw new NotFoundException();
      const due = round2(Number(bill.total) - Number(bill.amountPaid));
      if (round2(p.amount) > due) throw new ConflictException(`Only ₹${due} is due on this bill`);
      const paid = round2(Number(bill.amountPaid) + p.amount);
      await tx.payment.create({
        data: { companyId: companyId ?? null, purchaseId: id, amount: p.amount, method: p.method, reference: p.reference, notes: p.notes },
      });
      await tx.purchase.update({ where: { id }, data: { amountPaid: paid, paymentStatus: paymentStatusFor(Number(bill.total), paid) } });
      return tx.purchase.findUniqueOrThrow({ where: { id }, include: purchaseInclude });
    });
  }

  async get(scope: CompanyScopeValue, id: string) {
    const p = await this.prisma.purchase.findFirst({
      where: { id, ...companyOrCentralWhere(withCentral(scope)) },
      include: purchaseInclude,
    });
    if (!p) throw new NotFoundException();
    return p;
  }
}

/** Central bills fill the shared stock every brand sells from, so they are listed in every brand's view. */
const withCentral = (scope: CompanyScopeValue): CompanyScopeValue => ({ ...scope, includeCentral: true });

const purchaseInclude = {
  company: { select: { id: true, name: true } },
  supplier: true,
  createdBy: { select: { id: true, name: true } },
  items: { include: { variant: { select: { sku: true, product: { select: { name: true } } } } } },
  payments: { orderBy: { paidAt: 'asc' } },
} as const;
