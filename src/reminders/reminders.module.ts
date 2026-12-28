import { Module } from '@nestjs/common';
import { ReportsModule } from '../reports/reports.module';
import { RemindersController } from './reminders.controller';
import { RemindersService } from './reminders.service';

@Module({ imports: [ReportsModule], controllers: [RemindersController], providers: [RemindersService], exports: [RemindersService] })
export class RemindersModule {}
