import { randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import bcrypt from 'bcryptjs';
import type { Affiliate } from '../generated/prisma/client';
import { emailLayout, MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import type { RegisterInput } from './affiliates.schemas';
import { AffiliatesService, passwordChange, type Store } from './affiliates.service';

const MAX_TRIES = 5;
const LOCK_MINUTES = 15;
const CODE_MINUTES = 15;

/** Affiliates sign in to their own panel, on the website of the brand they joined, with an email and password. */
@Injectable()
export class AffiliateAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly mail: MailService,
    private readonly affiliates: AffiliatesService,
  ) {}

  async register(sf: Store, input: RegisterInput) {
    const program = await this.affiliates.program(sf.id);
    if (!program.enabled || !program.selfRegister) throw new ForbiddenException('This brand is not taking applications on its website');
    const status = program.autoApprove ? 'ACTIVE' : 'PENDING';
    return this.session(await this.affiliates.create(sf, { ...input, status, selfRegistered: true }));
  }

  async login(sf: Store, email: string, password: string) {
    const wrong = new UnauthorizedException('Wrong email or password');
    const a = await this.prisma.affiliate.findUnique({ where: { storefrontId_email: { storefrontId: sf.id, email } } });
    if (!a) throw wrong;
    if (a.lockedUntil && a.lockedUntil > new Date())
      throw new HttpException(`Too many tries. Wait ${LOCK_MINUTES} minutes or reset your password.`, HttpStatus.TOO_MANY_REQUESTS);
    if (!(await bcrypt.compare(password, a.passwordHash))) {
      const { failedLogins } = await this.prisma.affiliate.update({ where: { id: a.id }, data: { failedLogins: { increment: 1 } } });
      if (failedLogins >= MAX_TRIES)
        await this.prisma.affiliate.update({
          where: { id: a.id },
          data: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) },
        });
      throw wrong;
    }
    return this.session(
      await this.prisma.affiliate.update({ where: { id: a.id }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } }),
    );
  }

  /** Emails a reset code. Answers the same whether or not the email is known. */
  async forgot(sf: Store, email: string) {
    if (!(await this.mail.canSend('PASSWORD_RESET')))
      throw new ConflictException(`Password reset by email is not set up. Ask ${sf.name} to set a new password for you.`);
    const a = await this.prisma.affiliate.findUnique({ where: { storefrontId_email: { storefrontId: sf.id, email } } });
    const sentAgo = a?.resetExpiresAt ? Date.now() - (a.resetExpiresAt.getTime() - CODE_MINUTES * 60_000) : Number.POSITIVE_INFINITY;
    if (!a || sentAgo < 60_000) return { sent: true };
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.prisma.affiliate.update({
      where: { id: a.id },
      data: {
        resetCodeHash: await bcrypt.hash(code, 8),
        resetExpiresAt: new Date(Date.now() + CODE_MINUTES * 60_000),
        resetAttempts: 0,
      },
    });
    const content = emailLayout({
      brand: sf.name,
      heading: 'Reset your affiliate password',
      lines: [`Enter this code to choose a new password. It works for ${CODE_MINUTES} minutes.`],
      code,
      footer: 'If you did not ask for this, you can ignore this email.',
    });
    // In the background, so the time it takes says nothing about whether the email is known.
    void this.mail.trySend('PASSWORD_RESET', { to: a.email, subject: `${code} is your ${sf.name} code`, ...content });
    return { sent: true };
  }

  async reset(sf: Store, email: string, code: string, password: string) {
    const a = await this.prisma.affiliate.findUnique({ where: { storefrontId_email: { storefrontId: sf.id, email } } });
    const expired = new UnauthorizedException('That code is not right or has expired');
    if (!a?.resetCodeHash || !a.resetExpiresAt || a.resetExpiresAt < new Date() || a.resetAttempts >= MAX_TRIES) throw expired;
    // Counted before it is checked, so many guesses at once don't slip through.
    await this.prisma.affiliate.update({ where: { id: a.id }, data: { resetAttempts: { increment: 1 } } });
    if (!(await bcrypt.compare(code, a.resetCodeHash))) throw expired;
    return this.session(await this.prisma.affiliate.update({ where: { id: a.id }, data: await passwordChange(password) }));
  }

  async changePassword(a: Affiliate, current: string, next: string) {
    if (!(await bcrypt.compare(current, a.passwordHash))) throw new BadRequestException('Your current password is not right');
    return this.session(await this.prisma.affiliate.update({ where: { id: a.id }, data: await passwordChange(next) }));
  }

  private async session(a: Affiliate) {
    return {
      token: await this.jwt.signAsync({ sub: a.id, sf: a.storefrontId, v: a.tokenVersion, typ: 'affiliate' }),
      affiliate: { name: a.name, status: a.status },
    };
  }

  /** The signed-in affiliate of this brand, whatever their status. */
  async require(sf: { id: string }, header?: string): Promise<Affiliate> {
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const p = token ? await this.jwt.verifyAsync<{ sub: string; sf: string; v: number; typ: string }>(token).catch(() => null) : null;
    const a =
      p?.typ === 'affiliate' && p.sf === sf.id
        ? await this.prisma.affiliate.findFirst({ where: { id: p.sub, storefrontId: sf.id } })
        : null;
    if (!a || a.tokenVersion !== p!.v) throw new UnauthorizedException('Please sign in again');
    return a;
  }
}
