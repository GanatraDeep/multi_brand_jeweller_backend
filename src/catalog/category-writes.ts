import type { PrismaService } from '../prisma/prisma.service';
import type { CategoryInput } from './categories.controller';

export interface CategoryWrite {
  /** Existing category to update; omitted = create. */
  id?: string;
  data: Partial<CategoryInput>;
}

/** Creates or updates categories one by one (attributes replace the full list); returns what happened per row. */
export async function writeCategories(prisma: PrismaService, rows: CategoryWrite[]) {
  const out: { id: string; name: string; created: boolean }[] = [];
  for (const r of rows) {
    const { attributes, ...rest } = r.data;
    const saved = await prisma.$transaction(async (tx) => {
      if (r.id) {
        if (attributes) {
          await tx.categoryAttribute.deleteMany({ where: { categoryId: r.id } });
          await tx.categoryAttribute.createMany({ data: attributes.map((a) => ({ ...a, categoryId: r.id! })) });
        }
        return tx.category.update({ where: { id: r.id }, data: rest });
      }
      return tx.category.create({
        data: { ...(rest as CategoryInput), attributes: attributes ? { create: attributes } : undefined },
      });
    });
    out.push({ id: saved.id, name: saved.name, created: !r.id });
  }
  return out;
}
