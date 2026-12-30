import { Body, Controller, Get, Headers, HttpCode, NotFoundException, Post } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { StorefrontsService } from '../storefronts/storefronts.service';
import { type AccessHeaders, accessLoginSchema, accessRequestSchema, StoreAccessService } from './access.service';

interface StoreHeaders extends AccessHeaders {
  'x-storefront'?: string;
  'x-storefront-host'?: string;
  host?: string;
}

const linkSchema = z.object({ token: z.string().trim().min(1).max(60) });

/** The door of a private store: asking for access, temporary accounts and links. */
@Public()
@Controller('store/access')
export class StoreAccessController {
  constructor(
    private readonly storefronts: StorefrontsService,
    private readonly access: StoreAccessService,
  ) {}

  private async storefront(h: StoreHeaders) {
    const sf = h['x-storefront']
      ? await this.storefronts.resolveBySlug(h['x-storefront'])
      : await this.storefronts.resolveByHost(h['x-storefront-host'] ?? h.host ?? '');
    if (!sf) throw new NotFoundException('Unknown storefront');
    return sf;
  }

  @Get()
  async state(@Headers() h: StoreHeaders) {
    return this.access.state(await this.storefront(h), h);
  }

  @Post('request')
  @HttpCode(200)
  async request(@Headers() h: StoreHeaders, @Body(new ZodPipe(accessRequestSchema)) body: z.infer<typeof accessRequestSchema>) {
    return this.access.request(await this.storefront(h), h, body);
  }

  @Post('login')
  @HttpCode(200)
  async login(@Headers() h: StoreHeaders, @Body(new ZodPipe(accessLoginSchema)) body: z.infer<typeof accessLoginSchema>) {
    return this.access.login(await this.storefront(h), body.loginId, body.password);
  }

  @Post('link')
  @HttpCode(200)
  async link(@Headers() h: StoreHeaders, @Body(new ZodPipe(linkSchema)) body: z.infer<typeof linkSchema>) {
    return this.access.openLink(await this.storefront(h), body.token);
  }
}
