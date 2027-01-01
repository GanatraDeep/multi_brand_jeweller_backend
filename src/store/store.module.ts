import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { CartsController } from '../carts/carts.controller';
import { CartsService } from '../carts/carts.service';
import { SalesModule } from '../sales/sales.module';
import { StorefrontsModule } from '../storefronts/storefronts.module';
import { AccessAdminController, AccessSummaryController } from './access-admin.controller';
import { StoreAccessController } from './access.controller';
import { StoreAccessService } from './access.service';
import { CartService } from './cart.service';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';
import { CustomerAuthService } from './customer-auth.service';
import { OrderRequestsService } from './order-requests.service';
import { StoreController } from './store.controller';

@Module({
  imports: [
    StorefrontsModule,
    SalesModule,
    // Customer sign-ins use their own key, so a customer token can never open the admin.
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: `${config.getOrThrow<string>('JWT_SECRET')}:customer`,
        signOptions: { expiresIn: '30d' },
      }),
    }),
  ],
  controllers: [
    StoreController,
    CheckoutController,
    StoreAccessController,
    CartsController,
    AccessAdminController,
    AccessSummaryController,
  ],
  providers: [CartService, CartsService, CheckoutService, CustomerAuthService, StoreAccessService, OrderRequestsService],
  exports: [CartService],
})
export class StoreModule {}
