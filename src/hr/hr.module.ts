import { Module } from '@nestjs/common';
import { HrController } from './hr.controller';
import { HrService } from './hr.service';
import { PayrollModule } from '../payroll/payroll.module';

@Module({ imports: [PayrollModule], controllers: [HrController], providers: [HrService] })
export class HrModule {}
