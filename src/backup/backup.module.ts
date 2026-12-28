import { Module } from '@nestjs/common';
import { ImportsModule } from '../imports/imports.module';
import { BackupController, BackupPublicController } from './backup.controller';
import { BackupService } from './backup.service';

@Module({ imports: [ImportsModule], controllers: [BackupController, BackupPublicController], providers: [BackupService] })
export class BackupModule {}
