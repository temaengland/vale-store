import { notFound } from "next/navigation";
import Link from "next/link";
import { Metadata } from "next";
import { getCategory, getProductsByCategory } from "@/lib/data";
import ProductCard from "@/components/ProductCard";
import CategoryFilterRow from "@/components/CategoryFilterRow";
import T from "@/components/T";
import NotifyMeForm from "@/components/NotifyMeForm";
import { trackCategoryView } from "@/lib/trackView";
import { Suspense, Fragment } from "react";
import SortSelect from "@/components/SortSelect";
import Breadcrumbs, { breadcrumbJsonLd } from "@/components/Breadcrumbs";
import { isAvailable, parseSort, sortForListing, groupBySubcategory, FINE_ART_SUBS, POPULAR_TAGS, matchesTag } from "@/lib/shop";

// Always fetch fresh data — see note on the homepage for why this matters.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

// Update 187: search-friendly titles/descriptions per category — what people
// actually type into Google ("antique furniture for sale", "antique jewellery uk"),
// plus Evesham / Worcestershire for local searches.
const CATEGORY_SEO: Record<string, { title: string; description: string }> = {
  furniture: {
    title: "Antique Furniture for Sale — Georgian, Victorian & Vintage | CharmChase, Evesham",
    description:
      "Antique and vintage furniture for sale: Georgian, Victorian and Edwardian chests of drawers, tables, chairs and cabinets. Measurements and honest condition notes, UK delivery. CharmChase, Evesham, Worcestershire.",
  },
  jewelry: {
    title: "Antique & Vintage Jewellery for Sale — Rings, Brooches, Necklaces | CharmChase",
    description:
      "Antique and vintage jewellery: gold and diamond rings, Georgian and Victorian brooches, necklaces and earrings, with hallmarks, weights and stones described. Every piece checked and guaranteed. UK delivery from Evesham.",
  },
  watches: {
    title: "Vintage Watches & Antique Clocks for Sale | CharmChase, Evesham",
    description:
      "Vintage wristwatches, pocket watches and antique clocks for sale, including carriage and mantel clocks. Movement and condition described honestly. UK delivery from CharmChase, Evesham, Worcestershire.",
  },
  silver: {
    title: "Antique Silver for Sale — Hallmarked Sterling Silver | CharmChase",
    description:
      "Hallmarked antique and vintage sterling silver for sale: salvers, cutlery, boxes, christening pieces and table silver, with maker and date marks described. UK delivery from Evesham, Worcestershire.",
  },
  ceramics: {
    title: "Antique Porcelain, Pottery & Glass for Sale | CharmChase, Evesham",
    description:
      "Antique and vintage porcelain, pottery and art glass for sale: Royal Worcester, Royal Doulton, Meissen, Moorcroft, Murano and more, with marks and condition shown in close-up. UK delivery.",
  },
  art: {
    title: "Original Paintings, Prints & Decorative Antiques for Sale | CharmChase",
    description:
      "Original oil paintings, watercolours, prints and decorative antiques for sale, from signed Victorian landscapes to curiosities with character. UK delivery from CharmChase, Evesham, Worcestershire.",
  },
};

export async function generateMetadata({
  params,
}: {
  params: { slug: string };
}): Promise<Metadata> {
  const category = getCategory(params.slug);
  if (!category) return {};
  const seo = CATEGORY_SEO[category.slug];
  return {
    title: seo ? { absolute: seo.title } : category.name,
    description:
      seo?.description ||
      `Curated antique and vintage ${category.name.toLowerCase()}, sourced from estate sales across Worcestershire, Oxfordshire and Warwickshire.`,
    alternates: { canonical: `/category/${category.slug}` },
    // Photos here are previews; Google Lens/Images should send people to the
    // item's own page, so images are not indexed from category pages (114).
    robots: { index: true, follow: true, googleBot: { index: true, follow: true, noimageindex: true } },
  };
}

export default async function CategoryPage({
  params,
  searchParams,
}: {
  params: { slug: string };
  searchParams: { sub?: string; era?: string; sort?: string; tag?: string };
}) {
  const category = getCategory(params.slug);
  if (!category) return notFound();

  await trackCategoryView(category.slug);

  const sort = parseSort(searchParams.sort);
  const allInCategory = sortForListing(await getProductsByCategory(category.slug));
  const inStock = allInCategory.filter(isAvailable);
  // Update 116: only show filter buttons that have something in stock
  // (the one currently selected always stays, so it can be switched off).
  const countBy = (key: "subcategory" | "era") => {
    const m: Record<string, number> = {};
    for (const p of inStock) {
      const v = p[key];
      if (v) m[v] = (m[v] || 0) + 1;
    }
    return m;
  };
  const subCounts = countBy("subcategory");
  const eraCounts = countBy("era");
  const subOptions = category.subcategories.filter((s) => subCounts[s] || s === searchParams.sub);
  const eraOptions = (category.eras || []).filter((e) => eraCounts[e] || e === searchParams.era);
  let items = allInCategory;
  if (searchParams.sub) {
    // Update 133: old links to ?sub=Collectables now show Curiosities.
    const wanted = searchParams.sub === "Collectables" ? "Curiosities" : searchParams.sub;
    items = items.filter((p) => (p.subcategory === "Collectables" ? "Curiosities" : p.subcategory) === wanted);
  }
  if (searchParams.era) {
    items = items.filter((p) => p.era === searchParams.era);
  }
  // Update 121: ?tag=rings from the homepage "Popular right now" chips.
  const tag = POPULAR_TAGS.find((t) => t.key === searchParams.tag && t.category === category.slug);
  if (tag) items = items.filter((p) => matchesTag(p, tag));

  items = sortForListing(items, sort);
  // Update 133: Art & Decor — paintings first, then prints, then the rest.
  const groupArt = category.slug === "art" && sort === "newest";
  if (groupArt) items = groupBySubcategory(items, category.subcategories);
  // Where the decorative pieces start (thin gold line with a label), only in
  // the full list when both fine art and decor are for sale.
  const firstDecor = groupArt && !searchParams.sub
    ? items.findIndex((p) => isAvailable(p) && !FINE_ART_SUBS.includes(p.subcategory || ""))
    : -1;
  const showDivider = firstDecor > 0;
  const shownInStock = items.filter(isAvailable).length;
  const shownSold = items.length - shownInStock;
  const isFiltered = Boolean(searchParams.sub || searchParams.era || tag);
  const isEmpty = items.length === 0;

  // For an empty filtered view: which other subcategories in this same
  // category actually have something in them right now, so the person has
  // somewhere obvious to go instead of a dead end.
  const subcategoriesWithItems = isEmpty
    ? category.subcategories.filter((s) =>
        allInCategory.some((p) => p.subcategory === s)
      )
    : [];

  // Update 124 (computers only): the count + sort sit in the same row as the
  // type buttons, so the pieces start higher on the screen.
  const countAndSort = (
    <>
      <p className="whitespace-nowrap text-sm text-muted">
        {shownInStock} <T k="list.available" />
        {shownSold > 0 && (
          <>
            {" · "}
            {shownSold} <T k="list.sold" />
          </>
        )}
      </p>
      <Suspense>
        <SortSelect value={sort} />
      </Suspense>
    </>
  );

  return (
    <div className="lg:-mt-4">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(
            breadcrumbJsonLd([{ name: "Home", url: "/" }, { name: category.name, url: `/category/${category.slug}` }])
          ),
        }}
      />
      <Breadcrumbs items={[{ href: "/", labelKey: "crumb.home" }, { labelKey: `category.name.${category.slug}` }]} />
      {/* Update 124: on computers a short description fills the space to the
          right of the title (phones unchanged). */}
      <div className="lg:-mt-1 lg:flex lg:items-end lg:justify-between lg:gap-12 lg:border-b lg:border-border lg:pb-4">
        <h1 className="font-serif text-3xl lg:whitespace-nowrap lg:text-[34px]">
          <T k={`category.name.${category.slug}`} />
        </h1>
        <p className="mb-1 hidden max-w-[520px] text-[14.5px] leading-relaxed text-muted lg:block">
          <T k={`category.intro.${category.slug}`} />
        </p>
      </div>

      {tag && (
        <p className="mt-3 text-sm text-muted">
          <T k="list.showing" />: <span className="text-ink">{tag.label}</span> ·{" "}
          <Link href={`/category/${category.slug}`} className="underline">
            <T k="list.clear" />
          </Link>
        </p>
      )}

      <div className="mt-5 lg:mt-4 lg:flex lg:items-start lg:justify-between lg:gap-6">
      <div className="min-w-0">
        {subOptions.length > 0 && (
        <CategoryFilterRow
          labelKey="category.type"
          axis="sub"
          categorySlug={category.slug}
          currentSub={searchParams.sub}
          currentEra={searchParams.era}
          options={subOptions}
          counts={subCounts}
        />
        )}
        {eraOptions.length > 0 && (
          <CategoryFilterRow
            labelKey="category.era"
            axis="era"
            categorySlug={category.slug}
            currentSub={searchParams.sub}
            currentEra={searchParams.era}
            options={eraOptions}
            counts={eraCounts}
          />
        )}
      </div>
      {!isEmpty && <div className="hidden shrink-0 items-center gap-4 lg:flex">{countAndSort}</div>}
      </div>

      {isEmpty ? (
        <div className="mt-8">
          <p className="max-w-md text-sm leading-relaxed text-muted">
            {isFiltered
              ? "Nothing matches that exact combination right now — our collection is small and hand-picked, and it changes as we source new pieces. Here's what's currently available nearby:"
              : "This category is between finds at the moment — check back soon, or leave your email below and we'll let you know the moment something arrives."}
          </p>

          {subcategoriesWithItems.length > 0 && (
            <div className="mt-4 flex flex-wrap gap-2">
              {subcategoriesWithItems.map((s) => (
                <Link
                  key={s}
                  href={`/category/${category.slug}?sub=${encodeURIComponent(s)}`}
                  className="rounded-full border border-border-strong px-4 py-2 text-sm text-ink hover:border-ink transition-colors"
                >
                  {s}
                </Link>
              ))}
            </div>
          )}

          <div className="mt-6 max-w-sm">
            <NotifyMeForm
              category={category.slug}
              subcategory={searchParams.sub}
              era={searchParams.era}
            />
          </div>

          {allInCategory.length > 0 && (
            <div className="mt-12">
              <p className="text-xs tracking-widest text-muted">
                YOU MIGHT ALSO LIKE
              </p>
              <div className="mt-4 grid grid-cols-2 gap-6 sm:grid-cols-4">
                {allInCategory.slice(0, 8).map((p) => (
                  <ProductCard key={p.slug} product={p} />
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 lg:hidden">
          {countAndSort}
        </div>
        <div className="mt-6 grid grid-cols-2 gap-6 sm:grid-cols-4 lg:mt-5">
          {items.map((p, i) => (
            <Fragment key={p.slug}>
              {showDivider && i === firstDecor && (
                <div className="col-span-full -mb-1 mt-2 flex items-center gap-3 text-[11.5px] font-medium uppercase tracking-[0.16em] text-[#AD8A4E]">
                  <T k="category.decorDivider" />
                  <span className="h-px flex-1 bg-border" />
                </div>
              )}
              <ProductCard product={p} />
            </Fragment>
          ))}
        </div>
        </>
      )}
    </div>
  );
}
