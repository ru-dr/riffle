import { MapPinOff } from "lucide-react";
import Link from "next/link";
import { button } from "@/components/ui";

export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="max-w-sm text-center">
        <span className="mx-auto flex size-10 items-center justify-center rounded-full border bg-surface">
          <MapPinOff className="size-5 text-grey" aria-hidden />
        </span>
        <p className="mt-3 font-mono text-xs text-grey">404</p>
        <h1 className="mt-2 text-xl font-semibold tracking-tight">Nothing here</h1>
        <p className="mt-2 text-sm text-nickel">
          The page does not exist, or it belongs to an account you cannot see.
        </p>
        <Link href="/" className={button("secondary", "md", "mt-5")}>
          Back to your accounts
        </Link>
      </div>
    </div>
  );
}
