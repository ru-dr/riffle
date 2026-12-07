// Shown while the Repositories page renders: its header, the model line and the table.
import { Skeleton } from "@/components/ui";

export default function Loading() {
  return (
    <div className="space-y-6" role="status" aria-label="Loading the repositories">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <Skeleton className="h-8 w-44" />
          <Skeleton className="mt-2 h-4 w-96 max-w-full" />
        </div>
        <Skeleton className="h-8 w-56 rounded-md" />
      </div>
      <Skeleton className="h-4 w-[32rem] max-w-full" />
      <div className="rounded-lg border bg-surface">
        <div className="flex gap-8 border-b px-3 py-2.5">
          {["w-24", "w-8", "w-16", "w-12", "w-12", "w-10", "w-16", "w-16", "w-12"].map((w, i) => (
            <Skeleton key={i} className={`h-3 ${w} ${i === 0 ? "mr-auto" : ""}`} />
          ))}
        </div>
        <ul className="divide-y">
          {Array.from({ length: 5 }, (_, i) => (
            <li key={i} className="flex h-14 items-center gap-8 px-3">
              <Skeleton className={`mr-auto h-4 ${["w-48", "w-40", "w-52"][i % 3]}`} />
              <Skeleton className="hidden h-4 w-8 md:block" />
              <Skeleton className="hidden h-4 w-16 md:block" />
              <Skeleton className="hidden h-5 w-14 lg:block" />
              <Skeleton className="hidden h-4 w-24 lg:block" />
              <Skeleton className="h-7 w-28 rounded-md" />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
