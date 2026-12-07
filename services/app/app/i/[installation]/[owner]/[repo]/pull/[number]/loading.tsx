// Shown while a PR page renders: the breadcrumb, the header card and the two columns of panels.
import { Card, PanelSkeleton, Skeleton } from "@/components/ui";

export default function Loading() {
  return (
    <div className="space-y-6" role="status" aria-label="Loading the pull request">
      <div className="flex items-center justify-between gap-3">
        <Skeleton className="h-4 w-64" />
        <Skeleton className="h-7 w-52 rounded-md" />
      </div>
      <div className="rounded-lg border bg-surface p-5">
        <Skeleton className="h-7 w-2/3" />
        <Skeleton className="mt-3 h-5 w-96 max-w-full" />
        <Skeleton className="mt-2.5 h-4 w-56" />
      </div>
      <div className="flex flex-col gap-6 xl:grid xl:grid-cols-[minmax(0,1fr)_20rem] 2xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="space-y-6">
          <Card title="Why it ranks here">
            <PanelSkeleton rows={3} label="Loading the explanation" />
          </Card>
          <Card title="Files changed">
            <PanelSkeleton rows={6} label="Loading the files" />
          </Card>
        </div>
        <div className="space-y-6">
          <Card title="Checks">
            <PanelSkeleton rows={4} label="Loading the checks" />
          </Card>
          <Card title="Rank history">
            <PanelSkeleton rows={3} label="Loading the history" />
          </Card>
        </div>
      </div>
    </div>
  );
}
