import { Module } from '@nestjs/common';
import { StorefrontsModule } from '../storefronts/storefronts.module';
import { CartService } from './cart.service';
import { StoreController } from './store.controller';

@Module({ imports: [StorefrontsModule], controllers: [StoreController], providers: [CartService], exports: [CartService] })
export class StoreModule {}
