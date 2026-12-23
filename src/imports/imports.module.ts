import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { ProductsModule } from '../products/products.module';
import { ImportsController } from './imports.controller';
import { ImportsService } from './imports.service';

@Module({
  imports: [MediaModule, ProductsModule],
  controllers: [ImportsController],
  providers: [ImportsService],
  exports: [ImportsService],
})
export class ImportsModule {}
