import { Module } from '@nestjs/common';
import { StorefrontsController } from './storefronts.controller';
import { StorefrontsService } from './storefronts.service';
import { StudioController } from './studio.controller';

@Module({ controllers: [StorefrontsController, StudioController], providers: [StorefrontsService], exports: [StorefrontsService] })
export class StorefrontsModule {}
