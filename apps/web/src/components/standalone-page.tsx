import type { ReactNode } from "react";
import { AsciiArt } from "./ascii/ascii-art";
import { Logo } from "./brand/logo";

export function StandalonePage({ mark, children }: { mark?: string; children: ReactNode }) {
  return (
    <main className="rig-workspace flex min-h-dvh items-center justify-center px-4 py-8">
      <div className="w-full max-w-md overflow-hidden rounded-3xl border bg-card shadow-xl/10">
        <div className="rig-masthead flex items-center gap-4 px-6 py-6 sm:px-8">
          <Logo />
          <span className="border-s border-white/30 ps-4 text-sm font-medium">Rodgers Intelligence Group</span>
        </div>
        <div className="flex flex-col gap-5 p-6 sm:p-8">
          {mark ? <AsciiArt art={mark} className="text-[10px] text-foreground opacity-80" /> : null}
          {children}
        </div>
      </div>
    </main>
  );
}

/** Keeps a hyphenated word such as "sign-in" on one line, where a browser would otherwise break after its hyphen. */
function keepHyphenated(text: string): ReactNode {
  return text.split(/(\S+-\S+)/).map((part, index) =>
    index % 2 === 1 ? (
      <span key={index} className="whitespace-nowrap">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

export function StandaloneHeading({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h1 className="text-2xl font-semibold tracking-tight text-balance">{title}</h1>
      {children ? <p className="text-sm text-pretty break-words text-muted-foreground">{typeof children === "string" ? keepHyphenated(children) : children}</p> : null}
    </div>
  );
}
