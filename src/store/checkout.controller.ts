import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  type RawBodyRequest,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { CartsService } from '../carts/carts.service';
import { Public } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { StorefrontsService } from '../storefronts/storefronts.service';
import { StoreAccessService } from './access.service';
import { type CheckoutInput, CheckoutService, checkoutSchema } from './checkout.service';
import { CustomerAuthService, present } from './customer-auth.service';
import { type OrderRequestInput, OrderRequestsService, orderRequestSchema } from './order-requests.service';

interface StoreHeaders {
  'x-storefront'?: string;
  'x-storefront-host'?: string;
  host?: string;
  authorization?: string;
  /** Token of the link that opened a private store for this visitor. */
  'x-store-access'?: string;
  /** Set by the website when the shopper came through an affiliate's link. */
  'x-affiliate-ref'?: string;
  /** "desktop-app" when the order comes from the brand's desktop app (PRD §11, §46). */
  'x-sale-channel'?: string;
}

const quoteSchema = z.object({
  items: checkoutSchema.shape.items,
  code: z.string().trim().max(30).nullable().optional(),
  paymentMethod: checkoutSchema.shape.paymentMethod.optional(),
  /** At checkout, so first-order and per-customer limits are checked before the order is placed. */
  email: z.email().max(120).optional(),
});
const cartSyncSchema = z.object({
  token: z.string().trim().max(60).optional(),
  items: z.array(z.object({ sku: z.string().trim().min(1).max(60), quantity: z.number().int().min(1).max(999) })).max(100),
  code: z.string().trim().max(30).nullable().optional(),
});
const emailSchema = z.object({ email: z.email().max(120) });
const verifySchema = z.object({
  email: z.email().max(120),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code'),
});
const profileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  phone: z.string().trim().max(20).optional(),
  address: z.string().trim().max(400).optional(),
});
const razorpaySchema = z.object({
  orderId: z.string().min(1).max(60),
  paymentId: z.string().min(1).max(60),
  signature: z.string().min(1).max(200),
});

/** Bag, checkout, payments and customer accounts of every brand's website. */
@Public()
@Controller('store')
export class CheckoutController {
  constructor(
    private readonly storefronts: StorefrontsService,
    private readonly checkout: CheckoutService,
    private readonly customers: CustomerAuthService,
    private readonly prisma: PrismaService,
    private readonly carts: CartsService,
    private readonly access: StoreAccessService,
    private readonly requests: OrderRequestsService,
  ) {}

  private async storefront(h: StoreHeaders) {
    const sf = h['x-storefront']
      ? await this.storefronts.resolveBySlug(h['x-storefront'])
      : await this.storefronts.resolveByHost(h['x-storefront-host'] ?? h.host ?? '');
    if (!sf) throw new NotFoundException('Unknown storefront');
    return sf;
  }

  /** Prices a bag with today's prices and offers, the shopper's history and the delivery charge. */
  @Post('cart/quote')
  @HttpCode(200)
  async quote(@Headers() h: StoreHeaders, @Body(new ZodPipe(quoteSchema)) body: z.infer<typeof quoteSchema>) {
    const sf = await this.storefront(h);
    const customer =
      (await this.access.require(sf, h)).customer ??
      (body.email
        ? await this.prisma.customer.findFirst({
            where: { storefrontId: sf.id, email: { equals: body.email, mode: 'insensitive' } },
            orderBy: { createdAt: 'asc' },
          })
        : null);
    return this.checkout.quote(sf, body.items, body.code, body.paymentMethod, customer);
  }

  /** The shopper's saved cart: their own when signed in (merged with this browser's), or this browser's. */
  @Get('cart')
  async cart(@Headers() h: StoreHeaders, @Query('token') token?: string) {
    const sf = await this.storefront(h);
    const { customer } = await this.access.require(sf, h);
    return this.carts.load(sf, token?.slice(0, 60), customer?.id);
  }

  /** Saves the bag after every change, so it follows the shopper and the admin can see it. */
  @Post('cart')
  @HttpCode(200)
  async saveCart(@Headers() h: StoreHeaders, @Body(new ZodPipe(cartSyncSchema)) body: z.infer<typeof cartSyncSchema>) {
    const sf = await this.storefront(h);
    const { customer } = await this.access.require(sf, h);
    return this.carts.sync(sf, body.token, customer?.id, body.items, body.code);
  }

  @Post('checkout')
  async place(@Headers() h: StoreHeaders, @Body(new ZodPipe(checkoutSchema)) body: CheckoutInput) {
    const sf = await this.storefront(h);
    const { customer } = await this.access.require(sf, h);
    if (sf.isPrivate) throw new BadRequestException('Send your bag as an order request. This brand confirms every order first.');
    return this.checkout.place(
      sf,
      body,
      customer,
      h['x-affiliate-ref']?.slice(0, 20),
      h['x-sale-channel'] === 'desktop-app' ? 'DESKTOP_APP' : 'WEBSITE',
    );
  }

  /** Private brands: the bag goes to the brand, which accepts it before it becomes an order. */
  @Post('order-requests')
  async requestOrder(@Headers() h: StoreHeaders, @Body(new ZodPipe(orderRequestSchema)) body: OrderRequestInput) {
    const sf = await this.storefront(h);
    if (!sf.isPrivate) throw new BadRequestException('Orders on this website are placed at checkout');
    const { customer, link } = await this.access.require(sf, h);
    return this.requests.create(sf, body, customer, link?.id ?? null);
  }

  @Get('order-requests/:token')
  async orderRequest(@Headers() h: StoreHeaders, @Param('token') token: string) {
    return this.requests.view(await this.storefront(h), token);
  }

  @Get('orders/:token')
  async order(@Headers() h: StoreHeaders, @Param('token') token: string) {
    return this.checkout.view(await this.storefront(h), token);
  }

  @Post('orders/:token/cancel')
  @HttpCode(200)
  async cancel(
    @Headers() h: StoreHeaders,
    @Param('token') token: string,
    @Body(new ZodPipe(z.object({ reason: z.string().trim().min(2).max(300) }))) body: { reason: string },
  ) {
    return this.checkout.cancel(await this.storefront(h), token, body.reason);
  }

  @Post('orders/:token/razorpay')
  @HttpCode(200)
  async razorpay(
    @Headers() h: StoreHeaders,
    @Param('token') token: string,
    @Body(new ZodPipe(razorpaySchema)) body: z.infer<typeof razorpaySchema>,
  ) {
    return this.checkout.confirmRazorpay(await this.storefront(h), token, body);
  }

  /** Set this URL as the webhook in the Razorpay dashboard, with the same secret as in the studio. */
  @Post('razorpay/webhook/:slug')
  @HttpCode(200)
  async webhook(@Param('slug') slug: string, @Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature?: string) {
    return this.checkout.webhook(await this.storefront({ 'x-storefront': slug }), req.rawBody, signature);
  }

  @Post('account/code')
  @HttpCode(200)
  async sendCode(@Headers() h: StoreHeaders, @Body(new ZodPipe(emailSchema)) body: z.infer<typeof emailSchema>) {
    return this.customers.sendCode(await this.storefront(h), body.email);
  }

  @Post('account/verify')
  @HttpCode(200)
  async verify(@Headers() h: StoreHeaders, @Body(new ZodPipe(verifySchema)) body: z.infer<typeof verifySchema>) {
    return this.customers.verify(await this.storefront(h), body.email, body.code);
  }

  @Get('account')
  async account(@Headers() h: StoreHeaders) {
    const sf = await this.storefront(h);
    const c = await this.customers.require(sf, h.authorization);
    return { customer: present(c), orders: await this.checkout.orders(sf, c.id), requests: await this.requests.ofCustomer(sf, c.id) };
  }

  @Patch('account')
  async updateAccount(@Headers() h: StoreHeaders, @Body(new ZodPipe(profileSchema)) body: z.infer<typeof profileSchema>) {
    const sf = await this.storefront(h);
    const c = await this.customers.require(sf, h.authorization);
    return present(await this.prisma.customer.update({ where: { id: c.id }, data: body }));
  }
}
