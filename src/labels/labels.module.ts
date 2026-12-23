import { Module } from '@nestjs/common';
import { LabelItemsController } from './label-items.controller';
import { LabelsController } from './labels.controller';

@Module({ controllers: [LabelsController, LabelItemsController] })
export class LabelsModule {}
