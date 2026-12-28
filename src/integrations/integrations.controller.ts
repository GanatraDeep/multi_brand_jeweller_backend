import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { SuperAdminOnly } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { Dispatcher } from './dispatcher.service';
import { deliveryQuerySchema, type IntegrationInput, integrationSchema, playgroundSchema, sampleQuerySchema } from './integration.schemas';
import { IntegrationsService } from './integrations.service';
import { PRESETS } from './presets';
import { FILTERS } from './template';

const activeSchema = z.object({ isActive: z.boolean() });

/** Calls to outside APIs when things happen here: WhatsApp providers, CRMs, any webhook. Owner only. */
@SuperAdminOnly()
@Controller('admin/integrations')
export class IntegrationsController {
  constructor(
    private readonly integrations: IntegrationsService,
    private readonly dispatcher: Dispatcher,
  ) {}

  @Get()
  list() {
    return this.integrations.list();
  }

  /** Events with example data, ready-made setups and filters, for the editor. */
  @Get('meta')
  meta() {
    return {
      events: this.integrations.events(),
      presets: PRESETS,
      filters: Object.entries(FILTERS).map(([name, f]) => ({ name, help: f.help })),
    };
  }

  @Get('sample')
  sample(@Query(new ZodPipe(sampleQuerySchema)) q: z.infer<typeof sampleQuerySchema>) {
    return this.integrations.sample(q.event, !!q.real);
  }

  @Post('preview')
  @HttpCode(200)
  preview(@Body(new ZodPipe(playgroundSchema)) body: z.infer<typeof playgroundSchema>) {
    return this.integrations.preview(body);
  }

  @Post('test')
  @HttpCode(200)
  test(@Body(new ZodPipe(playgroundSchema)) body: z.infer<typeof playgroundSchema>) {
    return this.integrations.test(body);
  }

  @Get('deliveries')
  deliveries(@Query(new ZodPipe(deliveryQuerySchema)) q: z.infer<typeof deliveryQuerySchema>) {
    return this.integrations.deliveries(q);
  }

  @Get('deliveries/:id')
  delivery(@Param('id', ParseUUIDPipe) id: string) {
    return this.integrations.delivery(id);
  }

  @Post('deliveries/:id/resend')
  @HttpCode(200)
  async resend(@Param('id', ParseUUIDPipe) id: string) {
    const d = await this.integrations.resend(id);
    void this.dispatcher.tick();
    return d;
  }

  @Post('deliveries/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id', ParseUUIDPipe) id: string) {
    return this.integrations.cancel(id);
  }

  @Post()
  create(@Body(new ZodPipe(integrationSchema)) body: IntegrationInput) {
    return this.integrations.create(body);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.integrations.get(id);
  }

  /** Secrets left out keep their saved value. */
  @Put(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(integrationSchema)) body: IntegrationInput) {
    return this.integrations.update(id, body);
  }

  @Patch(':id/active')
  setActive(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(activeSchema)) body: z.infer<typeof activeSchema>) {
    return this.integrations.setActive(id, body.isActive);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.integrations.remove(id);
  }
}
