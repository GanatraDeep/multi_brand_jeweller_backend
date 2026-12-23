import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { AuthUser, CurrentUser, Public, SuperAdminOnly } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { BackupService, backupDir, RESTORE_PHRASE, WIPE_PHRASE } from './backup.service';

const MAX_BACKUP_BYTES = 50 * 1024 ** 3;

const accountPassword = z.string().min(1, 'Enter your password').max(200);
const createSchema = z.object({
  includeFiles: z.boolean().default(true),
  password: z.string().min(8, 'Use at least 8 characters').max(200).optional(),
  note: z.string().trim().max(200).optional(),
});
const passwordSchema = z.object({ accountPassword });
const restoreSchema = z.object({
  accountPassword,
  confirm: z.literal(RESTORE_PHRASE, `Type ${RESTORE_PHRASE} to confirm`),
  /** The password the backup itself was protected with. */
  password: z.string().max(200).optional(),
});
const wipeSchema = z.object({
  accountPassword,
  confirm: z.literal(WIPE_PHRASE, `Type ${WIPE_PHRASE} to confirm`),
  code: z.string().trim().optional(),
});

/** Streams an upload to a new file in the backup folder; backups can be far bigger than memory. */
const intoBackupDir = (path: () => string) => ({
  _handleFile(_req: unknown, file: { stream: Readable }, done: (e?: Error | null, info?: { path: string }) => void) {
    const target = path();
    mkdir(backupDir(), { recursive: true })
      .then(() => pipeline(file.stream, createWriteStream(target, { flags: 'wx', mode: 0o600 })))
      .then(
        () => done(null, { path: target }),
        (e: Error) => rm(target, { force: true }).finally(() => done(e)),
      );
  },
  _removeFile(_req: unknown, file: { path?: string }, done: (e: Error | null) => void) {
    if (!file.path) return done(null);
    rm(file.path, { force: true }).then(() => done(null), done);
  },
});

/** Backup, restore and complete wipeout. Super admin only; anything that reveals or replaces data asks for the password again. */
@SuperAdminOnly()
@Controller('admin/backups')
export class BackupController {
  constructor(private readonly backups: BackupService) {}

  @Get()
  overview(@CurrentUser() user: AuthUser) {
    return this.backups.overview(user);
  }

  /** Starts in the background; follow it at /backups/progress/:jobId. */
  @Post()
  create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(createSchema)) body: z.infer<typeof createSchema>) {
    return this.backups.startBackup(user, body);
  }

  /** Adds a downloaded backup file (multipart field "file") to the list. Nothing is restored yet. */
  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { storage: intoBackupDir(BackupService.uploadPath), limits: { fileSize: MAX_BACKUP_BYTES } }))
  upload(@CurrentUser() user: AuthUser, @UploadedFile() file?: { path: string; originalname: string }) {
    if (!file) throw new BadRequestException('Attach a backup in the "file" field');
    return this.backups.addUploaded(user, file.path, file.originalname);
  }

  @Post(':id/download')
  @HttpCode(200)
  async download(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(passwordSchema)) body: z.infer<typeof passwordSchema>,
  ) {
    await this.backups.confirmPassword(user, body.accountPassword);
    return this.backups.downloadLink(user, id);
  }

  @Post(':id/delete')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(passwordSchema)) body: z.infer<typeof passwordSchema>,
  ) {
    await this.backups.confirmPassword(user, body.accountPassword);
    await this.backups.remove(user, id);
  }

  @Post(':id/restore')
  async restore(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(restoreSchema)) body: z.infer<typeof restoreSchema>,
  ) {
    await this.backups.confirmPassword(user, body.accountPassword);
    return this.backups.startRestore(user, id, body.password || undefined);
  }

  /** First step of a wipeout: checks the password and emails a code. */
  @Post('wipe/code')
  @HttpCode(200)
  async wipeCode(@CurrentUser() user: AuthUser, @Body(new ZodPipe(passwordSchema)) body: z.infer<typeof passwordSchema>) {
    await this.backups.confirmPassword(user, body.accountPassword);
    return this.backups.sendWipeCode(user);
  }

  /** Second step: password, typed phrase and the emailed code. Starts a countdown that can be cancelled. */
  @Post('wipe')
  async wipe(@CurrentUser() user: AuthUser, @Body(new ZodPipe(wipeSchema)) body: z.infer<typeof wipeSchema>) {
    await this.backups.confirmPassword(user, body.accountPassword);
    await this.backups.confirmWipeCode(user, body.code);
    return this.backups.startWipe(user);
  }

  @Post('job/:jobId/cancel')
  @HttpCode(204)
  cancel(@Param('jobId', ParseUUIDPipe) jobId: string) {
    this.backups.cancel(jobId);
  }
}

/** Reached without a sign-in: the tables are locked and accounts replaced while a job runs. Ids and tokens are secret. */
@Public()
@Controller('backups')
export class BackupPublicController {
  constructor(private readonly backups: BackupService) {}

  @Get('progress/:jobId')
  progress(@Param('jobId', ParseUUIDPipe) jobId: string) {
    return this.backups.progress(jobId);
  }

  @Get('download/:token')
  async download(@Param('token') token: string, @Res() res: Response) {
    const { path, filename } = await this.backups.openDownload(token);
    res.setHeader('Cache-Control', 'no-store');
    res.download(path, filename, { dotfiles: 'allow' });
  }
}
