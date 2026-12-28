import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccountingModule } from './accounting/accounting.module';
import { AffiliatesModule } from './affiliates/affiliates.module';
import { AuthModule } from './auth/auth.module';
import { BackupModule } from './backup/backup.module';
import { CatalogModule } from './catalog/catalog.module';
import { CataloguesModule } from './catalogues/catalogues.module';
import { CompaniesModule } from './companies/companies.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { HealthController } from './health/health.controller';
import { InventoryModule } from './inventory/inventory.module';
import { LabelsModule } from './labels/labels.module';
import { MediaModule } from './media/media.module';
import { CustomersModule } from './customers/customers.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { ImportsModule } from './imports/imports.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { InvoicesModule } from './invoices/invoices.module';
import { HrModule } from './hr/hr.module';
import { MailModule } from './mail/mail.module';
import { PayrollModule } from './payroll/payroll.module';
import { RemindersModule } from './reminders/reminders.module';
import { ReportsModule } from './reports/reports.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProductsModule } from './products/products.module';
import { PurchasesModule } from './purchases/purchases.module';
import { SalesModule } from './sales/sales.module';
import { ShippingModule } from './shipping/shipping.module';
import { StoreModule } from './store/store.module';
import { StorefrontsModule } from './storefronts/storefronts.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    AuthModule,
    CompaniesModule,
    StorefrontsModule,
    UsersModule,
    CatalogModule,
    ProductsModule,
    InventoryModule,
    PurchasesModule,
    SalesModule,
    AccountingModule,
    AffiliatesModule,
    ShippingModule,
    StoreModule,
    DashboardModule,
    BackupModule,
    LabelsModule,
    MediaModule,
    CustomersModule,
    ApprovalsModule,
    ImportsModule,
    ReportsModule,
    RemindersModule,
    InvoicesModule,
    HrModule,
    PayrollModule,
    MailModule,
    CataloguesModule,
    IntegrationsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
