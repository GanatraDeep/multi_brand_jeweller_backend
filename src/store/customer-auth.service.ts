import { randomInt } from 'node:crypto';
import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { emailLayout, MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

interface StoreRef {
  id: string;
  name: string;
  companyId: string;
}

const CODE_MINUTES = 10;

/** Website customers sign in with a code sent to their email; no passwords to remember. */
@Injectable()
export class CustomerAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly mail: MailService,
  ) {}

  async sendCode(sf: StoreRef, rawEmail: string) {
    const email = rawEmail.trim().toLowerCase();
    const recent = await this.prisma.customerCode.findFirst({
      where: { storefrontId: sf.id, email, createdAt: { gt: new Date(Date.now() - 60_000) } },
    });
    if (recent) throw new HttpException('Please wait a minute before asking for another code', HttpStatus.TOO_MANY_REQUESTS);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.prisma.customerCode.create({
      data: {
        storefrontId: sf.id,
        email,
        codeHash: await bcrypt.hash(code, 8),
        expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000),
      },
    });
    const content = emailLayout({
      brand: sf.name,
      heading: `Your ${sf.name} sign-in code`,
      lines: [`Enter this code to sign in. It works for ${CODE_MINUTES} minutes.`],
      code,
      footer: `If you did not ask for this, you can ignore this email.`,
    });
    await this.mail.send('LOGIN_CODE', { to: email, subject: `${code} is your ${sf.name} code`, ...content });
    return { sent: true };
  }

  async verify(sf: StoreRef, rawEmail: string, code: string) {
    const email = rawEmail.trim().toLowerCase();
    const row = await this.prisma.customerCode.findFirst({
      where: { storefrontId: sf.id, email, usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!row || row.attempts >= 5) throw new UnauthorizedException('This code has expired. Ask for a new one.');
    if (!(await bcrypt.compare(code.trim(), row.codeHash))) {
      await this.prisma.customerCode.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
      throw new UnauthorizedException('That code is not right');
    }
    await this.prisma.customerCode.update({ where: { id: row.id }, data: { usedAt: new Date() } });
    const customer =
      (await this.prisma.customer.findFirst({
        where: { storefrontId: sf.id, email: { equals: email, mode: 'insensitive' } },
        orderBy: { createdAt: 'asc' },
      })) ??
      (await this.prisma.customer.create({
        data: { companyId: sf.companyId, storefrontId: sf.id, email, name: email.split('@')[0]! },
      }));
    return { token: await this.tokenFor(customer.id, sf.id), customer: present(customer) };
  }

  /** `version` is set for temporary accounts, whose sign-ins end when they get a new password. */
  tokenFor(customerId: string, storefrontId: string, version?: number) {
    return this.jwt.signAsync({ sub: customerId, sf: storefrontId, typ: 'customer', ...(version !== undefined && { v: version }) });
  }

  /** The signed-in customer of this brand, from the Authorization header; null for guests. */
  async fromHeader(sf: { id: string }, header?: string) {
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) return null;
    try {
      const p = await this.jwt.verifyAsync<{ sub: string; sf: string; typ: string; v?: number }>(token);
      if (p.typ !== 'customer' || p.sf !== sf.id) return null;
      return await this.prisma.customer.findFirst({
        where: {
          id: p.sub,
          storefrontId: sf.id,
          ...(p.v !== undefined && { access: { is: { tokenVersion: p.v } } }),
        },
      });
    } catch {
      return null;
    }
  }

  async require(sf: { id: string }, header?: string) {
    const c = await this.fromHeader(sf, header);
    if (!c) throw new UnauthorizedException('Please sign in again');
    return c;
  }
}

export function present(c: { id: string; name: string; email: string | null; phone: string | null; address: string | null }) {
  return { id: c.id, name: c.name, email: c.email, phone: c.phone, address: c.address };
}
