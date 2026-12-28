import { Module } from '@nestjs/common';
import { BlogController } from './blog.controller';
import { DiscountsController } from './discounts.controller';
import { StorefrontsController } from './storefronts.controller';
import { StorefrontsService } from './storefronts.service';
import { StudioController } from './studio.controller';

@Module({
  controllers: [StorefrontsController, StudioController, BlogController, DiscountsController],
  providers: [StorefrontsService],
  exports: [StorefrontsService],
})
export class StorefrontsModule {}
