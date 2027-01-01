import { BadRequestException, HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import bcrypt from 'bcryptjs';
import { randomInt } from 'node:crypto';
import type { OneTimeCodePurpose } from '../generated/prisma/client';
import { emailLayout, MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

/** A sign-in ends after this many days without using the admin; using it starts the count again. */
export const SESSION_DAYS = 30;
const DAY_SECONDS = 24 * 3600;

const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const RESEND_SECONDS = 60;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly mail: MailService,
  ) {}

  private async token(user: { id: string; tokenVersion: number }) {
    return { accessToken: await this.jwt.signAsync({ sub: user.id, v: user.tokenVersion }) };
  }

  /** A fresh token for someone already signed in, at most once a day; undefined while theirs is still new. */
  async renew(userId: string, authorization: string) {
    const { exp } = this.jwt.decode<{ exp: number }>(authorization.slice('Bearer '.length));
    if (exp - Date.now() / 1000 > (SESSION_DAYS - 1) * DAY_SECONDS) return undefined;
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, tokenVersion: true } });
    return (await this.token(user)).accessToken;
  }

  /** Saves a new password and signs the user out everywhere; the returned token is for the device that changed it. */
  private async setPassword(userId: string, password: string) {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: await bcrypt.hash(password, 10), tokenVersion: { increment: 1 } },
    });
    return this.token(user);
  }

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (!user?.isActive || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return this.token(user);
  }

  /** Which email-based sign-in options the login page can offer. */
  async options() {
    const [reset, login] = await Promise.all([this.mail.canSend('PASSWORD_RESET'), this.mail.canSend('LOGIN_CODE')]);
    return { passwordReset: reset, loginCode: login };
  }

  /**
   * Emails a 6-digit code. Answers the same whether or not the email exists, so nobody can probe for accounts.
   * Fails only when email isn't set up, or when asked again within a minute.
   */
  async sendCode(email: string, purpose: OneTimeCodePurpose) {
    const mailPurpose = purpose === 'LOGIN' ? 'LOGIN_CODE' : 'PASSWORD_RESET';
    if (!(await this.mail.canSend(mailPurpose))) {
      throw new HttpException('Email is not set up yet. Ask the owner to reset your password.', HttpStatus.SERVICE_UNAVAILABLE);
    }
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (!user?.isActive) return { sent: true };
    const recent = await this.prisma.oneTimeCode.findFirst({
      where: { userId: user.id, purpose, createdAt: { gt: new Date(Date.now() - RESEND_SECONDS * 1000) } },
    });
    if (recent) throw new HttpException('A code was just sent. Wait a minute before asking again.', HttpStatus.TOO_MANY_REQUESTS);

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.prisma.$transaction([
      // Only the newest code works.
      this.prisma.oneTimeCode.updateMany({ where: { userId: user.id, purpose, usedAt: null }, data: { usedAt: new Date() } }),
      this.prisma.oneTimeCode.create({
        data: {
          userId: user.id,
          purpose,
          codeHash: await bcrypt.hash(code, 8),
          expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000),
        },
      }),
    ]);
    const reset = purpose === 'PASSWORD_RESET';
    const body = emailLayout({
      heading: reset ? 'Reset your password' : 'Your sign-in code',
      lines: [
        `Hi ${user.name},`,
        reset ? 'Use this code to set a new password for Ratnakosh.' : 'Use this code to sign in to Ratnakosh.',
        `It works for ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.`,
      ],
      code,
    });
    await this.mail.send(mailPurpose, {
      to: user.email,
      subject: reset ? `${code} is your password reset code` : `${code} is your sign-in code`,
      ...body,
    });
    return { sent: true };
  }

  /** Checks a code and marks it used. Wrong guesses count; after 5 the code stops working. */
  private async useCode(email: string, purpose: OneTimeCodePurpose, code: string) {
    const invalid = new BadRequestException('That code is wrong or has expired. Ask for a new one.');
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (!user?.isActive) throw invalid;
    const row = await this.prisma.oneTimeCode.findFirst({
      where: { userId: user.id, purpose, usedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: MAX_ATTEMPTS } },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) throw invalid;
    if (!(await bcrypt.compare(code, row.codeHash))) {
      await this.prisma.oneTimeCode.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
      throw invalid;
    }
    await this.prisma.oneTimeCode.update({ where: { id: row.id }, data: { usedAt: new Date() } });
    return user;
  }

  async resetPassword(email: string, code: string, password: string) {
    const user = await this.useCode(email, 'PASSWORD_RESET', code);
    return this.setPassword(user.id, password);
  }

  async loginWithCode(email: string, code: string) {
    const user = await this.useCode(email, 'LOGIN', code);
    return this.token(user);
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) throw new BadRequestException('Current password is wrong');
    return this.setPassword(userId, newPassword);
  }
}
