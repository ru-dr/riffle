"use client";

// A <select> that submits its form when it changes, so the queue's repository filter needs no
// Apply button. Without JavaScript the form's <noscript> button still submits it.
import type { SelectHTMLAttributes } from "react";

export function AutoSubmitSelect(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} onChange={(e) => e.currentTarget.form?.requestSubmit()} />;
}
