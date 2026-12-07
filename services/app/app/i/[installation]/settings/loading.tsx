// Shown while Settings renders: the title, the section list and two sections of rows.
import { Skeleton } from "@/components/ui";

export default function Loading() {
  return (
    <div role="status" aria-label="Loading the settings">
      <Skeleton className="h-8 w-36" />
      <Skeleton className="mt-2 h-4 w-72" />
      <div className="mt-8 grid items-start gap-6 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-12">
        <div className="hidden space-y-2 lg:block">
          {[0, 1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-8 w-full rounded-md" />
          ))}
        </div>
        <div className="space-y-10">
          {[3, 2].map((rows, s) => (
            <div key={s}>
              <Skeleton className="h-5 w-32" />
              <Skeleton className="mt-2 h-4 w-80 max-w-full" />
              <div className="mt-3 divide-y rounded-lg border bg-surface">
                {Array.from({ length: rows }, (_, i) => (
                  <div key={i} className="flex items-center gap-8 px-5 py-4">
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-40" />
                      <Skeleton className="h-3 w-72 max-w-full" />
                    </div>
                    <Skeleton className="h-8 w-[12.5em] rounded-md" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
