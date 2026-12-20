import { Module } from '@nestjs/common';
import { BlogController } from './blog.controller';
import { StorefrontsController } from './storefronts.controller';
import { StorefrontsService } from './storefronts.service';
import { StudioController } from './studio.controller';

@Module({
  controllers: [StorefrontsController, StudioController, BlogController],
  providers: [StorefrontsService],
  exports: [StorefrontsService],
})
export class StorefrontsModule {}
