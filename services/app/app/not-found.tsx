import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="max-w-sm text-center">
        <p className="font-mono text-sm text-grey">404</p>
        <h1 className="mt-2 text-xl font-semibold tracking-tight">Nothing here</h1>
        <p className="mt-2 text-sm text-nickel">
          The page does not exist, or it belongs to an account you cannot see.
        </p>
        <Link href="/" className="mt-5 inline-block text-sm text-accent hover:underline">
          Back to your accounts
        </Link>
      </div>
    </div>
  );
}
