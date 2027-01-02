import { cn } from "@/lib/utils";

export function Logo({ className }: { className?: string }) {
  return <span aria-hidden className={cn("rig-mark h-7 w-[60px]", className)} />;
}
