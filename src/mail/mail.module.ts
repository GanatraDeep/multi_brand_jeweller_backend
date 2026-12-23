import { Global, Module } from '@nestjs/common';
import { MailController } from './mail.controller';
import { MailService } from './mail.service';
import { OrderMailer } from './order-mailer';

@Global()
@Module({ controllers: [MailController], providers: [MailService, OrderMailer], exports: [MailService, OrderMailer] })
export class MailModule {}
