import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { z } from 'zod';
import { type AuthUser, CurrentUser, RequirePermission, SuperAdminOnly } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { istDay } from '../payroll/dates';
import { BankService, bankQuerySchema, matchSchema } from './bank.service';
import { balanceSheets, dayBookSheets, gstSheets, ledgerSheets, profitSheets, sendWorkbook, trialSheets } from './exports';
import { GstReports, gstCloseSchema } from './gst-report.service';
import { billGstSchema, type NoteInput, NotesService, noteQuerySchema, noteSchema, refundSchema } from './notes.service';
import { BooksReports, yearOf, yearRange } from './reports.service';
import { accountPatchSchema, accountSchema, BooksSettings, lockSchema, methodsSchema, yearSchema } from './settings.service';
import { daySchema, settleSchema, type VoucherInput, VouchersService, voucherQuerySchema, voucherSchema } from './vouchers.service';

const book = z.object({ book: z.string().optional() });
const format = z.enum(['json', 'xlsx']).default('json');
const paging = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
};
const rangeSchema = book
  .extend({ from: daySchema.optional(), to: daySchema.optional(), format })
  .transform((q) => {
    const to = q.to ?? istDay();
    return { ...q, to, from: q.from ?? yearRange(yearOf(to)).from };
  })
  .refine((q) => q.from <= q.to, { message: '"From" must be on or before "To"' });
type Range = z.infer<typeof rangeSchema>;
const partyType = z.enum(['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'AFFILIATE']);
const listed = z.object({ ...paging, search: z.string().trim().max(100).optional() });
const ledgerExtra = z.object({ ...paging, accountId: z.uuid().optional(), partyType: partyType.optional(), partyId: z.uuid().optional() });
const dayBookExtra = listed.extend({ source: z.string().max(20).optional() });
const EXCEL_ROWS = 50_000;

/**
 * The books. Every route takes `book`: a brand's company id, "central", or nothing for all books in view. The rights
 * are checked per set of books in BooksAccess, because one report can cover several brands.
 */
@RequirePermission(PERMISSIONS.accountingRead)
@Controller('admin/accounting')
export class AccountingController {
  constructor(
    private readonly settings: BooksSettings,
    private readonly reports: BooksReports,
    private readonly vouchers: VouchersService,
    private readonly notes: NotesService,
    private readonly bank: BankService,
    private readonly gst: GstReports,
  ) {}

  @Get('setup')
  setup(@CurrentUser() user: AuthUser) {
    return this.settings.setup(user);
  }

  @Get('overview')
  overview(@CurrentUser() user: AuthUser, @Query(new ZodPipe(book)) q: z.infer<typeof book>) {
    return this.reports.overview(user, q.book);
  }

  // ───────────── Reports ─────────────

  @Get('profit-loss')
  async profitLoss(@CurrentUser() user: AuthUser, @Query(new ZodPipe(rangeSchema)) q: Range, @Res() res: Response) {
    const r = await this.reports.profitAndLoss(user, q.book, q.from, q.to);
    return q.format === 'xlsx' ? sendWorkbook(res, `profit-and-loss-${q.from}-to-${q.to}.xlsx`, profitSheets(r)) : res.json(r);
  }

  @Get('balance-sheet')
  async balanceSheet(@CurrentUser() user: AuthUser, @Query(new ZodPipe(rangeSchema)) q: Range, @Res() res: Response) {
    const r = await this.reports.balanceSheet(user, q.book, q.to);
    return q.format === 'xlsx' ? sendWorkbook(res, `balance-sheet-${q.to}.xlsx`, balanceSheets(r)) : res.json(r);
  }

  @Get('trial-balance')
  async trialBalance(@CurrentUser() user: AuthUser, @Query(new ZodPipe(rangeSchema)) q: Range, @Res() res: Response) {
    const r = await this.reports.trialBalance(user, q.book, q.from, q.to);
    return q.format === 'xlsx' ? sendWorkbook(res, `trial-balance-${q.from}-to-${q.to}.xlsx`, trialSheets(r)) : res.json(r);
  }

  @Get('ledger')
  async ledger(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(rangeSchema)) q: Range,
    @Query(new ZodPipe(ledgerExtra)) extra: z.infer<typeof ledgerExtra>,
    @Res() res: Response,
  ) {
    const excel = q.format === 'xlsx';
    const r = await this.reports.ledger(user, { ...q, ...extra, ...(excel && { page: 1, pageSize: EXCEL_ROWS }) });
    return excel ? sendWorkbook(res, `ledger-${q.from}-to-${q.to}.xlsx`, ledgerSheets(r)) : res.json(r);
  }

  @Get('day-book')
  async dayBook(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(rangeSchema)) q: Range,
    @Query(new ZodPipe(dayBookExtra)) extra: z.infer<typeof dayBookExtra>,
    @Res() res: Response,
  ) {
    const excel = q.format === 'xlsx';
    const r = await this.reports.dayBook(user, { ...q, ...extra, ...(excel && { page: 1, pageSize: EXCEL_ROWS }) });
    return excel ? sendWorkbook(res, `day-book-${q.from}-to-${q.to}.xlsx`, dayBookSheets(r)) : res.json(r);
  }

  @Get('gst')
  async gstReport(@CurrentUser() user: AuthUser, @Query(new ZodPipe(rangeSchema)) q: Range, @Res() res: Response) {
    const r = await this.gst.report(user, q.book, q.from, q.to);
    return q.format === 'xlsx' ? sendWorkbook(res, `gst-${q.from}-to-${q.to}.xlsx`, gstSheets(r)) : res.json(r);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('gst/close')
  closeGst(@CurrentUser() user: AuthUser, @Body(new ZodPipe(gstCloseSchema)) body: z.infer<typeof gstCloseSchema>) {
    return this.gst.close(user, body);
  }

  // ───────────── People and firms ─────────────

  @Get('parties')
  parties(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(book.extend({ type: partyType, search: z.string().max(100).optional() })))
    q: { book?: string; type: z.infer<typeof partyType>; search?: string },
  ) {
    return this.notes.parties(user, q.type, q.book, q.search);
  }

  @Get('balances')
  async balances(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(book.extend({ type: partyType }))) q: { book?: string; type: z.infer<typeof partyType> },
  ) {
    await this.reports.books(user, q.book);
    return this.notes.balances(user, q.book, q.type);
  }

  // ───────────── Entries ─────────────

  @Get('vouchers')
  listVouchers(@CurrentUser() user: AuthUser, @Query(new ZodPipe(voucherQuerySchema)) q: z.infer<typeof voucherQuerySchema>) {
    return this.vouchers.list(user, q);
  }

  @Get('vouchers/:id')
  voucher(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.vouchers.get(user, id);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('vouchers')
  createVoucher(@CurrentUser() user: AuthUser, @Body(new ZodPipe(voucherSchema)) body: VoucherInput) {
    return this.vouchers.create(user, body);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Put('vouchers/:id')
  updateVoucher(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(voucherSchema)) body: VoucherInput,
  ) {
    return this.vouchers.update(user, id, body);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Delete('vouchers/:id')
  voidVoucher(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.vouchers.void(user, id);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('vouchers/:id/payments')
  settle(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(settleSchema)) body: z.infer<typeof settleSchema>,
  ) {
    return this.vouchers.settle(user, id, body);
  }

  // ───────────── Credit and debit notes, refunds, GST on bills ─────────────

  @Get('notes')
  listNotes(@CurrentUser() user: AuthUser, @Query(new ZodPipe(noteQuerySchema)) q: z.infer<typeof noteQuerySchema>) {
    return this.notes.list(user, q);
  }

  /** What can still go back on an order or a purchase. */
  @Get('notes/document/:kind/:id')
  noteDocument(@CurrentUser() user: AuthUser, @Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string) {
    if (kind !== 'CREDIT' && kind !== 'DEBIT') throw new BadRequestException('Unknown kind of note');
    return this.notes.document(user, kind, id);
  }

  @Get('notes/:id')
  note(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notes.get(user, id);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('notes')
  createNote(@CurrentUser() user: AuthUser, @Body(new ZodPipe(noteSchema)) body: NoteInput) {
    return this.notes.create(user, body);
  }

  @Get('refunds')
  refunds(@CurrentUser() user: AuthUser, @Query(new ZodPipe(book)) q: z.infer<typeof book>) {
    return this.notes.refunds(user, q.book);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('refunds')
  refund(@CurrentUser() user: AuthUser, @Body(new ZodPipe(refundSchema)) body: z.infer<typeof refundSchema>) {
    return this.notes.refund(user, body);
  }

  @Get('bills')
  bills(@CurrentUser() user: AuthUser, @Query(new ZodPipe(rangeSchema)) q: Range) {
    return this.notes.bills(user, q);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Put('bills/:id/gst')
  billGst(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(billGstSchema)) body: z.infer<typeof billGstSchema>,
  ) {
    return this.notes.setBillGst(user, id, body);
  }

  // ───────────── Bank ─────────────

  @Get('bank/:accountId')
  bankLines(
    @CurrentUser() user: AuthUser,
    @Param('accountId', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(bankQuerySchema)) q: z.infer<typeof bankQuerySchema>,
  ) {
    return this.bank.list(user, id, q);
  }

  @Get('bank/:accountId/entries')
  bankEntries(@CurrentUser() user: AuthUser, @Param('accountId', ParseUUIDPipe) id: string, @Query('search') search?: string) {
    return this.bank.openEntries(user, id, search);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('bank/:accountId/statement')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024, files: 1 } }))
  uploadStatement(
    @CurrentUser() user: AuthUser,
    @Param('accountId', ParseUUIDPipe) id: string,
    @UploadedFile() file?: { buffer: Buffer; originalname: string },
  ) {
    if (!file) throw new BadRequestException('Choose the statement file');
    return this.bank.upload(user, id, file);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Delete('bank/:accountId/statement/:batchId')
  removeStatement(
    @CurrentUser() user: AuthUser,
    @Param('accountId', ParseUUIDPipe) id: string,
    @Param('batchId', ParseUUIDPipe) batchId: string,
  ) {
    return this.bank.removeBatch(user, id, batchId);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('bank/:accountId/auto-match')
  @HttpCode(200)
  autoMatch(@CurrentUser() user: AuthUser, @Param('accountId', ParseUUIDPipe) id: string) {
    return this.bank.autoMatch(user, id);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('bank-lines/:id/match')
  @HttpCode(200)
  match(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(matchSchema)) body: z.infer<typeof matchSchema>,
  ) {
    return this.bank.match(user, id, body.lineIds);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Delete('bank-lines/:id/match')
  unmatch(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bank.unmatch(user, id);
  }

  // ───────────── Accounts, locks and years ─────────────

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Post('accounts')
  addAccount(@CurrentUser() user: AuthUser, @Body(new ZodPipe(accountSchema)) body: z.infer<typeof accountSchema>) {
    return this.settings.addAccount(user, body);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Patch('accounts/:id')
  updateAccount(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(accountPatchSchema)) body: z.infer<typeof accountPatchSchema>,
  ) {
    return this.settings.updateAccount(user, id, body);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Delete('accounts/:id')
  removeAccount(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.settings.removeAccount(user, id);
  }

  @RequirePermission(PERMISSIONS.accountingWrite)
  @Put('books/:book/methods')
  setMethods(
    @CurrentUser() user: AuthUser,
    @Param('book') id: string,
    @Body(new ZodPipe(methodsSchema)) body: z.infer<typeof methodsSchema>,
  ) {
    return this.settings.setMethods(user, id, body);
  }

  @Get('years')
  years(@CurrentUser() user: AuthUser, @Query(new ZodPipe(book)) q: z.infer<typeof book>) {
    return this.settings.years(user, q.book);
  }

  @SuperAdminOnly()
  @Post('years/close')
  @HttpCode(200)
  closeYear(@CurrentUser() user: AuthUser, @Body(new ZodPipe(yearSchema)) body: z.infer<typeof yearSchema>) {
    return this.settings.closeYear(user, body);
  }

  @SuperAdminOnly()
  @Post('years/reopen')
  @HttpCode(200)
  reopenYear(@CurrentUser() user: AuthUser, @Body(new ZodPipe(yearSchema)) body: z.infer<typeof yearSchema>) {
    return this.settings.reopenYear(user, body);
  }

  @SuperAdminOnly()
  @Put('lock')
  lock(@CurrentUser() user: AuthUser, @Body(new ZodPipe(lockSchema)) body: z.infer<typeof lockSchema>) {
    return this.settings.lock(user, body);
  }
}
