import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { readOrderEmailSettings } from './mail.controller';
import { emailLayout, MailService } from './mail.service';

const STAGE_TEXT: Record<string, { heading: string; line: string }> = {
  PROCESSING: { heading: 'We are preparing your order', line: 'Your order is being prepared.' },
  VERIFIED: { heading: 'Your order is confirmed', line: 'We have checked and confirmed your order.' },
  PACKED: { heading: 'Your order is packed', line: 'Your order is packed and will ship soon.' },
  SHIPPED: { heading: 'Your order is on its way', line: 'Your order has been shipped.' },
  DELIVERED: { heading: 'Your order was delivered', line: 'Your order has been delivered. We hope you love it!' },
  COMPLETED: { heading: 'Your order is complete', line: 'Your order is complete. We hope you love it!' },
  CANCELLED: { heading: 'Your order was cancelled', line: 'Your order has been cancelled. Contact us if this is unexpected.' },
};

/** Emails the customer when their order reaches a stage the owner chose. Never blocks or fails the change. */
@Injectable()
export class OrderMailer {
  private readonly logger = new Logger(OrderMailer.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  notify(saleId: string, note?: string | null) {
    void this.send(saleId, note).catch((e) => this.logger.warn(`Order email failed: ${(e as Error).message}`));
  }

  private async send(saleId: string, note?: string | null) {
    const sale = await this.prisma.sale.findUnique({
      where: { id: saleId },
      include: { customer: true, storefront: { select: { name: true } }, company: { select: { name: true } } },
    });
    const to = sale?.customer?.email;
    if (!sale || !to) return;
    const settings = await readOrderEmailSettings(this.prisma);
    if (!settings.enabled || !settings.stages.includes(sale.status as (typeof settings.stages)[number])) return;
    const text = STAGE_TEXT[sale.status];
    if (!text) return;
    const shipment = [sale.courier, sale.trackingNumber && `tracking number ${sale.trackingNumber}`].filter(Boolean).join(', ');
    const brand = sale.storefront?.name ?? sale.company.name;
    const content = emailLayout({
      brand,
      heading: text.heading,
      lines: [
        `Hi ${sale.customer!.name},`,
        `${text.line} Order ${sale.number}.`,
        ...(sale.status === 'SHIPPED' && shipment ? [`Sent with ${shipment}.`] : []),
        ...(note ? [note] : []),
      ],
      footer: `Sent by ${brand}.`,
    });
    const sent = await this.mail.trySend('ORDER_UPDATES', { to, subject: `${text.heading} · ${sale.number}`, ...content });
    if (!sent) this.logger.warn(`Could not email order ${sale.number} update to ${to}`);
  }
}
