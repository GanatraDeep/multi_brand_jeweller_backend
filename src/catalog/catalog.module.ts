import { Module } from '@nestjs/common';
import { CatalogueSettingsController } from './catalogue-settings.controller';
import { CategoriesController } from './categories.controller';

@Module({ controllers: [CategoriesController, CatalogueSettingsController] })
export class CatalogModule {}
