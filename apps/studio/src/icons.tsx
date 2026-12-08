import type { ReactElement } from "react";

export function ChevronLeftIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7.5 2.5L4 6l3.5 3.5" />
    </svg>
  );
}

export function ChevronRightIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 2.5L8 6l-3.5 3.5" />
    </svg>
  );
}

export function ChevronUpIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 7.5L6 4l3.5 3.5" />
    </svg>
  );
}

export function ChevronDownIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.5L6 8l3.5-3.5" />
    </svg>
  );
}

export function MoreDotsIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
      <circle cx="2.5" cy="7" r="1.3" />
      <circle cx="7" cy="7" r="1.3" />
      <circle cx="11.5" cy="7" r="1.3" />
    </svg>
  );
}

export function LibraryRailIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 2h4v4H2zM8 2h4v4H8zM2 8h4v4H2zM8 8h4v4H8z" />
    </svg>
  );
}

export function InspectorRailIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M2 4h10M2 10h10" />
      <circle cx="5" cy="4" r="1.6" fill="var(--kin-color-bg-panel)" />
      <circle cx="9" cy="10" r="1.6" fill="var(--kin-color-bg-panel)" />
    </svg>
  );
}

export function MicIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="5" y="1.5" width="4" height="7" rx="2" />
      <path d="M2.5 7a4.5 4.5 0 0 0 9 0M7 11.5v1.5" />
    </svg>
  );
}

export function PlayIcon(): ReactElement {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2 1l7 4-7 4z" fill="currentColor" />
    </svg>
  );
}

export function PauseIcon(): ReactElement {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2 1h2v8H2zM6 1h2v8H6z" fill="currentColor" />
    </svg>
  );
}

export function RewindIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 2L1.5 4.5 4 7M1.5 4.5h5.5a3 3 0 0 1 0 6H4" />
    </svg>
  );
}

export function SearchIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="5" cy="5" r="3.5" />
      <path d="M7.8 7.8l2.7 2.7" />
    </svg>
  );
}

export function SpinnerIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 1.5a4.5 4.5 0 1 1-4.5 4.5" />
    </svg>
  );
}

export function InfoIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="var(--kin-color-status-info)"
      strokeWidth="1.5"
      strokeLinecap="round"
      role="img"
      aria-label="알림"
    >
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 7.5v4M8 4.8v.2" />
    </svg>
  );
}

export function WarningIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2l6.5 11.5h-13zM8 6.5v3.5M8 11.8v.2" />
    </svg>
  );
}

export function CloseIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
    </svg>
  );
}

export function StrengthBarsSvg({
  filledCount,
  ariaHidden,
}: {
  filledCount: 0 | 1 | 2 | 3 | 4;
  ariaHidden?: boolean;
}): ReactElement {
  const filled: string[] = [];
  const empty: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const x = i * 8;
    if (i < filledCount) {
      filled.push(`M${x} 0h6v12H${x}z`);
    } else {
      empty.push(`M${x === 0 ? "" : x}.5.5h5v11h-5z`);
    }
  }
  return (
    <svg
      width="30"
      height="12"
      viewBox="0 0 30 12"
      {...(ariaHidden
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": `증거 강도 ${filledCount}/4` })}
    >
      {filled.length > 0 && <path d={filled.join("")} fill="currentColor" />}
      {empty.length > 0 && <path d={empty.join("")} fill="none" stroke="currentColor" />}
    </svg>
  );
}
