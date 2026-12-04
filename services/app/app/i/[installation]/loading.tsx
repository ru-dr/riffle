// Shown while the queue (or another installation page) renders.
import { Skeleton } from "@/components/ui";

export default function Loading() {
  return (
    <div className="space-y-6" role="status" aria-label="Loading">
      <div>
        <Skeleton className="h-7 w-48" />
        <Skeleton className="mt-2 h-4 w-72" />
      </div>
      <div className="flex gap-2">
        {[16, 28, 24, 20].map((w, i) => (
          <Skeleton key={i} className="h-7 rounded-full" style={{ width: w * 4 }} />
        ))}
      </div>
      <ul className="divide-y rounded-lg border bg-surface">
        {Array.from({ length: 6 }, (_, i) => (
          <li key={i} className="flex items-center gap-4 px-4 py-4">
            <Skeleton className="h-7 w-7 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className={`h-4 ${["w-2/3", "w-1/2", "w-3/5"][i % 3]}`} />
              <Skeleton className="h-3 w-1/3" />
            </div>
            <Skeleton className="hidden h-5 w-24 rounded-full sm:block" />
            <Skeleton className="hidden h-2 w-24 rounded-full sm:block" />
            <Skeleton className="h-6 w-12" />
          </li>
        ))}
      </ul>
    </div>
  );
}
