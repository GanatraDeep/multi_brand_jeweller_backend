import { Module } from '@nestjs/common';
import { CatalogueBuilder } from './catalogue-builder.service';
import { CataloguesController, PublicCataloguesController } from './catalogues.controller';
import { CataloguesService } from './catalogues.service';

@Module({
  controllers: [CataloguesController, PublicCataloguesController],
  providers: [CataloguesService, CatalogueBuilder],
  exports: [CataloguesService, CatalogueBuilder],
})
export class CataloguesModule {}
