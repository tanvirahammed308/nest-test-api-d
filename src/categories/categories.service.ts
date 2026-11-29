
import {
  Injectable,
  NotFoundException,
  ConflictException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service.js";
import { CreateCategoryDto } from "./dto/create-category.dto.js";
import { UpdateCategoryDto } from "./dto/update-category.dto.js";



@Injectable()
export class CategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  // Create category
  async create(dto: CreateCategoryDto) {
    const existingCategory = await this.prisma.category.findUnique({
      where: {
        slug: dto.slug,
      },
    });

    if (existingCategory) {
      throw new ConflictException(
        "Category with this slug already exists.",
      );
    }

    return this.prisma.category.create({
      data: {
        name: dto.name,
        slug: dto.slug,
        description: dto.description,
      },
    });
  }

  // Get all categories
  async findAll() {
    return this.prisma.category.findMany({
      orderBy: {
        createdAt: "desc",
      },
    });
  }

  // Get category by ID
  async findOne(id: number) {
    const category = await this.prisma.category.findUnique({
      where: {
        id,
      },
    });

    if (!category) {
      throw new NotFoundException("Category not found.");
    }

    return category;
  }

  // Update category
  async update(id: number, dto: UpdateCategoryDto) {
    const category = await this.findOne(id);

    if (dto.slug && dto.slug !== category.slug) {
      const existingCategory = await this.prisma.category.findUnique({
        where: {
          slug: dto.slug,
        },
      });

      if (existingCategory) {
        throw new ConflictException(
          "Category with this slug already exists.",
        );
      }
    }

    return this.prisma.category.update({
      where: {
        id,
      },
      data: {
        ...(dto.name !== undefined && {
          name: dto.name,
        }),

        ...(dto.slug !== undefined && {
          slug: dto.slug,
        }),

        ...(dto.description !== undefined && {
          description: dto.description,
        }),
      },
    });
  }

  // Delete category
  async remove(id: number) {
    await this.findOne(id);

    return this.prisma.category.delete({
      where: {
        id,
      },
    });
  }
}
