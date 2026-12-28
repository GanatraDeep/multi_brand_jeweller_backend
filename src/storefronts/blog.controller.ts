import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { SuperAdminOnly } from '../common/decorators';
import { paginate } from '../common/pagination';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { type BlogPostInput, postSchema } from './design';

const listQuery = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['all', 'published', 'draft']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

/** When a post goes live: the date the owner chose, else the first time it is published. */
function publishDate(body: Partial<BlogPostInput>, current?: { isPublished: boolean; publishedAt: Date | null }) {
  if (body.publishedAt !== undefined && body.publishedAt !== null) return body.publishedAt;
  const published = body.isPublished ?? current?.isPublished ?? false;
  if (!published) return body.publishedAt === null ? null : undefined;
  return current?.publishedAt ?? new Date();
}

/** Blog posts of one brand's website. */
@Controller('admin/storefronts/:storefrontId/posts')
export class BlogController {
  constructor(private readonly prisma: PrismaService) {}

  private async ensureStorefront(id: string) {
    if (!(await this.prisma.storefront.count({ where: { id } }))) throw new NotFoundException();
  }

  private async ensureFreeSlug(storefrontId: string, slug: string, exceptId?: string) {
    const clash = await this.prisma.blogPost.findUnique({ where: { storefrontId_slug: { storefrontId, slug } } });
    if (clash && clash.id !== exceptId) throw new ConflictException(`A post with the address /blog/${slug} already exists`);
  }

  @Get()
  async list(@Param('storefrontId', ParseUUIDPipe) id: string, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    await this.ensureStorefront(id);
    const where: Prisma.BlogPostWhereInput = {
      storefrontId: id,
      ...(q.status === 'published' && { isPublished: true }),
      ...(q.status === 'draft' && { isPublished: false }),
      ...(q.search && {
        OR: [
          { title: { contains: q.search, mode: 'insensitive' } },
          { tags: { has: q.search } },
          { slug: { contains: q.search.toLowerCase() } },
        ],
      }),
    };
    const [items, total] = await Promise.all([
      this.prisma.blogPost.findMany({
        where,
        omit: { body: true },
        orderBy: [{ isPublished: 'asc' }, { publishedAt: 'desc' }, { updatedAt: 'desc' }],
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.blogPost.count({ where }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  @Get(':postId')
  async get(@Param('storefrontId', ParseUUIDPipe) id: string, @Param('postId', ParseUUIDPipe) postId: string) {
    const post = await this.prisma.blogPost.findFirst({ where: { id: postId, storefrontId: id } });
    if (!post) throw new NotFoundException();
    return post;
  }

  @SuperAdminOnly()
  @Post()
  async create(@Param('storefrontId', ParseUUIDPipe) id: string, @Body(new ZodPipe(postSchema)) body: BlogPostInput) {
    await this.ensureStorefront(id);
    await this.ensureFreeSlug(id, body.slug);
    return this.prisma.blogPost.create({
      data: {
        ...body,
        storefrontId: id,
        seo: body.seo as Prisma.InputJsonValue,
        publishedAt: publishDate(body) ?? null,
      },
    });
  }

  @SuperAdminOnly()
  @Patch(':postId')
  async update(
    @Param('storefrontId', ParseUUIDPipe) id: string,
    @Param('postId', ParseUUIDPipe) postId: string,
    @Body(new ZodPipe(patchSchema(postSchema))) body: Partial<BlogPostInput>,
  ) {
    const post = await this.prisma.blogPost.findFirst({ where: { id: postId, storefrontId: id } });
    if (!post) throw new NotFoundException();
    if (body.slug && body.slug !== post.slug) await this.ensureFreeSlug(id, body.slug, post.id);
    return this.prisma.blogPost.update({
      where: { id: postId },
      data: {
        ...body,
        seo: body.seo as Prisma.InputJsonValue | undefined,
        publishedAt: publishDate(body, post),
      },
    });
  }

  @SuperAdminOnly()
  @Delete(':postId')
  @HttpCode(204)
  async remove(@Param('storefrontId', ParseUUIDPipe) id: string, @Param('postId', ParseUUIDPipe) postId: string) {
    const { count } = await this.prisma.blogPost.deleteMany({ where: { id: postId, storefrontId: id } });
    if (!count) throw new NotFoundException();
  }
}
