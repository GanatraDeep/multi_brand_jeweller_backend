import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { SuperAdminOnly } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { StorefrontInput, storefrontSchema } from './storefronts.schemas';
import { StorefrontsService } from './storefronts.service';

/** Brand management. Adding a new brand is a POST here; no code change or deploy. */
@Controller('admin/storefronts')
export class StorefrontsController {
  constructor(private readonly storefronts: StorefrontsService) {}

  @Get()
  list() {
    return this.storefronts.list();
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.storefronts.get(id);
  }

  @SuperAdminOnly()
  @Post()
  create(@Body(new ZodPipe(storefrontSchema)) body: StorefrontInput) {
    return this.storefronts.create(body);
  }

  @SuperAdminOnly()
  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(storefrontSchema.partial())) body: Partial<StorefrontInput>) {
    return this.storefronts.update(id, body);
  }
}
