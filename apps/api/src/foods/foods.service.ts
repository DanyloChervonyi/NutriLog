import { BadGatewayException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisCacheService } from '../redis-cache/redis-cache.service.js';
import type { SearchFoodsDto } from './dto/search-foods.dto.js';

const FOOD_SELECT = {
  id: true,
  name: true,
  brand: true,
  category: true,
  calories: true,
  protein: true,
  fat: true,
  carbs: true,
  fiber: true,
  sugar: true,
  imageUrl: true,
  sourceUrl: true,
} as const;
const SEARCH_CACHE_TTL_SECONDS = 60;
const OPEN_FOOD_FACTS_CACHE_TTL_SECONDS = 86_400;
const OPEN_FOOD_FACTS_RATE_LIMIT = 8;
const OPEN_FOOD_FACTS_RATE_WINDOW_SECONDS = 60;
const OPEN_FOOD_FACTS_FIELDS = [
  'code', 'product_name', 'brands', 'categories', 'image_front_small_url', 'image_front_url', 'image_url',
  'nutriments',
].join(',');

type FoodSearchItem = {
  id: string;
  name: string;
  brand: string | null;
  category: string | null;
  calories: number;
  protein: number;
  fat: number;
  carbs: number;
  fiber: number | null;
  sugar: number | null;
  imageUrl: string | null;
  sourceUrl: string | null;
};

type FoodSearchResponse = {
  items: FoodSearchItem[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
};

type FoodRow = Awaited<ReturnType<PrismaService['food']['findMany']>>[number];

type OpenFoodFactsProduct = {
  code?: unknown;
  product_name?: unknown;
  brands?: unknown;
  categories?: unknown;
  image_front_small_url?: unknown;
  image_front_url?: unknown;
  image_url?: unknown;
  nutriments?: Record<string, unknown>;
};

type OpenFoodFactsResponse = { count?: unknown; products?: OpenFoodFactsProduct[] };

@Injectable()
export class FoodsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
  ) {}

  async search(input: SearchFoodsDto) {
    const page = input.page ?? 1;
    const pageSize = input.pageSize ?? 20;
    const query = input.q.trim().toLowerCase();
    const cacheKey = 'foods:search:v1:' + JSON.stringify([query, page, pageSize]);
    const cached = await this.cache.get<FoodSearchResponse>(cacheKey);
    if (cached) return cached;

    const result = await this.searchFromDatabase(query, page, pageSize);
    await this.cache.set(cacheKey, result, SEARCH_CACHE_TTL_SECONDS);
    return result;
  }

  async searchOpenFoodFacts(input: SearchFoodsDto) {
    const page = input.page ?? 1;
    const pageSize = Math.min(input.pageSize ?? 20, 20);
    const query = input.q.trim();
    const cacheKey = 'foods:open-food-facts:v1:' + JSON.stringify([query.toLowerCase(), page, pageSize]);
    const cached = await this.cache.get<FoodSearchResponse>(cacheKey);
    if (cached) return cached;

    if (!(await this.cache.acquireRateLimit('foods:open-food-facts:requests', OPEN_FOOD_FACTS_RATE_LIMIT, OPEN_FOOD_FACTS_RATE_WINDOW_SECONDS))) {
      throw new HttpException('Open Food Facts search limit reached. Try again in a minute.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const url = new URL('https://world.openfoodfacts.org/cgi/search.pl');
    url.searchParams.set('search_terms', query);
    url.searchParams.set('search_simple', '1');
    url.searchParams.set('action', 'process');
    url.searchParams.set('json', '1');
    url.searchParams.set('page', String(page));
    url.searchParams.set('page_size', String(pageSize));
    url.searchParams.set('fields', OPEN_FOOD_FACTS_FIELDS);

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { 'User-Agent': 'NutriLog/1.0 (food catalog; https://world.openfoodfacts.org)' },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new BadGatewayException('Open Food Facts is unavailable');
    }
    if (!response.ok) throw new BadGatewayException('Open Food Facts search failed');

    const payload = (await response.json()) as OpenFoodFactsResponse;
    const products = (payload.products ?? []).flatMap((product) => {
      const mapped = this.toOpenFoodFactsFood(product);
      return mapped ? [mapped] : [];
    });
    const imported = await Promise.all(products.map((food) => this.prisma.food.upsert({
      where: { externalId: food.externalId },
      create: {
        name: food.name,
        brand: food.brand,
        category: food.category,
        externalId: food.externalId,
        imageUrl: food.imageUrl,
        sourceUrl: food.sourceUrl,
        calories: food.calories,
        protein: food.protein,
        fat: food.fat,
        carbs: food.carbs,
        fiber: food.fiber,
        sugar: food.sugar,
        isVerified: false,
      },
      update: {
        name: food.name,
        brand: food.brand,
        category: food.category,
        imageUrl: food.imageUrl,
        sourceUrl: food.sourceUrl,
        calories: food.calories,
        protein: food.protein,
        fat: food.fat,
        carbs: food.carbs,
        fiber: food.fiber,
        sugar: food.sugar,
      },
      select: FOOD_SELECT,
    })));

    const result: FoodSearchResponse = {
      items: imported.map((food) => this.toResponse(food)),
      pagination: {
        page,
        pageSize,
        total: numberValue(payload.count) ?? imported.length,
        totalPages: Math.ceil((numberValue(payload.count) ?? imported.length) / pageSize),
      },
    };
    await this.cache.set(cacheKey, result, OPEN_FOOD_FACTS_CACHE_TTL_SECONDS);
    return result;
  }

  private async searchFromDatabase(
    query: string,
    page: number,
    pageSize: number,
  ): Promise<FoodSearchResponse> {
    const where = {
      OR: [{ isVerified: true }, { externalId: { not: null } }],
      name: { contains: query, mode: 'insensitive' as const },
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.food.findMany({
        where,
        select: FOOD_SELECT,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.food.count({ where }),
    ]);

    return {
      items: rows.map((food) => this.toResponse(food)),
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    };
  }

  private toResponse(food: Pick<FoodRow, keyof typeof FOOD_SELECT>): FoodSearchItem {
    return {
      id: food.id,
      name: food.name,
      brand: food.brand,
      category: food.category,
      calories: Number(food.calories),
      protein: Number(food.protein),
      fat: Number(food.fat),
      carbs: Number(food.carbs),
      fiber: food.fiber === null ? null : Number(food.fiber),
      sugar: food.sugar === null ? null : Number(food.sugar),
      imageUrl: food.imageUrl,
      sourceUrl: food.sourceUrl,
    };
  }

  private toOpenFoodFactsFood(product: OpenFoodFactsProduct) {
    const externalId = typeof product.code === 'string' ? product.code.trim() : '';
    const name = typeof product.product_name === 'string' ? product.product_name.trim().slice(0, 200) : '';
    const nutriments = product.nutriments ?? {};
    const imageUrl = [product.image_front_small_url, product.image_front_url, product.image_url]
      .find((value): value is string => typeof value === 'string' && value.startsWith('https://images.openfoodfacts.org/')) ?? null;
    const caloriesKcal = numberValue(nutriments['energy-kcal_100g']);
    const caloriesKj = numberValue(nutriments.energy_100g);
    const calories = caloriesKcal ?? (caloriesKj === null ? null : caloriesKj / 4.184);
    const protein = numberValue(nutriments.proteins_100g);
    const fat = numberValue(nutriments.fat_100g);
    const carbs = numberValue(nutriments.carbohydrates_100g);
    if (!externalId || externalId.length > 64 || !name || !imageUrl || calories === null || protein === null || fat === null || carbs === null) return null;
    return {
      externalId,
      name,
      brand: typeof product.brands === 'string' ? product.brands.split(',')[0]?.trim().slice(0, 120) || null : null,
      category: typeof product.categories === 'string' ? product.categories.split(',')[0]?.trim().slice(0, 80) || null : null,
      imageUrl,
      sourceUrl: `https://world.openfoodfacts.org/product/${encodeURIComponent(externalId)}`,
      calories: roundTo(calories, 2),
      protein: roundTo(protein, 2),
      fat: roundTo(fat, 2),
      carbs: roundTo(carbs, 2),
      fiber: numberValue(nutriments.fiber_100g),
      sugar: numberValue(nutriments.sugars_100g),
    };
  }
}

function numberValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
