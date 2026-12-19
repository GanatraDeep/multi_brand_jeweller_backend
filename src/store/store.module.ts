import { Module } from '@nestjs/common';
import { StorefrontsModule } from '../storefronts/storefronts.module';
import { StoreController } from './store.controller';

@Module({ imports: [StorefrontsModule], controllers: [StoreController] })
export class StoreModule {}
