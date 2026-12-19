import { BadRequestException, Body, Controller, Post, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { z } from 'zod';
import { RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { MAX_UPLOAD_BYTES, MediaService } from './media.service';

const importSchema = z.object({ url: z.url() });

/** Where browsers reach /media: MEDIA_PUBLIC_URL in production, otherwise the host this request came to. */
export function baseUrl(req: Request) {
  return process.env.MEDIA_PUBLIC_URL ?? `${req.protocol}://${req.get('host')}`;
}

@Controller('admin/media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  /** Upload from the device (multipart field "file"). Any size up to 40 MB; stored as compressed WebP. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  upload(@UploadedFile() file: { buffer: Buffer } | undefined, @Req() req: Request) {
    if (!file) throw new BadRequestException('Attach an image in the "file" field');
    return this.media.store(file.buffer, baseUrl(req));
  }

  /** The server downloads a public image link and stores it as compressed WebP. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('import')
  import(@Body(new ZodPipe(importSchema)) body: z.infer<typeof importSchema>, @Req() req: Request) {
    return this.media.importUrl(body.url, baseUrl(req));
  }
}
