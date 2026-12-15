// The fal gear symbol, redrawn as SVG from docs/brand/fal-brand-guidelines.pdf
// (four rounded lobes N/E/S/W, concave diagonal cuts, punched circular center).
export function FalGear({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="currentColor"
      fillRule="evenodd"
      className={className}
      aria-hidden
    >
      <path d="M40 0 H60 A10 10 0 0 1 70 10 V18 A12 12 0 0 0 82 30 H90 A10 10 0 0 1 100 40 V60 A10 10 0 0 1 90 70 H82 A12 12 0 0 0 70 82 V90 A10 10 0 0 1 60 100 H40 A10 10 0 0 1 30 90 V82 A12 12 0 0 0 18 70 H10 A10 10 0 0 1 0 60 V40 A10 10 0 0 1 10 30 H18 A12 12 0 0 0 30 18 V10 A10 10 0 0 1 40 0 Z M50 25 A25 25 0 1 0 50 75 A25 25 0 1 0 50 25 Z" />
    </svg>
  )
}

/** Full lock-up: gear symbol + "fal" wordmark + product name. */
export function FalLockup({ product }: { product?: string }) {
  return (
    <span className="flex items-center gap-2">
      <FalGear size={20} className="text-white" />
      <span className="text-[17px] font-bold leading-none tracking-tight">fal</span>
      {product && (
        <span className="mt-px text-sm font-medium leading-none text-neutral-300">{product}</span>
      )}
    </span>
  )
}
