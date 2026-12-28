import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import type { MailAccount, MailPurpose } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { open } from './secret-box';

export interface OutgoingMail {
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}

export const PURPOSES: MailPurpose[] = ['PASSWORD_RESET', 'LOGIN_CODE', 'ORDER_UPDATES', 'INVOICES'];

/**
 * Sends email from the mailbox chosen for each purpose, falling back to the default mailbox.
 * With MAIL_TRANSPORT=memory nothing leaves the machine: messages are kept in `outbox` (tests, demos).
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  static readonly outbox: (OutgoingMail & { from: string; purpose: MailPurpose | 'TEST' })[] = [];

  constructor(private readonly prisma: PrismaService) {}

  /** The mailbox a purpose sends from, or null when no enabled mailbox exists. */
  async accountFor(purpose: MailPurpose) {
    const route = await this.prisma.mailRoute.findUnique({ where: { purpose }, include: { account: true } });
    if (route?.account.isEnabled) return route.account;
    return this.prisma.mailAccount.findFirst({ where: { isEnabled: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
  }

  async canSend(purpose: MailPurpose) {
    return !!(await this.accountFor(purpose));
  }

  private transport(account: MailAccount): Transporter {
    if (process.env.MAIL_TRANSPORT === 'memory') return nodemailer.createTransport({ jsonTransport: true });
    return nodemailer.createTransport({
      host: account.host,
      port: account.port,
      secure: account.secure,
      auth: { user: account.username, pass: open(account.passwordEnc) },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
    });
  }

  private from(account: MailAccount) {
    return { name: account.fromName, address: account.fromEmail };
  }

  /** Sends through one specific mailbox; throws with the server's message when it fails. */
  async sendWith(account: MailAccount, mail: OutgoingMail, purpose: MailPurpose | 'TEST') {
    await this.transport(account).sendMail({
      from: this.from(account),
      replyTo: account.replyTo ?? undefined,
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      attachments: mail.attachments,
    });
    if (process.env.MAIL_TRANSPORT === 'memory') {
      MailService.outbox.push({ ...mail, from: account.fromEmail, purpose });
      this.logger.log(`[memory] ${purpose} to ${mail.to}: ${mail.subject}\n${mail.text}`);
    }
  }

  /** Sends for a purpose. Throws 503 when no mailbox is set up or the send fails. */
  async send(purpose: MailPurpose, mail: OutgoingMail) {
    const account = await this.accountFor(purpose);
    if (!account) throw new ServiceUnavailableException('Email is not set up yet. Add a mail account in Settings → Email.');
    try {
      await this.sendWith(account, mail, purpose);
    } catch (e) {
      this.logger.error(`Sending ${purpose} from ${account.fromEmail} failed: ${(e as Error).message}`);
      throw new ServiceUnavailableException(`Could not send from ${account.fromEmail}: ${(e as Error).message}`);
    }
  }

  /** Like send, but never throws: for background notices such as order updates. */
  async trySend(purpose: MailPurpose, mail: OutgoingMail) {
    try {
      await this.send(purpose, mail);
      return true;
    } catch {
      return false;
    }
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A simple branded email body. `lines` are paragraphs; `code` shows a large one-time code. */
export function emailLayout(opts: { brand?: string; heading: string; lines: string[]; code?: string; footer?: string }) {
  const brand = opts.brand ?? 'Ratnakosh';
  const html = `<!doctype html><html><body style="margin:0;background:#f6f3ee;font-family:Arial,Helvetica,sans-serif;color:#2a2622">
<div style="max-width:520px;margin:0 auto;padding:32px 16px">
<div style="font-family:Georgia,serif;font-size:20px;color:#8f6d31;margin-bottom:16px">${esc(brand)}</div>
<div style="background:#fff;border-radius:16px;padding:28px;border:1px solid #ece6dc">
<h1 style="font-size:20px;margin:0 0 12px">${esc(opts.heading)}</h1>
${opts.lines.map((l) => `<p style="font-size:15px;line-height:1.55;margin:0 0 12px">${esc(l)}</p>`).join('')}
${opts.code ? `<div style="font-size:32px;letter-spacing:8px;font-weight:bold;background:#f6f3ee;border-radius:12px;padding:16px;text-align:center;margin:16px 0">${esc(opts.code)}</div>` : ''}
</div>
<p style="font-size:12px;color:#8a8178;margin-top:16px">${esc(opts.footer ?? 'Sent by Ratnakosh.')}</p>
</div></body></html>`;
  const text = [opts.heading, '', ...opts.lines, ...(opts.code ? ['', opts.code] : []), '', opts.footer ?? ''].join('\n').trim();
  return { html, text };
}
