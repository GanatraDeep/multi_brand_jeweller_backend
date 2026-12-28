import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { StorefrontsModule } from '../storefronts/storefronts.module';
import { AffiliateAuthService } from './affiliate-auth.service';
import { AffiliatePanelController } from './affiliate-panel.controller';
import { AffiliatesController } from './affiliates.controller';
import { AffiliatesService } from './affiliates.service';
import { AffiliateLedger } from './ledger.service';

@Module({
  imports: [
    StorefrontsModule,
    // Affiliates sign in with their own key, so their token opens neither the admin nor a customer account.
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: `${config.getOrThrow<string>('JWT_SECRET')}:affiliate`,
        signOptions: { expiresIn: '30d' },
      }),
    }),
  ],
  controllers: [AffiliatesController, AffiliatePanelController],
  providers: [AffiliatesService, AffiliateAuthService, AffiliateLedger],
  exports: [AffiliateLedger],
})
export class AffiliatesModule {}
