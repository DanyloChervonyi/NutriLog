'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAutoAnimate } from '@formkit/auto-animate/react';
import Image from 'next/image';
import { useRouter } from '../../../../i18n/navigation';
import { apiClient } from '../../../shared/api/client';
import styles from './catalog.module.scss';

type Food = {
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
type FoodSearch = {
  items: Food[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};
type Labels = Record<string, string>;

export function CatalogSearch({ labels }: { labels: Labels }) {
  const [resultsRef] = useAutoAnimate<HTMLUListElement>({ duration: 180, easing: 'ease-out' });
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPage] = useState(1);
  const [openFoodFactsQuery, setOpenFoodFactsQuery] = useState('');
  const [openFoodFactsPage, setOpenFoodFactsPage] = useState(1);
  const [openFoodFactsRequest, setOpenFoodFactsRequest] = useState(0);
  const router = useRouter();

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const search = useQuery({
    queryKey: ['foods', debouncedQuery, page],
    queryFn: async () => (await apiClient.get<FoodSearch>('/foods/search', { params: { q: debouncedQuery, page, pageSize: 12 } })).data,
    enabled: debouncedQuery.length >= 2,
  });

  const openFoodFactsSearch = useQuery({
    queryKey: ['foods', 'open-food-facts', openFoodFactsQuery, openFoodFactsPage, openFoodFactsRequest],
    queryFn: async () => (await apiClient.get<FoodSearch>('/foods/open-food-facts/search', {
      params: { q: openFoodFactsQuery, page: openFoodFactsPage, pageSize: 12 },
    })).data,
    enabled: openFoodFactsRequest > 0 && openFoodFactsQuery.length >= 2,
  });

  function changeQuery(value: string) {
    setQuery(value);
    setPage(1);
  }

  const visibleResult = debouncedQuery === query.trim() ? search.data : null;
  const visibleOpenFoodFactsResult = openFoodFactsQuery === query.trim() ? openFoodFactsSearch.data : null;

  return (
    <section className={styles.content}>
      <h1>{labels.title}</h1>
      <label className={styles.search}>
        <span className={styles.srOnly}>{labels.searchPlaceholder}</span>
        <input
          type="search"
          value={query}
          onChange={(event) => changeQuery(event.target.value)}
          placeholder={labels.searchPlaceholder}
          minLength={2}
          maxLength={200}
        />
      </label>
      <button className={styles.externalSearch} type="button" disabled={query.trim().length < 2 || openFoodFactsSearch.isFetching} onClick={() => {
        setOpenFoodFactsQuery(query.trim());
        setOpenFoodFactsPage(1);
        setOpenFoodFactsRequest((request) => request + 1);
      }}>
        {openFoodFactsSearch.isFetching ? labels.loading : labels.searchOpenFoodFacts}
      </button>
      {search.isFetching && <p role="status">{labels.loading}</p>}
      {search.isError && <p role="alert">{labels.error}</p>}
      {!search.isFetching && !search.isError && query.trim().length >= 2 && visibleResult?.items.length === 0 && <p>{labels.noResults}</p>}
      {visibleResult && visibleResult.items.length > 0 && (
        <>
          <ul ref={resultsRef} className={styles.list}>
            {visibleResult.items.map((food) => (
              <li className={styles.item} key={food.id}>
                <div className={styles.foodHeading}>
                  {food.imageUrl && <Image className={styles.foodImage} src={food.imageUrl} alt={food.name} width={72} height={72} loading="lazy" unoptimized />}
                  <div>
                    <h2>{food.name}</h2>
                    {food.category && <p>{food.category}</p>}
                    {food.sourceUrl && <a className={styles.attribution} href={food.sourceUrl} target="_blank" rel="noreferrer">{labels.openFoodFactsAttribution}</a>}
                  </div>
                  <button type="button" onClick={() => {
                    window.sessionStorage.setItem('nutrilog_pending_food', JSON.stringify(food));
                    router.push('/diary');
                  }}>
                    {labels.addToDiary}
                  </button>
                </div>
                <dl className={styles.nutrition}>
                  <div><dt>{labels.calories}</dt><dd>{food.calories} kcal</dd></div>
                  <div><dt>{labels.protein}</dt><dd>{food.protein} g</dd></div>
                  <div><dt>{labels.fat}</dt><dd>{food.fat} g</dd></div>
                  <div><dt>{labels.carbs}</dt><dd>{food.carbs} g</dd></div>
                  <div className={styles.per100g}>{labels.per100g}</div>
                </dl>
              </li>
            ))}
          </ul>
          {visibleResult.pagination.totalPages > 1 && (
            <nav className={styles.pagination} aria-label={labels.title}>
              <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>{labels.previous}</button>
              <span>{labels.page} {page} {labels.of} {visibleResult.pagination.totalPages}</span>
              <button type="button" disabled={page >= visibleResult.pagination.totalPages} onClick={() => setPage(page + 1)}>{labels.next}</button>
            </nav>
          )}
        </>
      )}
      {openFoodFactsQuery === query.trim() && openFoodFactsSearch.isFetching && <p role="status">{labels.loading}</p>}
      {openFoodFactsQuery === query.trim() && openFoodFactsSearch.isError && <p role="alert">{labels.openFoodFactsError}</p>}
      {visibleOpenFoodFactsResult && visibleOpenFoodFactsResult.items.length === 0 && !openFoodFactsSearch.isFetching && <p>{labels.noResults}</p>}
      {visibleOpenFoodFactsResult && visibleOpenFoodFactsResult.items.length > 0 && (
        <>
          <h2 className={styles.externalHeading}>{labels.openFoodFactsResults}</h2>
          <ul className={styles.list}>
            {visibleOpenFoodFactsResult.items.map((food) => (
              <li className={styles.item} key={food.id}>
                <div className={styles.foodHeading}>
                  {food.imageUrl && <Image className={styles.foodImage} src={food.imageUrl} alt={food.name} width={72} height={72} loading="lazy" unoptimized />}
                  <div>
                    <h2>{food.name}</h2>
                    {food.brand && <p>{food.brand}</p>}
                    {food.sourceUrl && <a className={styles.attribution} href={food.sourceUrl} target="_blank" rel="noreferrer">{labels.openFoodFactsAttribution}</a>}
                  </div>
                  <button type="button" onClick={() => {
                    window.sessionStorage.setItem('nutrilog_pending_food', JSON.stringify(food));
                    router.push('/diary');
                  }}>
                    {labels.addToDiary}
                  </button>
                </div>
                <dl className={styles.nutrition}>
                  <div><dt>{labels.calories}</dt><dd>{food.calories} kcal</dd></div>
                  <div><dt>{labels.protein}</dt><dd>{food.protein} g</dd></div>
                  <div><dt>{labels.fat}</dt><dd>{food.fat} g</dd></div>
                  <div><dt>{labels.carbs}</dt><dd>{food.carbs} g</dd></div>
                  <div className={styles.per100g}>{labels.per100g}</div>
                </dl>
              </li>
            ))}
          </ul>
          {visibleOpenFoodFactsResult.pagination.totalPages > 1 && (
            <nav className={styles.pagination} aria-label={labels.openFoodFactsResults}>
              <button type="button" disabled={openFoodFactsPage <= 1 || openFoodFactsSearch.isFetching} onClick={() => setOpenFoodFactsPage(openFoodFactsPage - 1)}>{labels.previous}</button>
              <span>{labels.page} {openFoodFactsPage} {labels.of} {visibleOpenFoodFactsResult.pagination.totalPages}</span>
              <button type="button" disabled={openFoodFactsPage >= visibleOpenFoodFactsResult.pagination.totalPages || openFoodFactsSearch.isFetching} onClick={() => setOpenFoodFactsPage(openFoodFactsPage + 1)}>{labels.next}</button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
