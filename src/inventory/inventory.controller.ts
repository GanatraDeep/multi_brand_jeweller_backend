import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { InventoryService } from './inventory.service';

const stockQuery = z.object({
  search: z.string().optional(),
  categoryId: z.uuid().optional(),
  outOfStock: z.stringbool().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const movementQuery = z.object({
  variantId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller('admin/inventory')
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  @RequirePermission(PERMISSIONS.inventoryRead)
  @Get('stock')
  stock(@Query(new ZodPipe(stockQuery)) q: z.infer<typeof stockQuery>) {
    return this.inventory.stockList(q);
  }

  @RequirePermission(PERMISSIONS.inventoryRead)
  @Get('movements')
  movements(@Query(new ZodPipe(movementQuery)) q: z.infer<typeof movementQuery>) {
    return this.inventory.movements(q);
  }
}
