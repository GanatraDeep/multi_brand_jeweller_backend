import { Module } from '@nestjs/common';
import { PayrollReportService } from './payroll-report.service';
import { PayrollController } from './payroll.controller';
import { PayrollService } from './payroll.service';

@Module({ controllers: [PayrollController], providers: [PayrollService, PayrollReportService], exports: [PayrollService] })
export class PayrollModule {}
