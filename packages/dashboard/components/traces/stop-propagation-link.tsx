"use client";

import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";

type Props = Omit<ComponentProps<typeof Link>, "onClick"> & { children: ReactNode };

export function StopPropagationLink(props: Props) {
  return <Link {...props} onClick={(e) => e.stopPropagation()} />;
}
