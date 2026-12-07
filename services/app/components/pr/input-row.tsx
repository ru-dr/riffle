// One row of an input list on the PR page (the top drivers and the "All N inputs" waterfall share it).
// Wide: name and value | bar | number. Narrow: name and value | number, with the bar on its own line below.
// Names wrap rather than truncate; numbers sit in a fixed, right-aligned tabular column.
import type { ReactNode } from "react";

export const INPUT_LIST = "divide-y divide-stroke/60";

export function InputRow({
  name,
  value,
  bar,
  number,
  className = "",
}: {
  name: ReactNode;
  value?: ReactNode;
  bar: ReactNode;
  number: ReactNode;
  className?: string;
}) {
  return (
    <li
      className={`grid grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-x-3 gap-y-1.5 py-1.5 text-ui sm:grid-cols-[minmax(0,1.6fr)_minmax(7rem,1.4fr)_4.5rem] ${className}`}
    >
      <span className="col-start-1 row-start-1 min-w-0 break-words leading-5">
        {name}
        {value ? (
          <>
            {" "}
            <span className="tabular whitespace-nowrap font-mono text-xs text-nickel">{value}</span>
          </>
        ) : null}
      </span>
      <span className="col-span-2 col-start-1 row-start-2 sm:col-span-1 sm:col-start-2 sm:row-start-1">{bar}</span>
      <span className="tabular col-start-2 row-start-1 whitespace-nowrap text-right font-mono text-xs sm:col-start-3">{number}</span>
    </li>
  );
}
