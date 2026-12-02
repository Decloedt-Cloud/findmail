"use client";

import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "lucide-react";
import { cn } from "@/lib/utils";

/** Page numbers to show, with null for a gap: 1 … 4 5 6 … 12. */
function pageWindow(page: number, pages: number): Array<number | null> {
  if (pages <= 7) return Array.from({ length: pages }, (_, index) => index + 1);
  const around = [page - 1, page, page + 1].filter((value) => value > 1 && value < pages);
  const list: Array<number | null> = [1];
  if ((around[0] ?? page) > 2) list.push(null);
  list.push(...around);
  if ((around[around.length - 1] ?? page) < pages - 1) list.push(null);
  list.push(pages);
  return list;
}

export function Pagination({
  page,
  pages,
  total,
  pageSize,
  disabled,
  onPage,
}: {
  page: number;
  pages: number;
  total: number;
  pageSize: number;
  disabled?: boolean;
  onPage: (page: number) => void;
}) {
  if (total <= 0 || pages <= 1) return null;

  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  const square =
    "inline-flex h-8 min-w-8 items-center justify-center rounded-lg border px-2 text-sm tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";
  const idle = "border-border bg-background hover:border-foreground/40 hover:bg-muted";

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
      <p className="text-muted-foreground">
        <span className="font-medium text-foreground">{from}–{to}</span>
        {" of "}
        {total}
      </p>
      <nav className="flex items-center gap-1" aria-label="Pagination">
        <button
          type="button"
          className={cn(square, idle)}
          disabled={disabled || page <= 1}
          onClick={() => onPage(1)}
          aria-label="First page"
          title="First page"
        >
          <ChevronsLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          className={cn(square, idle)}
          disabled={disabled || page <= 1}
          onClick={() => onPage(page - 1)}
          aria-label="Previous page"
          title="Previous page"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="hidden items-center gap-1 sm:inline-flex">
          {pageWindow(page, pages).map((value, index) =>
            value === null ? (
              <span key={`gap-${index}`} className="px-1 text-muted-foreground" aria-hidden>
                …
              </span>
            ) : (
              <button
                key={value}
                type="button"
                disabled={disabled}
                onClick={() => onPage(value)}
                aria-current={value === page ? "page" : undefined}
                aria-label={`Page ${value}`}
                className={cn(
                  square,
                  value === page
                    ? "border-foreground bg-foreground font-semibold text-background"
                    : idle,
                )}
              >
                {value}
              </button>
            ),
          )}
        </span>
        <span className="px-2 tabular-nums text-muted-foreground sm:hidden">
          {page} / {pages}
        </span>
        <button
          type="button"
          className={cn(square, idle)}
          disabled={disabled || page >= pages}
          onClick={() => onPage(page + 1)}
          aria-label="Next page"
          title="Next page"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
        <button
          type="button"
          className={cn(square, idle)}
          disabled={disabled || page >= pages}
          onClick={() => onPage(pages)}
          aria-label="Last page"
          title="Last page"
        >
          <ChevronsRight className="h-4 w-4" />
        </button>
      </nav>
    </div>
  );
}
