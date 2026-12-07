// Shown while the queue renders: the title, three stat cards, the toolbar and the table, in their real shapes.
import { Skeleton } from "@/components/ui";

export default function Loading() {
  return (
    <div className="space-y-6" role="status" aria-label="Loading the queue">
      <div>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-2 h-4 w-80" />
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="rounded-lg border bg-surface px-4 pb-3.5 pt-3">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="mt-2 h-7 w-14" />
            <Skeleton className="mt-3 h-1.5 w-40 rounded-full" />
            <Skeleton className="mt-2 h-3 w-32" />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {["w-36", "w-[22rem]", "w-80", "w-48"].map((w, i) => (
          <Skeleton key={i} className={`h-8 rounded-md ${w}`} />
        ))}
      </div>
      <div className="rounded-lg border bg-surface">
        <div className="flex gap-6 border-b px-3 py-2.5">
          {["w-4", "w-24", "w-12", "w-16", "w-10"].map((w, i) => (
            <Skeleton key={i} className={`h-3 ${w} ${i === 1 ? "mr-auto" : ""}`} />
          ))}
        </div>
        <ul className="divide-y">
          {Array.from({ length: 6 }, (_, i) => (
            <li key={i} className="flex h-[3.75rem] items-center gap-4 px-3">
              <Skeleton className="h-4 w-5" />
              <div className="min-w-0 flex-1 space-y-2">
                <Skeleton className={`h-4 ${["w-2/3", "w-1/2", "w-3/5"][i % 3]}`} />
                <Skeleton className="h-3 w-1/3" />
              </div>
              <Skeleton className="hidden h-5 w-24 sm:block" />
              <Skeleton className="hidden h-2 w-32 rounded-full sm:block" />
              <Skeleton className="h-6 w-12" />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
