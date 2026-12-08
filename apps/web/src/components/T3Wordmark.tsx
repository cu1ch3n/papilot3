import { getAppBranding } from "@t3tools/shared/branding";
import type { SVGProps } from "react";

import { cn } from "../lib/utils";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  const vectorMark = getAppBranding().vectorMark;
  if (vectorMark) {
    return (
      <svg {...props} viewBox={vectorMark.viewBox} fill="none" xmlns="http://www.w3.org/2000/svg">
        <g transform={vectorMark.transform}>
          {vectorMark.rects.map((rect) => {
            const rectKey = `${rect.x}:${rect.y}:${rect.width}:${rect.height}`;
            return rect.darkFill && rect.darkFill !== rect.fill ? (
              <g key={rectKey}>
                <rect
                  x={rect.x}
                  y={rect.y}
                  width={rect.width}
                  height={rect.height}
                  rx={rect.rx}
                  fill={rect.fill}
                  className="dark:hidden"
                />
                <rect
                  x={rect.x}
                  y={rect.y}
                  width={rect.width}
                  height={rect.height}
                  rx={rect.rx}
                  fill={rect.darkFill}
                  className="hidden dark:block"
                />
              </g>
            ) : (
              <rect
                key={rectKey}
                x={rect.x}
                y={rect.y}
                width={rect.width}
                height={rect.height}
                rx={rect.rx}
                fill={rect.fill}
              />
            );
          })}
        </g>
      </svg>
    );
  }

  return (
    <svg {...props} viewBox="15.5309 37 94.3941 56.96" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z"
        fill="currentColor"
      />
    </svg>
  );
}

export function BrandWordmark({
  onBackdrop = false,
  size = "sm",
}: {
  readonly onBackdrop?: boolean;
  readonly size?: "sm" | "lg";
}) {
  const branding = getAppBranding();
  const vectorMark = branding.vectorMark;

  if (vectorMark) {
    return (
      <span
        className={cn(
          "inline-flex min-w-0 items-center",
          size === "lg" ? "gap-2" : "gap-1.5",
          onBackdrop ? "text-white" : "text-foreground",
        )}
      >
        <T3Wordmark
          aria-hidden
          className={cn("shrink-0", size === "lg" ? "size-6" : "size-[18px]")}
        />
        {vectorMark.wordmark ? (
          <svg
            aria-hidden
            viewBox={vectorMark.wordmark.viewBox}
            className={cn("w-auto shrink-0", size === "lg" ? "h-[22px]" : "h-[16px]")}
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d={vectorMark.wordmark.path}
              transform={vectorMark.wordmark.transform}
              fill="currentColor"
            />
          </svg>
        ) : (
          <span
            className={cn(
              "truncate font-medium tracking-tight",
              size === "lg" ? "text-lg" : "text-sm",
            )}
          >
            {branding.baseName}
          </span>
        )}
      </span>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-baseline tracking-tight",
        size === "lg" ? "gap-1.5" : "gap-1 text-sm font-medium",
      )}
    >
      <T3Wordmark
        aria-label="T3"
        className={cn("w-auto shrink-0", size === "lg" ? "h-3 text-foreground" : "h-[1cap]")}
      />
      <span
        className={cn(
          "truncate",
          size === "lg"
            ? "text-lg font-medium"
            : "[text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Code"}
      </span>
    </span>
  );
}
