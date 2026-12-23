import { Module } from '@nestjs/common';
import { CataloguesModule } from '../catalogues/catalogues.module';
import { Dispatcher } from './dispatcher.service';
import { IntegrationsController } from './integrations.controller';
import { IntegrationsService } from './integrations.service';

@Module({
  imports: [CataloguesModule],
  controllers: [IntegrationsController],
  providers: [IntegrationsService, Dispatcher],
  exports: [Dispatcher],
})
export class IntegrationsModule {}
