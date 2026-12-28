import { Module } from '@nestjs/common';
import { AffiliatesModule } from '../affiliates/affiliates.module';
import { BooksAccess } from './access';
import { AccountingController } from './accounting.controller';
import { BankService } from './bank.service';
import { GstReports } from './gst-report.service';
import { NotesService } from './notes.service';
import { BooksReports } from './reports.service';
import { BooksSettings } from './settings.service';
import { BooksSync } from './sync.service';
import { VouchersService } from './vouchers.service';

@Module({
  imports: [AffiliatesModule],
  controllers: [AccountingController],
  providers: [BooksAccess, BooksSync, BooksReports, BooksSettings, VouchersService, NotesService, BankService, GstReports],
})
export class AccountingModule {}
